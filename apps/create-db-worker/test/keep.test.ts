import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { handler as worker } from '../src/index';
import { KEEP_MS } from '../src/project-expiry';
import {
	callFromPage,
	CODE,
	codeSent,
	confirmKeep,
	DAY_MS,
	declined,
	EMAIL,
	hold,
	HOUR_MS,
	limiter,
	makeEnv,
	MINUTE_MS,
	moved,
	newProject,
	openLink,
	platformError,
	post,
	randomId,
	randomProof,
	requestKeep,
	send,
	startServices,
	toIso,
	workflows,
	type Services,
	type TestEnv,
} from './keep-helpers';

let services: Services;
let testEnv: TestEnv;

beforeEach(() => {
	services = startServices();
	testEnv = makeEnv();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const timeout = () => Promise.reject(new DOMException('timed out', 'TimeoutError'));

describe.each([
	['/keep/request', 'request', { email: EMAIL }, { email: 'anna' }, 'invalid_email', 202],
	['/keep/confirm', 'code', { code: CODE }, { code: '12' }, 'invalid_code', 200],
])('POST %s', (path, step, secret, wrongSecret, wrongSecretError, success) => {
	const body = { projectId: `proj_${randomId()}`, proofs: [randomProof()], agent: 'claude', ...secret };
	const tooLarge = JSON.stringify({ ...body, more: 'a'.repeat(8 * 1024) });

	it('checks the request first, then the switch, the limit, the address or code, and the proof', async () => {
		const closed = makeEnv({ AGENT_SIGNUP: 'closed', KEEP_RATE_LIMITER: limiter(false) });
		const limited = makeEnv({ KEEP_RATE_LIMITER: limiter(false) });
		const wrong = { body: JSON.stringify({ ...body, ...wrongSecret }) };
		const answers = [
			await send(path, { method: 'GET' }, closed),
			await send(path, { headers: { 'Content-Type': 'text/plain' }, body: tooLarge }, closed),
			await send(path, { body: tooLarge }, closed),
			await send(path, { body: JSON.stringify({ ...body, proofs: [] }) }, closed),
			await send(path, wrong, closed),
			await send(path, wrong, limited),
			await send(path, wrong, testEnv),
			await post(path, body, testEnv),
		];

		expect(answers.map((answer) => [answer.status, answer.json().error])).toEqual([
			[405, 'invalid_request'],
			[415, 'invalid_request'],
			[413, 'invalid_request'],
			[400, 'invalid_request'],
			[404, 'not_available'],
			[429, 'rate_limited'],
			[400, wrongSecretError],
			[403, 'proof_failed'],
		]);
		expect(closed.KEEP_RATE_LIMITER.limit).not.toHaveBeenCalled();
		expect(services.platformCalls()).toEqual([]);
		// Neither the general limiter nor the usual routes see these calls.
		expect(testEnv.CREATE_DB_RATE_LIMITER.limit).not.toHaveBeenCalled();
	});

	it('answers an error like the command does, and nothing may cache it or read it from another page', async () => {
		const answer = await send(path, { method: 'OPTIONS', headers: { Origin: 'https://elsewhere.example.com' } }, testEnv);
		expect(answer.status).toBe(405);
		expect(answer.json()).toEqual({
			success: false,
			error: 'invalid_request',
			message: "The service didn't understand this request.",
			retryable: false,
			hint:
				'Run the same command again, starting with npx create-db@latest claim. If it fails again, give the user the claim link. ' +
				'If it has ended, the button in the newest email from Prisma still works.',
		});
		expect(Object.fromEntries(answer.headers)).toEqual({
			allow: 'POST',
			'cache-control': 'no-store',
			'content-type': 'application/json',
		});
	});

	it.each([
		['not JSON', '{'],
		['empty', ''],
		['null', 'null'],
		['a list', '[]'],
		['without a project', { projectId: undefined }],
		['with an empty project', { projectId: '' }],
		['with a project that is only a prefix', { projectId: 'proj_' }],
		['with a project in capitals', { projectId: 'proj_ABC' }],
		['with the name of another object', { projectId: 'click:bfc_1' }],
		['with a project of 65 characters', { projectId: `proj_${'a'.repeat(65)}` }],
		['with a project that is a number', { projectId: 7 }],
		['without proofs', { proofs: undefined }],
		['with a proof outside a list', { proofs: randomProof() }],
		['with six proofs', { proofs: Array.from({ length: 6 }, randomProof) }],
		['with a proof of 42 characters', { proofs: [randomProof().slice(1)] }],
		['with a proof of 44 characters', { proofs: [`${randomProof()}a`] }],
		['with a proof in plain base64', { proofs: [`${randomProof().slice(1)}+`] }],
		['without an agent', { agent: undefined }],
		['with a version of 65 characters', { cliVersion: '1'.repeat(65) }],
		['with telemetry as a text', { telemetry: 'false' }],
		['without the address or code', { email: undefined, code: undefined }],
		['with a number as the address or code', { email: 123456, code: 123456 }],
	])('does not understand a request that is %s', async (_, wrong) => {
		const answer = await send(path, { body: typeof wrong === 'string' ? wrong : JSON.stringify({ ...body, ...wrong }) }, testEnv);
		expect([answer.status, answer.json().error]).toEqual([400, 'invalid_request']);
		expect(testEnv.KEEP_RATE_LIMITER.limit).not.toHaveBeenCalled();
		expect(services.calls).toEqual([]);
	});

	it('answers also when the body breaks off', async () => {
		const broken = new ReadableStream({
			pull: () => Promise.reject(new Error(`Lost ${EMAIL}`)),
		});
		const answer = await send(path, { body: broken }, testEnv);
		expect([answer.status, answer.json().error]).toEqual([503, 'service_unreachable']);
		expect(services.logs).toEqual([['[keep] a call failed']]);
	});

	it('takes a project without its prefix, up to five proofs and fields it does not know', async () => {
		const project = await newProject();
		const answer = await send(
			path,
			{
				headers: { 'Content-Type': 'application/json; charset=utf-8' },
				body: JSON.stringify({
					...body,
					projectId: project.id.replace('proj_', ''),
					proofs: [...Array.from({ length: 4 }, randomProof), project.proof],
					cliVersion: '1'.repeat(64),
					telemetry: true,
					more: { x: 1 },
				}),
			},
			testEnv,
		);
		expect(answer.status).toBe(success);
		expect(answer.json().projectId).toBe(project.id);
		expect(services.platformCalls()[0]![1].projectId).toBe(project.id);
	});

	it('counts the calls of one address, or of one IPv6 network', async () => {
		await post(path, body, testEnv);
		await send(path, { headers: { 'cf-connecting-ip': '2001:DB8:1:2:3::4' }, body: JSON.stringify(body) }, testEnv);
		expect(testEnv.KEEP_RATE_LIMITER.limit.mock.calls).toEqual([[{ key: '203.0.113.7' }], [{ key: '2001:db8:1:2::/64' }]]);
	});

	it('refuses a call over the limit, and every call while the limit cannot be checked', async () => {
		const project = await newProject();
		const call = (KEEP_RATE_LIMITER: unknown) =>
			post(path, { ...body, projectId: project.id, proofs: [project.proof] }, makeEnv({ KEEP_RATE_LIMITER }));

		const limited = await call(limiter(false));
		expect([limited.status, limited.headers.get('Retry-After')]).toEqual([429, '60']);
		expect(limited.json()).toMatchObject({ error: 'rate_limited', retryable: true, retryAfterSeconds: 60 });

		for (const failing of [{ limit: () => Promise.reject(new Error('unavailable')) }, undefined]) {
			const answer = await call(failing);
			expect([answer.status, answer.headers.get('Retry-After')]).toEqual([503, '60']);
			expect(answer.json()).toMatchObject({ error: 'service_unreachable', retryable: true, retryAfterSeconds: 60 });
		}
		expect(services.errors()).toEqual(Array(2).fill('[keep] no answer from the rate limiter'));
		expect(services.platformCalls()).toEqual([]);
		expect(await project.record.read()).toBe(project.deleteAt);
	});

	it('gives the same answer to a wrong proof, an unknown project and a project without a hash', async () => {
		const project = await newProject();
		const withoutHash = await newProject({ hashes: [] });
		const answers = [];
		for (const [projectId, proof] of [
			[project.id, randomProof()],
			[`proj_${randomId()}`, project.proof],
			[withoutHash.id, withoutHash.proof],
		]) {
			answers.push(await post(path, { ...body, projectId, proofs: [proof] }, testEnv));
		}

		expect(answers[0]!.status).toBe(403);
		expect(answers[0]!.json().error).toBe('proof_failed');
		for (const { status, text, headers } of answers) {
			expect([status, text, [...headers]]).toEqual([answers[0]!.status, answers[0]!.text, [...answers[0]!.headers]]);
		}
		expect(services.platformCalls()).toEqual([]);
		// Anyone can type a project id, so the events do not name it.
		expect(services.events()).toEqual(Array(3).fill(['keep_failed', { step, error: 'proof_failed' }]));
	});

	it('asks to try again when the record of the project fails, or takes more than five seconds', async () => {
		const callWith = (checkProof: () => Promise<unknown>) =>
			post(path, body, makeEnv({ PROJECT_EXPIRY: { idFromName: String, get: () => ({ checkProof, readDates: async () => ({}) }) } }));
		const failed = await callWith(() => Promise.reject(new Error('unavailable')));
		expect([failed.status, failed.json().error]).toEqual([503, 'service_unreachable']);

		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const checkProof = vi.fn(() => new Promise(() => {}));
		const answered = vi.fn();
		const slow = callWith(checkProof).finally(answered);
		await vi.waitFor(() => expect(checkProof).toHaveBeenCalled(), { interval: 1 });
		await vi.advanceTimersByTimeAsync(4500);
		expect(answered).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(500);
		expect([(await slow).status, (await slow).json().error]).toEqual([503, 'service_unreachable']);

		expect(services.errors()).toEqual(Array(2).fill('[keep] no answer from the record of a project'));
		expect(services.platformCalls()).toEqual([]);
	});

	it('sends no event with telemetry off, and none about that project ever after', async () => {
		const project = await newProject();
		await requestKeep(project, testEnv, { telemetry: false });
		await post(path, { ...body, projectId: project.id, proofs: [randomProof()] }, testEnv);
		await post(path, { ...body, projectId: project.id, proofs: [project.proof] }, testEnv);
		await post(path, { ...body, telemetry: false }, testEnv);
		expect(services.events()).toEqual([]);
	});

	it('answers as usual when an event cannot be sent', async () => {
		const project = await newProject();
		const answer = await post(
			path,
			{ ...body, projectId: project.id, proofs: [project.proof] },
			makeEnv({ POSTHOG_API_HOST: 'https://unknown.example.com' }),
		);
		expect(answer.status).toBe(success);
		expect(services.errors()).toEqual(['[keep] could not send an event']);
	});
});

it('leaves other paths under /keep/ to the usual routes', async () => {
	for (const path of ['/keep', '/keep/', '/keep/other', '/keep/request/', `/keep/${randomProof()}`]) {
		const answer = await post(path, {}, testEnv);
		expect([answer.status, answer.text]).toEqual([405, 'Method Not Allowed']);
	}
	expect(testEnv.CREATE_DB_RATE_LIMITER.limit).toHaveBeenCalledTimes(5);
	expect(testEnv.KEEP_RATE_LIMITER.limit).not.toHaveBeenCalled();
});

describe('asking for a code', () => {
	it('moves the deletion time to 30 days from now, and then has the platform send the email', async () => {
		const project = await newProject();
		let during: number | null = null;
		services.platform.request = async () => {
			during = await project.record.read();
			return codeSent();
		};
		const before = Date.now();
		const answer = await requestKeep(project, testEnv);
		const { keepUntil } = await project.stored();

		expect(keepUntil).toBeGreaterThanOrEqual(before + KEEP_MS);
		expect(keepUntil).toBeLessThan(Date.now() + KEEP_MS + 1000);
		expect(during).toBe(keepUntil);
		expect(services.platformCalls()).toEqual([
			['request', { projectId: project.id, email: EMAIL, agent: 'claude', keepUntil: toIso(keepUntil), caller: '203.0.113.7' }],
		]);
		expect(answer.status).toBe(202);
		expect(answer.headers.get('Cache-Control')).toBe('no-store');
		expect(answer.json()).toEqual({
			success: true,
			state: 'code_sent',
			projectId: project.id,
			deletionDate: toIso(keepUntil),
			claimLinkEndsAt: toIso(project.deleteAt),
			codeExpiresAt: '2026-12-29T12:15:00Z',
		});
		expect(workflows(testEnv)).toEqual([[project.id, keepUntil]]);
		expect(services.events()).toEqual([['keep_requested', { 'project-id': project.id, agent: 'claude' }]]);
		expect(services.errors()).toEqual([]);
	});

	it.each([
		['off', 404],
		[undefined, 404],
		['closed', 404],
		['anything', 404],
		['quiet', 202],
		['test', 202],
		['on', 202],
	])('with the switch at %s answers %i', async (AGENT_SIGNUP, status) => {
		const project = await newProject();
		const answer = await requestKeep(project, makeEnv({ AGENT_SIGNUP }));
		expect(answer.status).toBe(status);
		if (status === 404) {
			expect(answer.json()).toMatchObject({
				error: 'not_available',
				hint: 'Instead, give the user the claim link. If it has ended, the button in the newest email from Prisma still works.',
			});
			expect(await project.record.read()).toBe(project.deleteAt);
			expect(services.calls).toEqual([]);
		}
	});

	it.each([
		['  Anna@Example.COM\n', 'anna@example.com'],
		['anna+db.1@mail.example.co.uk', 'anna+db.1@mail.example.co.uk'],
		['änna@exämple.de', 'änna@exämple.de'],
		[`${'a'.repeat(242)}@example.com`, `${'a'.repeat(242)}@example.com`],
	])('sends the address %j on', async (email, sent) => {
		expect((await requestKeep(await newProject(), testEnv, { email })).status).toBe(202);
		expect(services.platformCalls()[0]![1].email).toBe(sent);
	});

	it.each([
		'',
		'anna',
		'anna@',
		'@example.com',
		'anna@example',
		'anna@@example.com',
		'anna@home@example.com',
		'anna b@example.com',
		'anna@exam ple.com',
		'anna@.example.com',
		'anna@example.com.',
		'anna@example..com',
		'anna@example.com\nBcc: b@example.com',
		'an\u0000na@example.com',
		'an\u200bna@example.com',
		`${'a'.repeat(243)}@example.com`,
	])('refuses the address %j, and does not repeat it', async (email) => {
		const project = await newProject();
		const answer = await requestKeep(project, testEnv, { email });
		expect(answer.status).toBe(400);
		expect(answer.json()).toEqual({
			success: false,
			error: 'invalid_email',
			message: "This email address can't be used.",
			retryable: false,
			hint: 'Check it with the user, or ask for another one.',
		});
		expect(await project.record.read()).toBe(project.deleteAt);
		expect(services.platformCalls()).toEqual([]);
		expect(services.events()).toEqual([['keep_failed', { step: 'request', error: 'invalid_email' }]]);
	});

	it.each([
		['203.0.113.7', '203.0.113.7'],
		['::ffff:203.0.113.7', '203.0.113.7'],
		['2001:db8:1:2:3::4', '2001:db8:1::/48'],
		['2001:DB8::1', '2001:db8:0::/48'],
		['anna', 'unknown'],
		['', 'unknown'],
	])('tells the platform that %j is the caller %s', async (ip, caller) => {
		const { id, proof } = await newProject();
		const body = JSON.stringify({ projectId: id, proofs: [proof], email: EMAIL, agent: 'claude' });
		await send('/keep/request', { headers: { 'cf-connecting-ip': ip }, body }, testEnv);
		expect(services.platformCalls()[0]![1].caller).toBe(caller);
	});

	it('knows the agents an email can name, and calls every other one `other`', async () => {
		for (const [agent, sent] of [
			['cursor', 'cursor'],
			['none', 'other'],
			['<b>Claude</b>', 'other'],
			['', 'other'],
		]) {
			await requestKeep(await newProject(), testEnv, { agent });
			expect(services.platformCalls().pop()![1].agent).toBe(sent);
			expect(services.events().pop()![1].agent).toBe(sent);
		}
	});

	it('goes to the address in PLATFORM_API_URL when there is one, and a create does not', async () => {
		const urls: string[] = [];
		vi.mocked(fetch).mockImplementation(async (input) => {
			urls.push(String(input));
			return codeSent();
		});
		const elsewhere = makeEnv({ PLATFORM_API_URL: 'https://platform.example.com', POSTHOG_API_KEY: undefined });
		await requestKeep(await newProject(), elsewhere);
		await post('/create', { region: 'us-east-1', name: 'my-db' }, elsewhere);
		expect(urls).toEqual(['https://platform.example.com/__create-db/account-requests', 'https://api.prisma.io/v1/projects']);
	});

	it('is accepted a second time, and the deletion time stays', async () => {
		const project = await newProject();
		const first = await requestKeep(project, testEnv);
		vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 9 * DAY_MS);
		const second = await requestKeep(project, testEnv, { email: 'other@example.com' });

		expect(second.status).toBe(202);
		expect(second.json()).toEqual(first.json());
		expect(workflows(testEnv)).toHaveLength(1);
		expect(services.events()).toEqual([
			['keep_requested', { 'project-id': project.id, agent: 'claude' }],
			['keep_requested', { 'project-id': project.id, agent: 'claude', repeat: true }],
		]);
	});

	it.each([
		['invalid-email', 422, 'invalid_email', 400, undefined],
		['rate-limit-exceeded', 429, 'rate_limited', 429, 5400],
		['accounts-closed', 403, 'not_available', 404, undefined],
		['resource-not-found', 404, 'not_available', 404, undefined],
	])('puts the earlier deletion time back when the platform refuses with %s', async (code, platformStatus, error, status, seconds) => {
		const project = await newProject();
		services.platform.request = () => platformError(code, platformStatus, { retryAfter: '5400' });
		const answer = await requestKeep(project, testEnv);

		expect(answer.status).toBe(status);
		expect(answer.json()).toMatchObject({ success: false, error });
		expect(answer.json().retryAfterSeconds).toBe(seconds);
		expect(answer.headers.get('Retry-After')).toBe(seconds ? String(seconds) : null);
		expect(await project.record.read()).toBe(project.deleteAt);
		// The first workflow may be over by now.
		expect(workflows(testEnv)).toEqual([[project.id, project.deleteAt]]);
		expect(services.events()).toEqual([['keep_failed', { step: 'request', error, 'project-id': project.id }]]);
	});

	it('says how long to wait after the last request of a day', async () => {
		const project = await newProject();
		services.platform.request = () => platformError('rate-limit-exceeded', 429, { retryAfter: '43200' });
		expect((await requestKeep(project, testEnv)).json()).toEqual({
			success: false,
			error: 'rate_limited',
			message: 'Too many requests.',
			retryable: true,
			hint:
				"Try again in 43200 seconds. If that's more than a few minutes, don't wait: give the user the claim link. " +
				'If it has ended, the button in the newest email from Prisma still works.',
			retryAfterSeconds: 43200,
		});
	});

	it.each([
		['project-not-available', 404, 'database_gone', 410],
		['email-not-sent', 503, 'service_unreachable', 503],
		['try-again', 503, 'service_unreachable', 503],
		['rate-limit-exceeded', 500, 'service_unreachable', 503],
		['wrong-code', 422, 'service_unreachable', 503],
		['link-not-valid', 404, 'service_unreachable', 503],
		['already-confirmed', 409, 'service_unreachable', 503],
		['validation-error', 422, 'service_unreachable', 503],
		['something-new', 400, 'service_unreachable', 503],
	])('keeps the later deletion time when the platform answers %s with status %i', async (code, platformStatus, error, status) => {
		const project = await newProject();
		services.platform.request = () => platformError(code, platformStatus);
		const answer = await requestKeep(project, testEnv);
		const { keepUntil } = await project.stored();

		expect([answer.status, answer.json().error]).toEqual([status, error]);
		expect(await project.record.read()).toBe(keepUntil);
		expect(workflows(testEnv)).toEqual([[project.id, keepUntil]]);
		expect(services.events()).toEqual([['keep_failed', { step: 'request', error, 'project-id': project.id }]]);
	});

	it('keeps the later deletion time when the platform does not answer, and the next try works', async () => {
		const project = await newProject();
		services.platform.request = timeout;
		const first = await requestKeep(project, testEnv);
		const { keepUntil } = await project.stored();
		expect(first.status).toBe(503);
		expect(first.json()).toEqual({
			success: false,
			error: 'service_unreachable',
			message: "Prisma didn't answer.",
			retryable: true,
			hint:
				'Run the same command again in a minute. If it still fails, give the user the claim link. ' +
				'If it has ended, the button in the newest email from Prisma still works.',
			retryAfterSeconds: 60,
		});
		expect(await project.record.read()).toBe(keepUntil);

		services.platform.request = codeSent;
		const second = await requestKeep(project, testEnv);
		expect(second.status).toBe(202);
		expect(second.json().deletionDate).toBe(toIso(keepUntil));
		expect(workflows(testEnv)).toEqual([[project.id, keepUntil]]);
	});

	describe('twice at the same moment', () => {
		/** Two requests, answered in this order once both have reached the platform. */
		async function together(project: Parameters<typeof requestKeep>[0], answers: Response[]) {
			const { held, release } = hold();
			services.platform.request = async () => {
				const answer = answers.shift()!;
				await held;
				return answer;
			};
			const both = [requestKeep(project, testEnv), requestKeep(project, testEnv)];
			await vi.waitFor(() => expect(services.platformCalls()).toHaveLength(2));
			release();
			return (await Promise.all(both)).map(({ status }) => status).sort();
		}
		const refused = () => platformError('rate-limit-exceeded', 429);

		it.each([
			['first', () => [refused(), codeSent()]],
			['second', () => [codeSent(), refused()]],
		])('keeps the project when only the %s one is refused', async (_, answers) => {
			const project = await newProject();
			expect(await together(project, answers())).toEqual([202, 429]);
			const { keepUntil } = await project.stored();
			expect(await project.record.read()).toBe(keepUntil);
			expect(workflows(testEnv)).toEqual([[project.id, keepUntil]]);
		});

		it('puts the earlier deletion time back when both are refused', async () => {
			const project = await newProject();
			expect(await together(project, [refused(), refused()])).toEqual([429, 429]);
			expect(await project.record.read()).toBe(project.deleteAt);
			expect(workflows(testEnv)).toContainEqual([project.id, project.deleteAt]);
		});
	});

	describe('while "This wasn\'t me" arrives for an older email', () => {
		/** A second request. The button in the email of the first one is pressed before the platform answers. */
		async function pressedMeanwhile(answer: () => Response) {
			const project = await newProject();
			await requestKeep(project, makeEnv());
			services.platform.decline = () => declined(project.id);
			services.platform.request = async () => {
				expect(await callFromPage('declineKeepLink', testEnv)).toBe('declined');
				return answer();
			};
			const { status, json } = await requestKeep(project, testEnv);
			return { project, status, body: json(), deleteAt: await project.record.read(), keepUntil: (await project.stored()).keepUntil };
		}

		it('keeps its promise when the platform sends the new one', async () => {
			const { project, body, deleteAt, keepUntil } = await pressedMeanwhile(codeSent);
			expect(body).toMatchObject({ deletionDate: toIso(keepUntil), claimLinkEndsAt: toIso(project.deleteAt) });
			expect(deleteAt).toBe(keepUntil);
			expect(workflows(testEnv)).toEqual([]);
		});

		it('leaves the database three days when the platform refuses the new one', async () => {
			const { project, status, deleteAt } = await pressedMeanwhile(() => platformError('rate-limit-exceeded', 429));
			expect(status).toBe(429);
			expect(deleteAt).toBeLessThanOrEqual(Date.now() + 3 * DAY_MS);
			expect(workflows(testEnv)).toEqual([[project.id, deleteAt]]);
		});
	});

	describe('when the record of the project does not say that it has stored the answer', () => {
		type Settle = Awaited<ReturnType<typeof newProject>>['record']['settleKeep'];

		/** A request where the first `failures` tries to store the platform's answer fail, before or after they are stored. */
		async function requestWith(
			failures: number,
			{ stored, answer, meanwhile }: { stored: boolean; answer: () => Response; meanwhile?: (projectId: string) => Promise<void> },
		) {
			const project = await newProject();
			const { record } = project;
			let tries = 0;
			const failing = {
				checkProof: (hashes: string[]) => record.checkProof(hashes),
				keep: (input: { noEvents: boolean }) => record.keep(input),
				settleKeep: async (...input: Parameters<Settle>) => {
					const isLost = ++tries <= failures;
					if (stored || !isLost) {
						const deleteAt = await record.settleKeep(...input);
						if (!isLost) {
							return deleteAt;
						}
					}
					await meanwhile?.(project.id);
					throw new Error('unavailable');
				},
				readDates: () => record.readDates(),
			};
			testEnv = makeEnv({ PROJECT_EXPIRY: { idFromName: String, get: () => failing } });
			services.platform.request = answer;
			const { status, json } = await requestKeep(project, testEnv);
			expect(services.errors()).toEqual(Array(failures).fill('[keep] no answer from the record of a project'));
			return { project, status, body: json(), deleteAt: await project.record.read(), keepUntil: (await project.stored()).keepUntil };
		}
		const refused = () => platformError('rate-limit-exceeded', 429);

		it.each([
			['did not store it', false],
			['stored it', true],
		])('puts the earlier deletion time back with a second try after one that %s', async (_, stored) => {
			const { project, status, deleteAt } = await requestWith(1, { stored, answer: refused });
			expect(status).toBe(429);
			expect(deleteAt).toBe(project.deleteAt);
			expect(workflows(testEnv)).toEqual([[project.id, project.deleteAt]]);
		});

		it.each([
			['taken', codeSent, 202],
			['refused', refused, 429],
		])('keeps the later deletion time after two failures for a request that was %s', async (_, answer, expected) => {
			const { project, status, deleteAt, keepUntil } = await requestWith(2, { stored: false, answer });
			expect(status).toBe(expected);
			expect(deleteAt).toBe(keepUntil);
			expect(workflows(testEnv)).toEqual([[project.id, keepUntil]]);
		});

		it.each([
			['did not store it', false],
			['stored it', true],
		])('leaves the database three days when "This wasn\'t me" is pressed after a try that %s', async (_, stored) => {
			const now = Math.floor(Date.now() / 1000) * 1000;
			const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
			const { project, status, body, deleteAt } = await requestWith(1, {
				stored,
				answer: codeSent,
				meanwhile: async (projectId) => {
					clock.mockReturnValue(now + 1000);
					services.platform.decline = () => declined(projectId);
					expect(await callFromPage('declineKeepLink', makeEnv())).toBe('declined');
					clock.mockReturnValue(now + 2000);
				},
			});
			expect(status).toBe(202);
			expect(deleteAt).toBe(now + 1000 + 3 * DAY_MS);
			expect(body.deletionDate).toBe(toIso(now + 1000 + 3 * DAY_MS));
			expect(workflows(testEnv)).toEqual([[project.id, deleteAt]]);
		});
	});

	it('sends no email for a project whose 30 days are over, also while it waits for its deletion', async () => {
		const project = await newProject();
		await requestKeep(project, testEnv);
		const { keepUntil } = await project.stored();
		services.calls.length = 0;
		vi.spyOn(Date, 'now').mockReturnValue(keepUntil);
		expect((await requestKeep(project, testEnv)).json().error).toBe('database_gone');
		expect(services.platformCalls()).toEqual([]);
	});

	it('sends no email for a project that was claimed or deleted, also a day later', async () => {
		for (const outcome of ['claimed', 'deleted'] as const) {
			const project = await newProject();
			await project.record.storeOutcome(outcome);
			vi.spyOn(Date, 'now').mockReturnValue(Date.now() + DAY_MS);
			const answer = await requestKeep(project, testEnv);
			expect(answer.status).toBe(410);
			expect(answer.json()).toEqual({
				success: false,
				error: 'database_gone',
				message: "This database was deleted, or it's already in an account.",
				retryable: false,
				hint: `Check with: npx create-db@latest status ${project.id} --json`,
			});
			expect(services.events().pop()).toEqual(['keep_failed', { step: 'request', error: 'database_gone', 'project-id': project.id }]);
		}
		expect(services.platformCalls()).toEqual([]);
		expect(workflows(testEnv)).toEqual([]);
	});

	it('sends no email while the project is being deleted, also when the deletion starts right after the proof', async () => {
		const project = await newProject();
		vi.spyOn(Date, 'now').mockReturnValue(project.deleteAt);
		await project.record.startDeletion();
		expect((await requestKeep(project, testEnv)).json().error).toBe('database_gone');

		const later = await newProject({ deleteAt: project.deleteAt + 1000 });
		vi.spyOn(Date, 'now').mockReturnValue(later.deleteAt);
		const record = {
			checkProof: async (hashes: string[]) => {
				const proof = await later.record.checkProof(hashes);
				await later.record.startDeletion();
				return proof;
			},
			keep: (input: { noEvents: boolean }) => later.record.keep(input),
			readDates: () => later.record.readDates(),
		};
		const answer = await requestKeep(later, makeEnv({ PROJECT_EXPIRY: { idFromName: String, get: () => record } }));
		expect(answer.json().error).toBe('database_gone');
		expect(services.platformCalls()).toEqual([]);
	});

	it('sends no email when the deletion time cannot be moved', async () => {
		const record = { checkProof: async () => 'ok', keep: () => Promise.reject(new Error('unavailable')), readDates: async () => ({}) };
		const answer = await requestKeep(await newProject(), makeEnv({ PROJECT_EXPIRY: { idFromName: String, get: () => record } }));
		expect([answer.status, answer.json().error]).toEqual([503, 'service_unreachable']);
		expect(services.platformCalls()).toEqual([]);
	});

	it('goes on when the command is gone', async () => {
		const project = await newProject();
		const { held, release } = hold();
		services.platform.request = () => held.then(codeSent);
		const ctx = createExecutionContext();
		const waitUntil = vi.spyOn(ctx, 'waitUntil');
		const request = new Request('https://worker.example.com/keep/request', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ projectId: project.id, proofs: [project.proof], email: EMAIL, agent: 'claude' }),
		});
		void worker.fetch(request, testEnv as any, ctx);
		await vi.waitFor(() => expect(services.platformCalls()).toHaveLength(1));
		expect(waitUntil).toHaveBeenCalledTimes(1);

		release();
		await waitUntil.mock.calls[0]![0];
		await waitOnExecutionContext(ctx);
		expect(workflows(testEnv)).toHaveLength(1);
		expect(services.events()).toHaveLength(1);
	});

	it('answers as usual when the new delete workflow cannot be started', async () => {
		const project = await newProject();
		const failing = makeEnv({ DELETE_DB_WORKFLOW: { create: vi.fn().mockRejectedValue(new Error(`unavailable for ${EMAIL}`)) } });
		expect((await requestKeep(project, failing)).status).toBe(202);
		expect(services.errors()).toEqual(['[keep] could not start a delete workflow']);
	});
});

