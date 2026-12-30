import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentQuestionVariant } from '../../../packages/create-db/src/utils/agent-question-variant';
import { agentOffer, agentSignup } from '../src/keep/offer';
import { hashProof } from '../src/keep-proof';
import { idempotencyObjectName } from '../src/idempotent-create';
import { MAX_TTL_MS } from '../src/ttl';
import {
	bindings,
	giveEnv,
	hold,
	makeEnv,
	proofOf,
	randomId,
	recordOf,
	send,
	startServices,
	storedIn,
	toIso,
	type Services,
	type TestEnv,
} from './keep-helpers';

const direct = (secret: string) => `postgres://user:${secret}@db.example.com:5432/postgres`;
const NOW = Math.floor(Date.now() / 1000) * 1000;
const DELETION_DATE = toIso(NOW + MAX_TTL_MS);

/** A create answer as text. Its spaces and its long number get lost when somebody parses it and writes it again. */
const created = (id: string, connectionString: string | null = direct('secret')) =>
	`{ "data": {"id":"${id}", "size":12345678901234567890, "database":{"id":"db_1","connections":[{"endpoints":{"direct":{"connectionString":${JSON.stringify(connectionString)}}}}]}} }\n`;

let services: Services;
let id: string;

beforeEach(() => {
	services = startServices();
	id = `proj_${randomId()}`;
	services.onCreate(() => new Response(created(id), { status: 201 }));
	vi.spyOn(Date, 'now').mockReturnValue(NOW);
});

afterEach(() => {
	vi.restoreAllMocks();
});

/** `POST /create` as the command sends it. */
async function create(testEnv: TestEnv, { key, ...body }: Record<string, unknown> & { key?: string } = {}, onAnswer?: () => void) {
	if (key) {
		const creates = bindings.IDEMPOTENT_CREATE;
		await giveEnv(creates.get(creates.idFromName(await idempotencyObjectName(key))), testEnv);
	}
	const analytics = { eventName: 'create_db:database_created', properties: { command: 'create-db' } };
	return send(
		'/create',
		{
			headers: key ? { 'Idempotency-Key': key } : {},
			body: JSON.stringify({ region: 'us-east-1', name: 'my-db', source: 'cli', analytics, ...body }),
		},
		testEnv,
		onAnswer,
	);
}

const withKey = () => ({ key: crypto.randomUUID() });
const withoutKey = () => ({});

describe('the switch', () => {
	it('is off when it is missing or has an unknown value', () => {
		for (const value of ['off', 'quiet', 'test', 'on', 'closed'] as const) {
			expect(agentSignup({ AGENT_SIGNUP: value })).toBe(value);
		}
		for (const AGENT_SIGNUP of [undefined, '', ' ', 'true', 'o n', 'close', 'toString']) {
			expect(agentSignup({ AGENT_SIGNUP })).toBe('off');
			expect(agentOffer({ AGENT_SIGNUP }, 'proj_1')).toBeUndefined();
		}
	});

	it('takes a value that was typed in a hurry', () => {
		for (const AGENT_SIGNUP of ['Closed', 'CLOSED', 'closed ', '\tclosed\n']) {
			expect(agentSignup({ AGENT_SIGNUP })).toBe('closed');
		}
		expect(agentOffer({ AGENT_SIGNUP: ' On' }, 'proj_1')).toBe('email');
	});

	it('offers the email to everyone when it is on, and to nobody when it is quiet or closed', () => {
		for (const projectId of ['proj_cmexample0001', 'proj_cmexample0004']) {
			expect(agentOffer({ AGENT_SIGNUP: 'on' }, projectId)).toBe('email');
			expect(agentOffer({ AGENT_SIGNUP: 'quiet' }, projectId)).toBeUndefined();
			expect(agentOffer({ AGENT_SIGNUP: 'closed' }, projectId)).toBeUndefined();
		}
	});

	// Fixed ids: a change here would move databases between the halves in the middle of a test.
	it.each([
		['proj_cmexample0001', 'link'],
		['proj_cmexample0002', 'link'],
		['proj_cmexample0004', 'email'],
	])('always puts %s into the half %s during a test, with or without the prefix', (projectId, offer) => {
		expect(agentOffer({ AGENT_SIGNUP: 'test' }, projectId)).toBe(offer);
		expect(agentOffer({ AGENT_SIGNUP: 'test' }, projectId.replace('proj_', ''))).toBe(offer);
	});

	it('splits the projects in two halves that have nothing to do with the halves of the earlier test', () => {
		const counts: Record<string, number> = {};
		for (let i = 0; i < 20_000; i++) {
			const projectId = `proj_cm${randomId()}`;
			const both = `${agentOffer({ AGENT_SIGNUP: 'test' }, projectId)} ${agentQuestionVariant(projectId)}`;
			counts[both] = (counts[both] ?? 0) + 1;
		}
		expect(Object.keys(counts).sort()).toEqual(['email link', 'email question', 'link link', 'link question']);
		for (const count of Object.values(counts)) {
			expect(count / 20_000).toBeGreaterThan(0.23);
			expect(count / 20_000).toBeLessThan(0.27);
		}
	});
});

