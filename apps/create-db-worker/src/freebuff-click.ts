import { DurableObject } from 'cloudflare:workers';
import { MAX_TTL_MS } from './ttl';

/**
 * Freebuff ad conversions for databases created from a Freebuff ad.
 *
 * Reference: https://freebuff.com/docs/advertisers/conversions
 *
 * `create-db` sends the signed click id it read from `PRISMA_FREEBUFF_BFCID`.
 * It is kept here, per project, until the database expires. Once the database
 * is claimed, that claim is reported to Freebuff, and the click id is kept for
 * the rest of Freebuff's 30-day attribution window, so that the first payment
 * of the workspace can be reported too. This worker never logs the click id,
 * puts it in a URL or returns it in a response.
 *
 * Freebuff's claim button opens `/claim?bfcid=<click id>`, the only value it
 * knows, so the project of each click id is kept as well, until the database
 * expires. The workspace that claims a project is linked to it in the same way,
 * without an end date, so that Console can give it the Freebuff discount. That
 * link waits until Freebuff accepts the claim report: only Freebuff can tell a
 * real click id from a made-up one.
 */

const FREEBUFF_CONVERSIONS_URL = 'https://freebuff.com/api/advertisers/conversions';
const REQUEST_TIMEOUT_MS = 8_000;
/** Freebuff's signed click id, as its site tag accepts it: at most 512 characters. */
const CLICK_ID_PATTERN = /^bfc_[A-Za-z0-9._-]{1,508}$/;
/** Freebuff credits a click for up to 30 days; a later report is refused. */
export const ATTRIBUTION_WINDOW_MS = 30 * 24 * 60 * 60_000;
/** Wait before a workspace link that could not be stored is tried again. */
const LINK_RETRY_MS = 5 * 60_000;
/** Waits before each retry of a report that failed for a reason that can pass. */
const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000];

/** Returns the click id unchanged when it is well formed, otherwise undefined. */
export function parseFreebuffClickId(value: unknown): string | undefined {
	return typeof value === 'string' && CLICK_ID_PATTERN.test(value) ? value : undefined;
}

/**
 * The name of the object that links a click id to its project. The prefix keeps
 * it apart from the objects named after a project id.
 */
export function clickObjectName(clickId: string): string {
	return `click:${clickId}`;
}

/** The name of the object that links a claiming workspace to its project. */
export function workspaceObjectName(workspaceId: string): string {
	return `workspace:${workspaceId}`;
}

type EventType = 'signup_completed' | 'subscription_started';

type Conversion = {
	clickId: string;
	eventType: EventType;
	eventId: string;
	occurredAt: string;
};

type SendResult = 'accepted' | 'refused' | 'retry';

