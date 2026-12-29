import { DurableObject } from 'cloudflare:workers';
import {
	type AnalyticsEvent,
	type CreateEnv,
	type CreatedProject,
	RECORD_WAIT_MS,
	createAnswer,
	createProject,
	finishCreate,
	openRecord,
	recordUpstreamCall,
	storeFreebuffClick,
} from './create-project';
import { agentOffer } from './keep/offer';
import { proofHashes } from './keep-proof';
import { projectRecord, toDeletionDate } from './project-expiry';
import { within } from './time-limit';
import { clampTtlMs } from './ttl';

/**
 * Creates that can be repeated safely. A client that sends an `Idempotency-Key`
 * with `POST /create` and loses the answer sends the same request again and
 * gets the same database.
 *
 * A connection string cannot be read again after creation, and none is kept
 * here. A repeat gets a new credential for the same database, and the first one
 * keeps working. So whoever has the key can connect to the database: the key is
 * a password. It must be random, and only its SHA-256 leaves the request
 * handler. This worker never stores or logs the key, and never sends it on.
 */

const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/**
 * The first two groups of version 4 UUIDs that documentation prints and people
 * or language models copy, also with other last digits. A random key has one of
 * these with a chance of about 1 in 10 trillion.
 */
const EXAMPLE_KEY_STARTS = new Set([
	'01234567-89ab',
	'109156be-c4fb',
	'110ec58a-a0f2',
	'12345678-1234',
	'12345678-90ab',
	'123e4567-e89b',
	'16fd2706-8baf',
	'1b9d6bcd-bbfd',
	'36b8f84d-df4e',
	'3fa85f64-5717',
	'550e8400-e29b',
	'67e55044-10b1',
	'6ec0bd7f-11c0',
	'7b92603e-77ed',
	'7c9e6679-7425',
	'8e03978e-40d5',
	'919108f7-52d1',
	'936da01f-9abd',
	'9b1deb4d-3b7d',
	'a0eebc99-9c0b',
	'a1b2c3d4-e5f6',
	'de305d54-75b4',
	'f47ac10b-58cc',
]);
/** A key with fewer different digits is typed, not random, such as `00000000-0000-4000-8000-000000000000`. */
const MIN_DIFFERENT_DIGITS = 7;

/** Returns the key in lower case when it is a random-looking version 4 UUID, otherwise undefined. */
export function parseIdempotencyKey(value: string): string | undefined {
	const key = value.toLowerCase();
	if (!UUID_V4_PATTERN.test(key) || EXAMPLE_KEY_STARTS.has(key.slice(0, 13))) {
		return undefined;
	}
	return new Set(key.replaceAll('-', '')).size < MIN_DIFFERENT_DIGITS ? undefined : key;
}