describe('finishing with the code', () => {
	const claimEvent = (projectId: string) => [
		'claim_successful',
		{
			'project-id': projectId,
			'claim-message-variant': 'final',
			'workspace-id': '1',
			'database-id': '1',
			'claim-method': 'code',
			'new-account': true,
		},
	];

	/** A project whose user already has the email. */
	async function askedProject() {
		const project = await newProject();
		await requestKeep(project, testEnv);
		services.calls.length = 0;
		testEnv.DELETE_DB_WORKFLOW.create.mockClear();
		return project;
	}

	it('stores the claim before it answers', async () => {
		const project = await askedProject();
		const answer = await confirmKeep(project, testEnv);

		expect(answer.status).toBe(200);
		expect(answer.headers.get('Cache-Control')).toBe('no-store');
		expect(answer.json()).toEqual({ success: true, state: 'kept', projectId: project.id, workspaceId: 'wksp_1', databaseId: 'db_1' });
		expect(services.platformCalls()).toEqual([['confirm', { projectId: project.id, code: CODE }]]);
		expect(await project.record.readOutcome()).toBe('claimed');
		expect(await project.record.read()).toBeNull();
		expect(services.events()).toEqual([claimEvent(project.id)]);
		expect(workflows(testEnv)).toEqual([]);

		// Nothing that somebody does later changes it.
		expect((await requestKeep(project, testEnv)).json().error).toBe('database_gone');
		expect(await project.record.startDeletion()).toBe('claimed');
	});

	it('has the claim on record at the moment of the answer', async () => {
		const project = await askedProject();
		const ctx = createExecutionContext();
		const response = await worker.fetch(
			new Request('https://worker.example.com/keep/confirm', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ projectId: project.id, proofs: [project.proof], code: CODE, agent: 'claude' }),
			}),
			testEnv as any,
			ctx,
		);
		expect(response.status).toBe(200);
		expect(await project.record.readOutcome()).toBe('claimed');
		await waitOnExecutionContext(ctx);
	});

	it.each(['off', undefined, 'quiet', 'test', 'on'])('works with the switch at %s', async (AGENT_SIGNUP) => {
		expect((await confirmKeep(await askedProject(), makeEnv({ AGENT_SIGNUP }))).status).toBe(200);
	});

	it('is refused with the switch at closed', async () => {
		const project = await askedProject();
		const answer = await confirmKeep(project, makeEnv({ AGENT_SIGNUP: 'closed' }));
		expect([answer.status, answer.json().error]).toEqual([404, 'not_available']);
		expect(services.calls).toEqual([]);
		expect(await project.stored()).not.toHaveProperty('confirmingUntil');
	});

	it.each([
		['012345', '012345'],
		['123 456', '123456'],
		['123-456', '123456'],
		[' 1 2 3 4 5 6\n', '123456'],
	])('takes the code %j', async (code, sent) => {
		expect((await confirmKeep(await askedProject(), testEnv, { code })).status).toBe(200);
		expect(services.platformCalls()[0]![1].code).toBe(sent);
	});

	it.each(['', '12345', '1234567', '12345a', '١٢٣٤٥٦', '123.456'])('refuses the code %j without asking the platform', async (code) => {
		const answer = await confirmKeep(await askedProject(), testEnv, { code });
		expect(answer.status).toBe(400);
		expect(answer.json()).toEqual({
			success: false,
			error: 'invalid_code',
			message: 'A code has six digits.',
			retryable: false,
			hint: 'Ask the user for the code in the newest email from Prisma.',
		});
		expect(services.platformCalls()).toEqual([]);
		expect(services.events()).toEqual([['keep_failed', { step: 'code', error: 'invalid_code' }]]);
	});

	it.each([
		['wrong-code', 422, 'wrong_code', 422],
		['code-expired', 410, 'code_expired', 410],
		['account-unavailable', 409, 'account_unavailable', 409],
		['workspace-limit', 429, 'workspace_limit', 429],
		['rate-limit-exceeded', 429, 'rate_limited', 429],
		['accounts-closed', 403, 'not_available', 404],
		['resource-not-found', 404, 'not_available', 404],
		['project-not-available', 404, 'database_gone', 410],
		['link-not-valid', 404, 'service_unreachable', 503],
		['already-confirmed', 409, 'service_unreachable', 503],
		['try-again', 503, 'service_unreachable', 503],
		['wrong-code', 500, 'service_unreachable', 503],
		['validation-error', 422, 'service_unreachable', 503],
		['something-new', 400, 'service_unreachable', 503],
	])('changes no deletion time when the platform answers %s with status %i', async (code, platformStatus, error, status) => {
		const project = await askedProject();
		const { keepUntil } = await project.stored();
		services.platform.confirm = () => platformError(code, platformStatus, { attemptsLeft: 2, retryAfter: '7200' });
		const answer = await confirmKeep(project, testEnv);
		const body = answer.json();

		expect([answer.status, body.error]).toEqual([status, error]);
		expect(body.attemptsLeft).toBe(error === 'wrong_code' ? 2 : undefined);
		const seconds = { workspace_limit: 7200, rate_limited: 7200, service_unreachable: 60 }[error];
		expect(body.retryAfterSeconds).toBe(seconds);
		expect(answer.headers.get('Retry-After')).toBe(seconds ? String(seconds) : null);
		expect(await project.record.read()).toBe(keepUntil);
		expect(await project.record.readOutcome()).toBeNull();
		expect(workflows(testEnv)).toEqual([]);
		expect(services.events()).toEqual([['keep_failed', { step: 'code', error, 'project-id': project.id }]]);
	});

	it('says how many tries are left', async () => {
		const project = await askedProject();
		services.platform.confirm = () => platformError('wrong-code', 422, { attemptsLeft: 0 });
		expect((await confirmKeep(project, testEnv)).json()).toEqual({
			success: false,
			error: 'wrong_code',
			message: "This code isn't right. Tries left: 0.",
			retryable: false,
			hint: 'Ask the user to check the newest email from Prisma.',
			attemptsLeft: 0,
		});
	});

	it('does not tell anyone to repeat a command that cannot work before tomorrow', async () => {
		const project = await askedProject();
		services.platform.confirm = () => platformError('workspace-limit', 429);
		const answer = await confirmKeep(project, testEnv);
		expect(answer.json()).toMatchObject({ error: 'workspace_limit', retryable: false });
		expect(answer.json()).not.toHaveProperty('retryAfterSeconds');
		expect(answer.headers.get('Retry-After')).toBeNull();
	});

	it('says that the database is kept when the same code comes again, and counts one claim', async () => {
		const project = await askedProject();
		const first = await confirmKeep(project, testEnv);
		vi.spyOn(Date, 'now').mockReturnValue(Date.now() + HOUR_MS);
		const second = await confirmKeep(project, testEnv);
		expect([second.status, second.json()]).toEqual([200, first.json()]);
		expect(services.events()).toEqual([claimEvent(project.id)]);
	});

	it('says that the database is kept when only the first answer of the platform got lost', async () => {
		const project = await askedProject();
		services.platform.confirm = timeout;
		expect((await confirmKeep(project, testEnv)).json().error).toBe('service_unreachable');
		expect(await project.record.readOutcome()).toBeNull();

		services.platform.confirm = ({ projectId }) => moved(projectId, { createdUser: false });
		expect((await confirmKeep(project, testEnv)).json().state).toBe('kept');
		expect(await project.record.readOutcome()).toBe('claimed');
		const [name, properties] = services.events().pop()!;
		expect([name, properties['new-account']]).toEqual(['claim_successful', false]);
	});

	it('says that a database is gone when somebody else claimed it, whatever the platform says about the code', async () => {
		for (const answer of [
			() => platformError('wrong-code', 422, { attemptsLeft: 4 }),
			() => platformError('project-not-available', 404),
			() => platformError('try-again', 503),
			timeout,
		]) {
			const project = await askedProject();
			await project.record.storeOutcome('claimed');
			services.platform.confirm = answer;
			const { status, json } = await confirmKeep(project, testEnv);
			expect([status, json().error]).toEqual([410, 'database_gone']);
			expect(services.events()).toEqual([['keep_failed', { step: 'code', error: 'database_gone', 'project-id': project.id }]]);
		}
	});

	it('does not check a code for a deleted database, or while it is being deleted', async () => {
		const project = await askedProject();
		await project.record.storeOutcome('deleted');
		expect((await confirmKeep(project, testEnv)).json().error).toBe('database_gone');

		// The deletion starts right after the proof was checked.
		const record = { checkProof: async () => 'ok', startConfirm: async () => false, readDates: async () => ({}) };
		const answer = await confirmKeep(project, makeEnv({ PROJECT_EXPIRY: { idFromName: String, get: () => record } }));
		expect([answer.status, answer.json().error]).toEqual([410, 'database_gone']);
		expect(services.platformCalls()).toEqual([]);
	});

	it('does not check a code when the deletion cannot be told to wait', async () => {
		const record = {
			checkProof: async () => 'ok',
			startConfirm: () => Promise.reject(new Error('unavailable')),
			readDates: async () => ({}),
		};
		const answer = await confirmKeep(await askedProject(), makeEnv({ PROJECT_EXPIRY: { idFromName: String, get: () => record } }));
		expect([answer.status, answer.json().error]).toEqual([503, 'service_unreachable']);
		expect(services.platformCalls()).toEqual([]);
	});

	it('lets a deletion wait while the platform checks the code', async () => {
		const project = await newProject();
		vi.spyOn(Date, 'now').mockReturnValue(project.deleteAt - MINUTE_MS);
		await requestKeep(project, testEnv);
		await project.record.decline({ pressedAt: Date.now(), latest: project.deleteAt });
		services.platform.confirm = async ({ projectId }) => {
			vi.spyOn(Date, 'now').mockReturnValue(project.deleteAt);
			expect(await project.record.startDeletion()).toBe('postponed');
			return moved(projectId);
		};
		expect((await confirmKeep(project, testEnv)).status).toBe(200);
		expect(await project.record.startDeletion()).toBe('claimed');
	});

	it('still says that the database is kept when only our record of it fails', async () => {
		const record = {
			checkProof: async () => 'ok',
			startConfirm: async () => true,
			storeOutcome: () => Promise.reject(new Error('unavailable')),
			readDates: async () => ({}),
		};
		const answer = await confirmKeep(await askedProject(), makeEnv({ PROJECT_EXPIRY: { idFromName: String, get: () => record } }));
		expect([answer.status, answer.json().state]).toEqual([200, 'kept']);
		expect(services.errors()).toEqual(['[keep] no answer from the record of a project']);
	});
});

it('works with the button after a code was wrong too often', async () => {
	const project = await newProject();
	await requestKeep(project, testEnv);
	services.platform.confirm = ({ code, projectId }) =>
		code ? platformError('code-expired', 410) : moved(projectId ?? project.id, { confirmedVia: 'button' });
	services.platform.read = () => openLink(project.id);
	expect((await confirmKeep(project, testEnv)).json()).toMatchObject({
		error: 'code_expired',
		hint: 'The user can use the button in the email. Or run claim with --email again to send a new code.',
	});
	expect(await callFromPage('confirmKeepLink', testEnv)).toBe('kept');
});
