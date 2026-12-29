import { WorkflowEntrypoint, WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import { MAX_TTL_MS } from './ttl';
import { PosthogEventCapture } from './analytics';
import { deleteUnclaimedProject, type DeletionResult } from './delete-project';
import { isPostponed, projectRecord, type ProjectExpiry } from './project-expiry';

type Params = Record<string, never>;

type Env = {
	INTEGRATION_TOKEN: string;
	PROJECT_EXPIRY: DurableObjectNamespace<ProjectExpiry>;
	POSTHOG_API_KEY?: string;
	POSTHOG_API_HOST?: string;
};

type Project = {
	id: string;
	name: string;
	createdAt: string;
};

type ProjectsResponse = {
	data: Project[];
	pagination: {
		nextCursor: string | null;
		hasMore: boolean;
	};
};

const PROJECTS_PAGE_SIZE = 1000;

/** Time for a project's own workflow to delete it, tries included, before the sweep does. */
const SWEEP_GRACE_MS = 15 * 60 * 1000;

/** How many deletion times one step reads. */
const TIMES_PER_STEP = 500;

/**
 * The projects among these whose deletion time was moved. One whose record
 * cannot be read is not among them: its own step reads the record again before
 * it deletes anything.
 */
async function findPostponed(expiry: DurableObjectNamespace<ProjectExpiry>, projectIDs: string[]): Promise<string[]> {
	const postponed = await Promise.all(
		projectIDs.map(async (id) => {
			try {
				return isPostponed(await projectRecord(expiry, id).read());
			} catch {
				return false;
			}
		}),
	);
	return projectIDs.filter((_, index) => postponed[index]);
}

export class DeleteStaleProjectsWorkflow extends WorkflowEntrypoint<Env, Params> {
	async run(event: WorkflowEvent<Params>, step: WorkflowStep): Promise<void> {
		const projects: Project[] = [];
		const seenCursors = new Set<string>();
		let cursor: string | null = null;
		let page = 0;

		do {
			const pageCursor: string | null = cursor;
			const res: string = await step.do(`fetch-projects-${page}`, async () => {
				const url = new URL('https://api.prisma.io/v1/projects');
				url.searchParams.set('limit', String(PROJECTS_PAGE_SIZE));
				if (pageCursor) {
					url.searchParams.set('cursor', pageCursor);
				}

				const response = await fetch(url, {
					method: 'GET',
					headers: {
						'Content-Type': 'application/json',
						Authorization: `Bearer ${this.env.INTEGRATION_TOKEN}`,
					},
				});

				if (!response.ok) {
					throw new Error(`Failed to fetch projects: ${response.statusText}`);
				}

				const data = await response.text();
				return data;
			});

			const body: ProjectsResponse = JSON.parse(res);
			projects.push(...body.data);

			const { hasMore, nextCursor } = body.pagination;
			if (hasMore && (!nextCursor || seenCursors.has(nextCursor))) {
				throw new Error(`Projects API reported more pages without a new cursor after page ${page}`);
			}
			cursor = hasMore ? nextCursor : null;
			if (cursor) {
				seenCursors.add(cursor);
			}
			page += 1;
		} while (cursor);

		const now = Date.now();

		const staleProjects = projects.filter((project) => {
			const createdAt = new Date(project.createdAt).getTime();
			return now - createdAt > MAX_TTL_MS + SWEEP_GRACE_MS;
		});

		console.log(`Total projects: ${projects.length}, Stale projects: ${staleProjects.length}`);

		// A project with a later deletion time comes back every night until then.
		// Its time is read together with others, so it costs no step of its own.
		const postponed = new Set<string>();
		for (let start = 0; start < staleProjects.length; start += TIMES_PER_STEP) {
			const ids = staleProjects.slice(start, start + TIMES_PER_STEP).map(({ id }) => id);
			try {
				const later = await step.do(`read-deletion-times-${start / TIMES_PER_STEP}`, () => findPostponed(this.env.PROJECT_EXPIRY, ids));
				later.forEach((id) => postponed.add(id));
			} catch (error) {
				console.error('Could not read deletion times, so each project is checked in its own step:', error);
			}
		}

		const counts: Record<DeletionResult | 'failed', number> = { deleted: 0, claimed: 0, postponed: postponed.size, gone: 0, failed: 0 };

		for (const project of staleProjects.filter(({ id }) => !postponed.has(id))) {
			try {
				counts[await step.do(`delete-project-${project.id}`, () => deleteUnclaimedProject(this.env, project.id))] += 1;
			} catch (error) {
				// Every try of this step failed. The projects after it still get their turn.
				counts.failed += 1;
				console.error(`Could not delete stale project ${project.id}:`, error);
			}
		}

		console.log(`Finished the sweep: ${JSON.stringify(counts)}`);

		// A project is deleted on time by its own workflow. `deleted-projects` counts
		// the ones that still needed it, so a rise is a sign to look at those
		// workflows. `failed-projects` counts the ones the sweep could not delete.
		try {
			await step.do('report the sweep', () =>
				new PosthogEventCapture(this.env).capture('create_db:sweep_finished', {
					'total-projects': projects.length,
					'stale-projects': staleProjects.length,
					'deleted-projects': counts.deleted,
					'claimed-projects': counts.claimed,
					'postponed-projects': counts.postponed,
					'gone-projects': counts.gone,
					'failed-projects': counts.failed,
				}),
			);
		} catch (error) {
			console.error('Could not report the sweep:', error);
		}

		if (counts.failed > 0) {
			throw new Error(`Failed to delete ${counts.failed} of ${staleProjects.length} stale projects`);
		}
	}
}

export default DeleteStaleProjectsWorkflow;