/** The name of the object for a key: its SHA-256 in hex. */
export async function idempotencyObjectName(key: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** An HTTP answer in a form that can be passed between the object and the worker. */
export type Answer = { status: number; headers: Record<string, string>; body: string };

const JSON_HEADERS = { 'Content-Type': 'application/json' };

export function errorAnswer(status: number, error: string, message: string, retryAfterSeconds?: number | string): Answer {
	return {
		status,
		headers: retryAfterSeconds === undefined ? JSON_HEADERS : { ...JSON_HEADERS, 'Retry-After': String(retryAfterSeconds) },
		body: JSON.stringify({ error, message }),
	};
}

export type CreateRequest = {
	region: string;
	name: string;
	userAgent?: string;
	/** Who asks, such as `cli`. A repeat sends it again, so it is not stored. */
	source?: string;
	ttlMs?: number;
	analytics?: AnalyticsEvent;
	freebuffClickId?: string;
};

/** New credentials one key can get, after the one that came with the database. */
export const MAX_NEW_CREDENTIALS = 5;
/**
 * How long a create without a known outcome blocks another one. The slowest
 * create seen took 26 seconds.
 */
export const CREATE_WAIT_MS = 60_000;
/** Shorter than the wait, so this worker has given up on a create before the next one may start. */
const CREATE_TIMEOUT_MS = 55_000;
const CREDENTIAL_TIMEOUT_MS = 30_000;
/**
 * An answer that leaves open whether the call behind it worked. Any 5xx does:
 * a gateway may have given up on a call that went on, and the Management API
 * can fail after it made the project.
 */
const isUnclear = (status: number) => status >= 500;

type RecordBase = {
	region: string;
	/** The requested lifetime, or the default one. */
	ttlMs: number;
	/** When the record is deleted, in epoch milliseconds. For a created database, its deletion time. */
	endsAt: number;
};

type CreatedRecord = RecordBase & {
	state: 'created';
	projectID: string;
	projectName?: string;
	databaseID?: string;
	databaseName?: string;
	/** Attempts to issue a new credential so far, without the ones the API refused. */
	credentials: number;
	/** The database was claimed or deleted, so the API is not asked about it again. */
	gone?: true;
};

/** `creating` is written before the upstream call, so it outlives this object's memory. */
type StoredRecord = (RecordBase & { state: 'creating' }) | CreatedRecord;

const RECORD_KEY = 'record';

/** For `Retry-After`: whole seconds, at least 1. */
const secondsUntil = (time: number) => String(Math.max(1, Math.ceil((time - Date.now()) / 1000)));

const nonEmptyString = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

function parseObject(json: string): Record<string, any> | undefined {
	try {
		const value = JSON.parse(json);
		return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Marks a successful answer as one for a database that an earlier call created.
 * The answer may be made for that call, and only the command gets an offer.
 */
function asReused(answer: Answer, { source }: CreateRequest): Answer {
	const body = answer.status < 300 ? parseObject(answer.body) : undefined;
	if (!body) {
		return answer;
	}
	const { agentOffer: offer, ...rest } = body;
	return { ...answer, status: 200, body: JSON.stringify({ ...rest, ...(source === 'cli' && { agentOffer: offer }), reused: true }) };
}

/** One per key, named after the key's SHA-256: makes its database once, and new credentials for it after that. */
export class IdempotentCreate extends DurableObject<CreateEnv> {
	/** The one create or credential call of this key that is under way. */
	#running?: { region: string; ttlMs: number; answer: Promise<Answer> };

	/**
	 * Creates the database, or answers for the one this key already has.
	 * `limitCreate` is called only before a new database is made, and its refusal
	 * is the answer.
	 */
	async create(request: CreateRequest, limitCreate: () => Promise<Answer | null>): Promise<Answer> {
		const { region } = request;
		const ttlMs = clampTtlMs(request.ttlMs);
		const stored = await this.ctx.storage.get<StoredRecord>(RECORD_KEY);
		// Nothing is awaited from here until `#running` is set, so two calls at the
		// same moment cannot both start.
		const record = stored && stored.endsAt > Date.now() ? stored : undefined;
		const known = this.#running ?? record;
		if (known && (known.region !== region || known.ttlMs !== ttlMs)) {
			return errorAnswer(
				422,
				'idempotency_key_mismatch',
				'This Idempotency-Key was used with another region or ttlMs. Send the same values again, or use a new key for another database.',
			);
		}
		if (this.#running) {
			return asReused(await this.#running.answer, request);
		}
		if (record?.state === 'creating') {
			return errorAnswer(
				409,
				'create_in_progress',
				'An earlier request with this Idempotency-Key has no known result yet. Repeat it with the same key after the time in Retry-After.',
				secondsUntil(record.endsAt),
			);
		}

		const answer = (record ? this.#issueCredential(record, request) : this.#createDatabase(request, ttlMs, limitCreate)).finally(
			() => {
				this.#running = undefined;
			},
		);
		this.#running = { region, ttlMs, answer };
		// The work goes on when the caller disconnects.
		this.ctx.waitUntil(answer.catch(() => {}));
		return record ? asReused(await answer, request) : answer;
	}

	async #createDatabase(request: CreateRequest, ttlMs: number, limitCreate: () => Promise<Answer | null>): Promise<Answer> {
		const refusal = await limitCreate();
		if (refusal) {
			return refusal;
		}

		const { region } = request;
		const endsAt = Date.now() + CREATE_WAIT_MS;
		await this.#save({ state: 'creating', region, ttlMs, endsAt });

		let created: CreatedProject;
		try {
			created = await createProject(this.env, request, AbortSignal.timeout(CREATE_TIMEOUT_MS));
		} catch {
			// The project may exist. The record stays, so the next create waits.
			return errorAnswer(
				502,
				'upstream_unavailable',
				'The result of the create is unknown. Repeat the request with the same Idempotency-Key after the time in Retry-After.',
				secondsUntil(endsAt),
			);
		}

		const body = parseObject(created.text);
		const project = body?.data ?? body;
		const projectID = created.ok ? nonEmptyString(project?.id) : undefined;
		const recorded = openRecord(this.env, created);
		if (projectID) {
			this.ctx.waitUntil(Promise.all([recorded, finishCreate(this.env, created, request)]));
			const database = project.database;
			try {
				await this.#save({
					state: 'created',
					region,
					ttlMs,
					endsAt: created.deleteAt,
					projectID,
					projectName: nonEmptyString(project.name),
					databaseID: nonEmptyString(database?.id),
					databaseName: nonEmptyString(database?.name),
					credentials: 0,
				});
			} catch {
				// A repeat will not find this database. Durable Objects may also hold
				// back this answer after a failed write, so the caller may not get it.
				console.error('Error storing the idempotent create');
			}
			if (request.freebuffClickId) {
				await storeFreebuffClick(this.env, request.freebuffClickId, created);
			}
		} else {
			if (body) {
				this.ctx.waitUntil(
					recordUpstreamCall(this.env, created, request).catch(() => console.error('Error recording the upstream call')),
				);
			}
			// Refused, so nothing was made and the next call may create at once. Any
			// other answer leaves that open, so the record stays and the next create
			// waits.
			if (!created.ok && !isUnclear(created.status)) {
				await this.#clear();
			}
		}

		return {
			status: created.status,
			headers: isUnclear(created.status) ? { ...JSON_HEADERS, 'Retry-After': secondsUntil(endsAt) } : JSON_HEADERS,
			body: await createAnswer(this.env, created, { source: request.source, recorded }),
		};
	}

	/** Answers for the database this key already has, in the shape of a create, with a new credential. */
	async #issueCredential(record: CreatedRecord, { userAgent, source }: CreateRequest): Promise<Answer> {
		const { projectID, databaseID } = record;
		if (record.gone) {
			return databaseGoneAnswer();
		}
		if (!databaseID || record.credentials >= MAX_NEW_CREDENTIALS) {
			return errorAnswer(
				403,
				'no_more_credentials',
				`This Idempotency-Key cannot get another connection string: it has used its ${MAX_NEW_CREDENTIALS} attempts after the first. Use a new key to create another database.`,
			);
		}
		// Counted before the call, so a lost answer counts as well.
		await this.#save({ ...record, credentials: record.credentials + 1 });

		let response: Response;
		let responseText: string;
		try {
			response = await fetch(`https://api.prisma.io/v1/databases/${encodeURIComponent(databaseID)}/connections`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${this.env.INTEGRATION_TOKEN}`,
					'User-Agent': userAgent || '',
				},
				body: JSON.stringify({ name: 'create-db retry' }),
				signal: AbortSignal.timeout(CREDENTIAL_TIMEOUT_MS),
			});
			responseText = await response.text();
		} catch {
			return noCredentialAnswer();
		}

		// A claim moves the project out of this worker's reach, so it looks deleted.
		// Remembered, so that more repeats do not use up the API's limit, which the
		// deletions share.
		if (response.status === 404) {
			await this.#save({ ...record, gone: true });
			return databaseGoneAnswer();
		}
		if (!response.ok && !isUnclear(response.status)) {
			await this.#save(record);
		}
		if (!response.ok) {
			return { status: response.status, headers: JSON_HEADERS, body: responseText };
		}

		const connection = parseObject(responseText)?.data;
		if (!connection?.endpoints) {
			return noCredentialAnswer();
		}
		// Usually stored before the answer, so the new connection string can prove
		// itself at once. A slow or failed write costs only that and the offer.
		const proofStored = this.#storeProof(projectID, connection);
		this.ctx.waitUntil(proofStored);
		const [isProofStored, deleteAt] = await Promise.all([
			within(RECORD_WAIT_MS, proofStored).catch(() => false),
			this.#readDeletionTime(record),
		]);
		const offer = isProofStored && source === 'cli' ? agentOffer(this.env, projectID) : undefined;
		// A create has these three together in `directConnection`. The connections
		// endpoint has them on the connection itself.
		const { host, user, pass } = connection;
		return {
			status: 200,
			headers: JSON_HEADERS,
			body: JSON.stringify({
				data: {
					id: projectID,
					type: 'project',
					name: record.projectName,
					database: {
						id: databaseID,
						type: 'database',
						name: record.databaseName ?? connection.database?.name,
						region: { id: record.region, name: record.region },
						connections: [connection],
						connectionString: connection.connectionString,
						directConnection: host && user && pass ? { host, user, pass } : null,
					},
				},
				deletionDate: toDeletionDate(deleteAt),
				agentOffer: offer,
			}),
		};
	}

	/** Adds the proof of a new connection string to the project's record. True when it is stored. Never throws. */
	async #storeProof(projectID: string, connection: unknown): Promise<boolean> {
		try {
			let isStored = false;
			for (const hash of await proofHashes(projectID, [connection])) {
				isStored = (await projectRecord(this.env.PROJECT_EXPIRY, projectID).addProofHash(hash)) || isStored;
			}
			return isStored;
		} catch {
			console.error('Error storing the proof of a new connection');
			return false;
		}
	}

	/** When the database is deleted: the time in the project's record, since it can move, or else the first one. */
	async #readDeletionTime({ projectID, endsAt }: CreatedRecord): Promise<number> {
		try {
			return (await within(RECORD_WAIT_MS, projectRecord(this.env.PROJECT_EXPIRY, projectID).read())) ?? endsAt;
		} catch {
			console.error('Error reading the deletion time');
			return endsAt;
		}
	}

	async #save(record: StoredRecord): Promise<void> {
		await Promise.all([this.ctx.storage.put(RECORD_KEY, record), this.ctx.storage.setAlarm(record.endsAt)]);
	}

	async #clear(): Promise<void> {
		await Promise.all([this.ctx.storage.deleteAlarm(), this.ctx.storage.deleteAll()]);
	}

	/** Deletes the record at its end: the deletion time, or the end of the wait after a create without a known result. */
	async alarm(): Promise<void> {
		const record = await this.ctx.storage.get<StoredRecord>(RECORD_KEY);
		if (record && record.endsAt > Date.now()) {
			await this.ctx.storage.setAlarm(record.endsAt);
			return;
		}
		await this.#clear();
	}
}

function databaseGoneAnswer(): Answer {
	return errorAnswer(
		410,
		'database_gone',
		'The database of this Idempotency-Key was claimed or deleted. Use a new key to create another database.',
	);
}

function noCredentialAnswer(): Answer {
	return errorAnswer(
		502,
		'upstream_unavailable',
		'No new connection string could be issued. Repeat the request with the same Idempotency-Key.',
		2,
	);
}