describe.each([
	['without a key', withoutKey],
	['with an Idempotency-Key', withKey],
])('the answer to a create %s', (_, options) => {
	const usualAnswer = () => `${created(id).slice(0, -2)},"deletionDate":"${DELETION_DATE}"}\n`;

	it.each([undefined, 'off', 'quiet', 'closed', 'something'])('is what it always was while the switch is at %s', async (AGENT_SIGNUP) => {
		const testEnv = makeEnv({ AGENT_SIGNUP });
		const answer = await create(testEnv, options());

		expect(answer.status).toBe(201);
		expect(answer.text).toBe(usualAnswer());
		expect([...answer.headers]).toEqual([['content-type', 'application/json']]);
		expect(services.events().map(([name]) => name)).toEqual(['database_created']);
		expect(testEnv.DELETE_DB_WORKFLOW.create.mock.calls).toEqual([
			[{ params: { projectID: id, ttlMs: undefined, deleteAt: NOW + MAX_TTL_MS } }],
		]);
		expect(await storedIn(recordOf(id))).toEqual({
			deleteAt: NOW + MAX_TTL_MS,
			claimLinkEndsAt: NOW + MAX_TTL_MS,
			proofHashes: [await hashProof(await proofOf(direct('secret'), id))],
		});
	});

	it('has the offer as its last member, and every other byte as before', async () => {
		const answer = await create(makeEnv({ AGENT_SIGNUP: 'on' }), options());
		expect(answer.text).toBe(usualAnswer().replace(/\}\n$/, ',"agentOffer":"email"}\n'));
	});

	it('has the offer of its half during a test', async () => {
		for (let i = 0; i < 6; i++) {
			id = `proj_${randomId()}`;
			const answer = await create(makeEnv({ AGENT_SIGNUP: 'test' }), options());
			expect(answer.json().agentOffer).toBe(agentOffer({ AGENT_SIGNUP: 'test' }, id));
		}
	});

	it('has no offer for anyone but the command', async () => {
		for (const source of ['programmatic', 'mcp', 'api', undefined]) {
			const answer = await create(makeEnv({ AGENT_SIGNUP: 'on' }), { ...options(), source });
			expect(answer.text).toBe(usualAnswer());
		}
	});

	it('has no offer for a database without a password, because nobody could prove that it is theirs', async () => {
		services.onCreate(() => new Response(created(id, null), { status: 201 }));
		const answer = await create(makeEnv({ AGENT_SIGNUP: 'on' }), options());
		expect(answer.status).toBe(201);
		expect(answer.json()).not.toHaveProperty('agentOffer');
	});

	it('passes a failed create on as it is', async () => {
		const failure = `{"error":{"code":"internal"},"id":"${id}"}`;
		services.onCreate(() => new Response(failure, { status: 422 }));
		const answer = await create(makeEnv({ AGENT_SIGNUP: 'on' }), options());
		expect([answer.status, answer.text]).toEqual([422, failure]);
		expect(await storedIn(recordOf(id))).toEqual({});
	});

	describe('when the record of the project', () => {
		const failing = (open: () => Promise<unknown>, AGENT_SIGNUP: string) => {
			const record = { open: vi.fn(open) };
			return { record, testEnv: makeEnv({ AGENT_SIGNUP, PROJECT_EXPIRY: { idFromName: String, get: () => record } }) };
		};

		it('cannot be written, has no offer', async () => {
			const { record, testEnv } = failing(() => Promise.reject(new Error('unavailable')), 'on');
			const answer = await create(testEnv, options());

			expect(answer.text).toBe(usualAnswer());
			expect(record.open).toHaveBeenCalledTimes(1);
			expect(services.logs).toContainEqual(['Error storing the deletion time']);
			expect(testEnv.DELETE_DB_WORKFLOW.create).toHaveBeenCalledTimes(1);
		});

		it('does not answer, has no offer and comes after a second', async () => {
			const { held, release } = hold();
			const { record, testEnv } = failing(() => held, 'on');
			const answer = await create(testEnv, options(), release);

			expect(answer.text).toBe(usualAnswer());
			expect(answer.tookMs).toBeGreaterThan(900);
			expect(answer.tookMs).toBeLessThan(2000);
			expect(record.open).toHaveBeenCalledTimes(1);
		});

		it('does not answer, comes at once while there is no offer', async () => {
			for (const [AGENT_SIGNUP, source] of [
				['off', 'cli'],
				['quiet', 'cli'],
				['on', 'programmatic'],
			]) {
				const { held, release } = hold();
				const { record, testEnv } = failing(() => held, AGENT_SIGNUP!);
				const answer = await create(testEnv, { ...options(), source }, release);
				expect(answer.text).toBe(usualAnswer());
				expect(answer.tookMs).toBeLessThan(900);
				expect(record.open).toHaveBeenCalledTimes(1);
			}
		});
	});
});