/** Never throws: a failed ad report must not fail the claim. */
async function sendConversion(apiKey: string, conversion: Conversion): Promise<SendResult> {
	try {
		const response = await fetch(FREEBUFF_CONVERSIONS_URL, {
			method: 'POST',
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			headers: {
				Authorization: `Bearer ${apiKey}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify(conversion),
		});
		// A repeated event id is answered with 200 and `deduped: true`.
		if (response.ok) {
			return 'accepted';
		}
		console.warn(`[freebuff] conversion report failed with status ${response.status}`);
		return response.status === 429 || response.status >= 500 ? 'retry' : 'refused';
	} catch (error) {
		console.warn(`[freebuff] conversion report failed: ${error instanceof Error ? error.name : 'unknown error'}`);
		return 'retry';
	}
}

/**
 * What happened to a report. `no-click`: there is no click id, because the
 * database did not come from a Freebuff ad, or the window has passed, or this
 * event was already settled. `no-api-key`: `FREEBUFF_CONVERSION_API_KEY` is not
 * set. `failed`: Freebuff refused the report, or every retry failed.
 */
export type ReportOutcome = 'reported' | 'retrying' | 'failed' | 'no-click' | 'no-api-key';

/** A report in storage. `retryAt` is null once Freebuff accepted or refused it, or the retries ran out. */
type StoredReport = { conversion: Conversion; attempts: number; retryAt: number | null; accepted?: boolean };

/** A claim whose workspace is linked once Freebuff accepts the claim report. */
type PendingLink = { projectID: string; workspaceId: string };

const reportKey = (eventType: EventType) => `report:${eventType}`;

type Env = { FREEBUFF_CONVERSION_API_KEY?: string; FREEBUFF_CLICK: DurableObjectNamespace<FreebuffClick> };

/**
 * One per project, named after it: holds its Freebuff click id and reports its
 * conversions. And one per click id and per claiming workspace, see
 * `clickObjectName` and `workspaceObjectName`: holds only their project.
 */
export class FreebuffClick extends DurableObject<Env> {
	/** Keeps the click id until `expiresAt`, when the unclaimed database is deleted. */
	async store(clickId: string, expiresAt: number): Promise<void> {
		await this.ctx.storage.put({ clickId, deleteAt: expiresAt, windowEndsAt: Date.now() + ATTRIBUTION_WINDOW_MS });
		await this.ctx.storage.setAlarm(expiresAt);
	}

	/**
	 * Keeps the project of this click until `expiresAt`, or the project of this
	 * workspace for good. A later project replaces an earlier one: the last
	 * database is the one the user was left with.
	 */
	async linkProject(projectID: string, expiresAt?: number): Promise<void> {
		await this.ctx.storage.put('projectID', projectID);
		if (expiresAt !== undefined) {
			await this.ctx.storage.setAlarm(expiresAt);
		}
	}

	/** The project of this click or workspace, or null when there is none or the link has expired. */
	async findProject(): Promise<string | null> {
		return (await this.ctx.storage.get<string>('projectID')) ?? null;
	}

	/**
	 * Keeps the click id until the new deletion time of this project, but never
	 * past the end of the window: Freebuff credits no click after that. The link
	 * from the click id to the project lasts as long. Does nothing for a project
	 * without a click id.
	 */
	async extend(projectID: string, projectDeleteAt: number): Promise<void> {
		const clickId = await this.ctx.storage.get<string>('clickId');
		if (clickId === undefined) {
			return;
		}
		const windowEndsAt = await this.#windowEnd();
		const deleteAt = Math.min(projectDeleteAt, windowEndsAt);
		await this.ctx.storage.put({ deleteAt, windowEndsAt });
		await this.#scheduleNext();
		const clicks = this.env.FREEBUFF_CLICK;
		await clicks.get(clicks.idFromName(clickObjectName(clickId))).extendLink(projectID, deleteAt);
	}

	/** Keeps the project of this click longer, unless a later database has taken its place. */
	async extendLink(projectID: string, expiresAt: number): Promise<void> {
		if ((await this.findProject()) === projectID) {
			await this.linkProject(projectID, expiresAt);
		}
	}

	/**
	 * Links the workspace that claimed this project, now or once Freebuff accepts
	 * the claim report. Does nothing for a project without a click id.
	 */
	async linkWorkspace(projectID: string, workspaceId: string): Promise<void> {
		if ((await this.ctx.storage.get('clickId')) === undefined) {
			return;
		}
		await this.ctx.storage.put('pendingLink', { projectID, workspaceId } satisfies PendingLink);
		if (!(await this.#linkWhenAccepted())) {
			await this.#scheduleNext();
		}
	}

	/** Returns false only when the link is due but could not be stored; the next alarm tries again. */
	async #linkWhenAccepted(): Promise<boolean> {
		const link = await this.#dueLink();
		if (!link) {
			return true;
		}
		try {
			const clicks = this.env.FREEBUFF_CLICK;
			await clicks.get(clicks.idFromName(workspaceObjectName(link.workspaceId))).linkProject(link.projectID);
			await this.ctx.storage.delete('pendingLink');
			return true;
		} catch {
			console.error('[freebuff] could not link the workspace');
			return false;
		}
	}

	/** The workspace still to link, once Freebuff has accepted the claim report. */
	async #dueLink(): Promise<PendingLink | undefined> {
		const claim = await this.ctx.storage.get<StoredReport>(reportKey('signup_completed'));
		return claim?.accepted ? this.ctx.storage.get<PendingLink>('pendingLink') : undefined;
	}

	/** Reports the claim of this project to Freebuff, and keeps the click id for the rest of the window. */
	async reportClaim(projectID: string): Promise<ReportOutcome> {
		if ((await this.ctx.storage.get('clickId')) === undefined) {
			return 'no-click';
		}
		const windowEndsAt = await this.#windowEnd();
		await this.ctx.storage.put('windowEndsAt', windowEndsAt);
		return this.#report('signup_completed', projectID, new Date().toISOString(), windowEndsAt);
	}

	/** A click id stored before `windowEndsAt` existed is at most one database lifetime old. */
	async #windowEnd(): Promise<number> {
		return (await this.ctx.storage.get<number>('windowEndsAt')) ?? Date.now() + ATTRIBUTION_WINDOW_MS - MAX_TTL_MS;
	}

	/** Reports the first payment of the workspace that claimed this project, then deletes the click id. */
	async reportSubscription(projectID: string, paidAt: string): Promise<ReportOutcome> {
		return this.#report('subscription_started', projectID, paidAt, 0);
	}

	/**
	 * The event id is the project's, and the time is fixed on the first call, so
	 * a repeated call or a retry sends the same conversion and Freebuff counts it
	 * once. The click id is deleted at `deleteAt`, or after the last retry, and
	 * never later than the end of the window.
	 */
	async #report(eventType: EventType, projectID: string, occurredAt: string, deleteAt: number): Promise<ReportOutcome> {
		const clickId = await this.ctx.storage.get<string>('clickId');
		if (!clickId) {
			return 'no-click';
		}
		if (!this.env.FREEBUFF_CONVERSION_API_KEY) {
			return 'no-api-key';
		}

		const stored = await this.ctx.storage.get<StoredReport>(reportKey(eventType));
		if (stored && stored.retryAt === null) {
			return 'no-click';
		}
		if (stored?.retryAt && stored.retryAt > Date.now()) {
			return 'retrying';
		}
		const report = stored ?? {
			conversion: { clickId, eventType, eventId: `${eventType}:prisma:${projectID}`, occurredAt },
			attempts: 0,
			retryAt: Date.now(),
		};
		await this.ctx.storage.put({ [reportKey(eventType)]: report, deleteAt });

		const outcome = await this.#send(report);
		await this.#scheduleNext();
		return outcome;
	}

	/** Retries the reports that are due, and deletes everything once nothing is left to send or wait for. */
	async alarm(): Promise<void> {
		await this.#adoptOldReport();
		for (const report of await this.#pendingReports()) {
			if (report.retryAt <= Date.now()) {
				await this.#send(report);
			}
		}
		await this.#linkWhenAccepted();
		await this.#scheduleNext();
	}

	/** A claim report that was waiting for a retry when reports moved to `report:` keys. Can go a day after that deploy. */
	async #adoptOldReport(): Promise<void> {
		const conversion = await this.ctx.storage.get<Conversion>('conversion');
		if (!conversion) {
			return;
		}
		const attempts = (await this.ctx.storage.get<number>('attempts')) ?? 0;
		const windowEndsAt = Date.parse(conversion.occurredAt) + ATTRIBUTION_WINDOW_MS - MAX_TTL_MS;
		await this.ctx.storage.put({
			[reportKey('signup_completed')]: { conversion, attempts, retryAt: Date.now() } satisfies StoredReport,
			deleteAt: windowEndsAt,
			windowEndsAt,
		});
		await this.ctx.storage.delete(['conversion', 'attempts']);
	}

	async #send(report: StoredReport): Promise<ReportOutcome> {
		const { conversion } = report;
		const result = await sendConversion(this.env.FREEBUFF_CONVERSION_API_KEY ?? '', conversion);
		const retryDelay = result === 'retry' ? RETRY_DELAYS_MS[report.attempts] : undefined;
		await this.ctx.storage.put(reportKey(conversion.eventType), {
			conversion,
			attempts: report.attempts + 1,
			retryAt: retryDelay === undefined ? null : Date.now() + retryDelay,
			accepted: result === 'accepted',
		} satisfies StoredReport);
		await this.#linkWhenAccepted();
		if (retryDelay !== undefined) {
			return 'retrying';
		}
		return result === 'accepted' ? 'reported' : 'failed';
	}

	async #pendingReports(): Promise<Array<StoredReport & { retryAt: number }>> {
		const reports = await this.ctx.storage.list<StoredReport>({ prefix: 'report:' });
		return [...reports.values()].filter((report): report is StoredReport & { retryAt: number } => report.retryAt !== null);
	}

	async #scheduleNext(): Promise<void> {
		const pending = await this.#pendingReports();
		const deleteAt = (await this.ctx.storage.get<number>('deleteAt')) ?? 0;
		const windowEndsAt = (await this.ctx.storage.get<number>('windowEndsAt')) ?? 0;
		const retryTimes = pending.map((report) => report.retryAt);
		if (await this.#dueLink()) {
			retryTimes.push(Date.now() + LINK_RETRY_MS);
		}
		const nextAt = retryTimes.length > 0 ? Math.min(windowEndsAt, ...retryTimes) : deleteAt;
		if (nextAt > Date.now() && windowEndsAt > Date.now()) {
			await this.ctx.storage.setAlarm(nextAt);
		} else {
			await this.ctx.storage.deleteAlarm();
			await this.ctx.storage.deleteAll();
		}
	}
}
