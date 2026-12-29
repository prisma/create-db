import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clickObjectName, workspaceObjectName } from '../src/freebuff-click';
import { idempotencyObjectName } from '../src/idempotent-create';
import {
	bindings,
	callFromPage,
	CODE,
	codeSent,
	confirmKeep,
	connectionString,
	declined,
	EMAIL,
	giveEnv,
	makeEnv,
	moved,
	openLink,
	platformError,
	proofOf,
	randomId,
	randomProof,
	recordOf,
	requestKeep,
	send,
	startServices,
	storedIn,
	TOKEN,
	type Services,
	type TestEnv,
} from './keep-helpers';

let services: Services;

beforeEach(() => {
	services = startServices();
});

afterEach(() => {
	vi.restoreAllMocks();
});

/** JSON, with what an error says. JSON alone writes an error as `{}`. */
const toText = (value: unknown) => JSON.stringify(value, (_, member) => (member instanceof Error ? String(member) : member));

it('puts no address, code, proof, link, password or connection string into a log, an event, an answer, a name or storage', async () => {
	const id = `proj_${randomId()}`;
	const workspaceId = randomId();
	const clickId = `bfc_${randomId()}`;
	const passwords = ['p@ss/first', 'p@ss/second'];
	const connection = (password: string) => ({ endpoints: { direct: { connectionString: connectionString(password) } } });
	services.onCreate(
		() => Response.json({ data: { id, database: { id: 'db_1', connections: [connection(passwords[0]!)] } } }, { status: 201 }),
		() => Response.json({ data: connection(passwords[1]!) }),
	);
	const failure = () => Promise.reject(new Error(`Failed for ${EMAIL}, ${CODE}, ${TOKEN} and ${connectionString(passwords[0]!)}`));

	const { FREEBUFF_CLICK: clicks, IDEMPOTENT_CREATE: creates, PROJECT_EXPIRY: records } = bindings;
	const click = clicks.get(clicks.idFromName(id));
	await giveEnv(click, { FREEBUFF_CLICK: clicks, FREEBUFF_CONVERSION_API_KEY: 'freebuff-key' });
	const key = crypto.randomUUID();
	const testEnv = makeEnv({ AGENT_SIGNUP: 'on' });
	const create = creates.get(creates.idFromName(await idempotencyObjectName(key)));
	await giveEnv(create, testEnv);
	const names = [records, clicks, creates].map((objects) => vi.spyOn(objects, 'idFromName'));

	// A create and its repeat. Only their answers have a connection string.
	const analytics = { eventName: 'create_db:database_created', properties: { command: 'create-db' } };
	for (const status of [201, 200]) {
		const body = JSON.stringify({ region: 'us-east-1', name: 'my-db', source: 'cli', analytics, freebuffClickId: clickId });
		const created = await send('/create', { headers: { 'Idempotency-Key': key }, body }, testEnv);
		expect([created.status, created.json().agentOffer]).toEqual([status, 'email']);
	}
	const proofs = await Promise.all(passwords.map((password) => proofOf(connectionString(password), id)));
	const project = { id, proof: proofs[1]! };

	const answers: Array<Awaited<ReturnType<typeof requestKeep>>> = [];
	const request = async (changes: Record<string, unknown> = {}, requestEnv: TestEnv = testEnv) =>
		answers.push(await requestKeep(project, requestEnv, changes));
	const confirm = async (changes: Record<string, unknown> = {}, confirmEnv: TestEnv = testEnv) =>
		answers.push(await confirmKeep(project, confirmEnv, changes));

	// Everything that can go wrong before the platform is asked.
	const unavailable = makeEnv({
		DELETE_DB_WORKFLOW: { create: failure },
		FREEBUFF_CLICK: { idFromName: String, get: () => ({ extend: failure, reportClaim: failure, linkWorkspace: failure }) },
	});
	for (const call of [request, confirm]) {
		await call({ email: `${EMAIL} ${EMAIL}`, code: `${CODE}${CODE}` });
		await call({ proofs: [connectionString(passwords[0]!)] });
		await call({ proofs: [randomProof()] });
		await call({}, makeEnv({ AGENT_SIGNUP: 'closed' }));
		await call({}, makeEnv({ KEEP_RATE_LIMITER: { limit: failure } }));
		await call({}, makeEnv({ PROJECT_EXPIRY: { idFromName: String, get: () => ({ checkProof: failure, readDates: failure }) } }));
	}

	// Everything the platform can say no with. Its texts name the address and the code.
	const noes = [
		...['invalid-email', 'accounts-closed', 'wrong-code', 'code-expired', 'project-not-available', 'something-new', EMAIL, CODE].map(
			(code) => () => platformError(code, 422, { attemptsLeft: 3 }),
		),
		() => platformError('rate-limit-exceeded', 429, { retryAfter: '3600' }),
		() => new Response(`<html>${EMAIL} ${CODE} ${TOKEN}</html>`, { status: 502 }),
		() => Response.json({ codeExpiresAt: EMAIL, state: EMAIL, agent: TOKEN, workspaceId: CODE }),
		failure,
	];
	services.platform.read = () => openLink(id);
	for (const no of noes) {
		services.platform.request = no;
		services.platform.confirm = no;
		services.platform.decline = no;
		await request();
		await confirm();
		await callFromPage('confirmKeepLink', testEnv);
		await callFromPage('declineKeepLink', testEnv);
		services.platform.read = no;
		await callFromPage('readKeepLink', testEnv);
		services.platform.read = () => openLink(id);
	}

	// And a yes to everything, first with everything else failing.
	services.platform.request = codeSent;
	services.platform.decline = () => declined(id);
	const pages: unknown[] = [];
	await request({ proofs, cliVersion: '1.13.0' }, unavailable);
	await request({ email: EMAIL.toUpperCase() });
	pages.push(await callFromPage('readKeepLink', testEnv));
	pages.push(await callFromPage('declineKeepLink', testEnv));
	await request();
	services.platform.confirm = () => moved(id, { workspaceId: `wksp_${workspaceId}` });
	pages.push(await callFromPage('confirmKeepLink', unavailable));
	await confirm();
	pages.push(await callFromPage('readKeepLink', testEnv, `${TOKEN}${TOKEN}`));

	const toPlatform = services.calls.filter(({ url }) => url.includes('/__create-db/'));
	const sentToPlatform = JSON.stringify(toPlatform.map(({ body }) => body));
	const everything = toText([
		services.logs,
		services.calls.filter((call) => !toPlatform.includes(call)),
		toPlatform.map(({ url }) => url),
		answers.map(({ status, json, headers }) => [status, json(), [...headers]]),
		pages,
		names.map((name) => name.mock.calls),
		await storedIn(recordOf(id)),
		await storedIn(click),
		await storedIn(clicks.get(clicks.idFromName(clickObjectName(clickId)))),
		await storedIn(clicks.get(clicks.idFromName(workspaceObjectName(workspaceId)))),
		await storedIn(create),
		testEnv.DELETE_DB_WORKFLOW.create.mock.calls,
		testEnv.CREATE_DB_DATASET.writeDataPoint.mock.calls,
		testEnv.KEEP_RATE_LIMITER.limit.mock.calls,
	]).toLowerCase();

	// Each part of the flow left something here, so the search looks in the right places.
	for (const expected of [
		...['database_created', 'keep_requested', 'keep_failed', 'keep_page_viewed', 'keep_declined', 'claim_successful', 'signup_completed'],
		...['[keep] could not', '[keep] no answer', '[keep] no clear answer', '[keep] unknown error'],
		...['"state":"code_sent"', '"state":"kept"', '"error":"wrong_code"', '"state":"open"', '"declined"', '"link_not_valid"'],
		...['"outcome":"claimed"', '"proofhashes"', '"credentials"', id, workspaceId, clickId],
	]) {
		expect(everything).toContain(expected);
	}
	for (const secret of [EMAIL, CODE, TOKEN]) {
		expect(sentToPlatform).toContain(secret);
	}

	const secrets = [
		EMAIL,
		encodeURIComponent(EMAIL),
		'anna',
		TOKEN,
		...proofs,
		...passwords,
		...passwords.map(encodeURIComponent),
		'postgres://',
	];
	for (const secret of secrets) {
		expect(everything).not.toContain(secret.toLowerCase());
	}
	expect(everything).not.toMatch(new RegExp(`\\b${CODE}\\b`));
	expect(everything).not.toContain('integration-token');
	// The platform gets the address, the code and the link, but no proof and no connection string.
	for (const secret of [...proofs, ...passwords, 'postgres://']) {
		expect(sentToPlatform).not.toContain(secret);
	}
});
