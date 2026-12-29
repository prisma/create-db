import { recordDeletion, type ProjectExpiry } from './project-expiry';

type Env = {
	INTEGRATION_TOKEN: string;
	PROJECT_EXPIRY: DurableObjectNamespace<ProjectExpiry>;
};

/**
 * What became of a project whose time is over:
 * - `deleted`: this call deleted it.
 * - `claimed`: a claim is on record, so it was left alone.
 * - `gone`: the Management API no longer finds it: deleted before, or claimed
 *   without a record.
 */
export type DeletionResult = 'deleted' | 'claimed' | 'gone';

/**
 * Deletes a project unless it was claimed. Throws when the claim record cannot
 * be read or the deletion fails, so call it inside a workflow step: the step is
 * tried again, and each try reads the record first.
 */
export async function deleteUnclaimedProject(env: Env, projectID: string): Promise<DeletionResult> {
	const outcome = await env.PROJECT_EXPIRY.get(env.PROJECT_EXPIRY.idFromName(projectID)).readOutcome();
	if (outcome === 'claimed') {
		return 'claimed';
	}

	const res = await fetch(`https://api.prisma.io/v1/projects/${projectID}`, {
		method: 'DELETE',
		headers: {
			'Content-Type': 'application/json',
			Authorization: `Bearer ${env.INTEGRATION_TOKEN}`,
		},
	});

	if (res.status === 404) {
		return 'gone';
	}
	if (!res.ok) {
		throw new Error(`Failed to delete project ${projectID}: ${res.status} ${res.statusText}`);
	}

	await recordDeletion(env.PROJECT_EXPIRY, projectID);
	return 'deleted';
}
