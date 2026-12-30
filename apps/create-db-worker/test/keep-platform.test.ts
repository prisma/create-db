import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { confirmAccount, declineLink, readLink, requestAccount } from '../src/keep/platform';
import { CODE, codeSent, declined, EMAIL, moved, openLink, platformError, startServices, TOKEN, type Services } from './keep-helpers';

const env = { INTEGRATION_TOKEN: 'integration-token' };
const request = { projectId: 'proj_1', email: EMAIL, agent: 'claude', keepUntil: '2027-01-28T12:00:00Z', caller: '203.0.113.7' };
const NO_CLEAR_ANSWER = { ok: false, error: 'service_unreachable', state: 'try_again' };

/** Each of the four calls, with a good answer to it. */
const OPERATIONS = [
	['request', () => requestAccount(env, request), codeSent],
	['confirm', () => confirmAccount(env, { projectId: 'proj_1', code: CODE }), () => moved('proj_1')],
	['read', () => readLink(env, TOKEN), () => openLink('proj_1')],
	['decline', () => declineLink(env, TOKEN), () => declined('proj_1')],
] as const;

let services: Services;

beforeEach(() => {
	services = startServices();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('a call to the platform', () => {
	it('goes to the path of its operation, with the token of this worker', async () => {
		services.platform.confirm = ({ token }) => moved('proj_1', { confirmedVia: token ? 'button' : 'code' });
		services.platform.read = () => openLink('proj_1');
		services.platform.decline = () => declined('proj_1');
		await requestAccount(env, request);
		await confirmAccount(env, { projectId: 'proj_1', code: CODE });
		await confirmAccount(env, { token: TOKEN });
		await readLink(env, TOKEN);
		await declineLink(env, TOKEN);

		expect(services.calls.map(({ url, body }) => [url, body])).toEqual([
			['https://api.prisma.io/__create-db/account-requests', request],
			['https://api.prisma.io/__create-db/account-requests/confirm', { projectId: 'proj_1', code: CODE }],
			['https://api.prisma.io/__create-db/account-requests/confirm', { token: TOKEN }],
			['https://api.prisma.io/__create-db/account-requests/read', { token: TOKEN }],
			['https://api.prisma.io/__create-db/account-requests/decline', { token: TOKEN }],
		]);
		for (const { method, headers, redirect } of services.calls) {
			expect(method).toBe('POST');
			expect(headers.get('Authorization')).toBe('Bearer integration-token');
			expect(headers.get('Content-Type')).toBe('application/json');
			// The address, the code and the token go to the platform only.
			expect(redirect).toBe('manual');
		}
		expect(services.logs).toEqual([]);
	});

	it.each(['https://platform.example.com', 'https://platform.example.com/'])('goes to %s when that is set', async (PLATFORM_API_URL) => {
		vi.mocked(fetch).mockImplementation(async () => codeSent());
		await requestAccount({ ...env, PLATFORM_API_URL }, request);
		expect(vi.mocked(fetch).mock.calls[0]![0]).toBe('https://platform.example.com/__create-db/account-requests');
	});

	it('returns the fields it needs and no others', async () => {
		services.platform.request = () => Response.json({ codeExpiresAt: '2026-12-29T12:15:00.123Z', other: 1 }, { status: 201 });
		services.platform.confirm = () => moved('proj_1', { other: 1 });
		services.platform.read = () => openLink('proj_1', { agent: 'somebody', other: 1 });
		expect(await requestAccount(env, request)).toEqual({ ok: true, codeExpiresAt: '2026-12-29T12:15:00Z' });
		expect(await confirmAccount(env, { token: TOKEN })).toEqual({
			ok: true,
			projectId: 'proj_1',
			workspaceId: 'wksp_1',
			databaseId: 'db_1',
			createdUser: true,
			confirmedVia: 'code',
		});
		expect(await readLink(env, TOKEN)).toEqual({
			ok: true,
			projectId: 'proj_1',
			state: 'open',
			// Not an agent the page knows.
			agent: 'other',
			emailHint: 'a•••@example.com',
			databaseCreatedAt: '2026-12-29T12:00:00Z',
			keepUntil: '2027-01-28T12:00:00Z',
		});
		services.platform.read = () => Response.json({ projectId: 'proj_1', state: 'ended' });
		expect(await readLink(env, TOKEN)).toEqual({ ok: true, projectId: 'proj_1', state: 'ended' });
	});

	it('gives up after 15 seconds for a request, 30 for a confirm and 10 for a link', async () => {
		const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort(new DOMException('late', 'TimeoutError')));
		const answer = vi.mocked(fetch).getMockImplementation()!;
		vi.mocked(fetch).mockImplementation(async (input, init) => {
			init?.signal?.throwIfAborted();
			return answer(input, init);
		});
		for (const [, call] of OPERATIONS) {
			expect(await call()).toEqual(NO_CLEAR_ANSWER);
		}
		expect(timeout.mock.calls.flat()).toEqual([15_000, 30_000, 10_000, 10_000]);
		expect(services.logs.flat()).toEqual(Array(4).fill('[keep] no clear answer from the platform: TimeoutError'));
	});

	it.each(OPERATIONS)('has no clear answer to a %s when a promised field is missing or wrong', async (operation, call, goodAnswer) => {
		const good = await goodAnswer().json<Record<string, unknown>>();
		services.platform[operation] = () => Response.json(good);
		expect(await call()).toMatchObject({ ok: true });

		for (const field of Object.keys(good)) {
			// Any text will do for the agent: the page knows an unknown one as `other`.
			for (const wrong of [undefined, null, 7, ...(field === 'agent' ? [] : [''])]) {
				services.platform[operation] = () => Response.json({ ...good, [field]: wrong });
				expect(await call(), `${field}: ${JSON.stringify(wrong)}`).toEqual(NO_CLEAR_ANSWER);
			}
		}
		services.platform[operation] = () => Response.json({ data: good });
		expect(await call()).toEqual(NO_CLEAR_ANSWER);
	});

	it.each([
		['a server error, whatever it says', () => platformError('accounts-closed', 500)],
		['a gateway error', () => new Response('<html>502</html>', { status: 502 })],
		['a success that is not JSON', () => new Response('OK')],
		['an empty success', () => new Response(null, { status: 204 })],
		['a refusal that is not JSON', () => new Response('Forbidden', { status: 403 })],
		['a refusal without a name', () => Response.json({ error: { message: 'no' } }, { status: 403 })],
		['a refusal in another shape', () => Response.json({ error: 'invalid-email' }, { status: 422 })],
		['a redirect', () => new Response(null, { status: 307, headers: { Location: 'https://elsewhere.example.com' } })],
		['a lost connection', () => Promise.reject(new TypeError(`Network connection lost for ${EMAIL}`))],
	])('counts %s as no clear answer', async (_, answer) => {
		for (const [operation, call] of OPERATIONS) {
			services.platform[operation] = answer;
			expect(await call()).toEqual(NO_CLEAR_ANSWER);
		}
		expect(services.calls).toHaveLength(4);
		expect(services.logs).toHaveLength(4);
		expect(JSON.stringify(services.logs)).not.toContain(EMAIL);
	});

	it('logs the name of an error it does not know, and nothing else of the answer', async () => {
		for (const code of ['validation-error', EMAIL, 'Has-Capitals', 'a'.repeat(41), '']) {
			services.platform.request = () => platformError(code, 422);
			expect(await requestAccount(env, request)).toEqual(NO_CLEAR_ANSWER);
		}
		expect(services.logs).toEqual([
			['[keep] unknown error from the platform: validation-error'],
			...Array(4).fill(['[keep] unknown error from the platform']),
		]);
	});

	it('passes a waiting time on when it is a number of seconds', async () => {
		for (const [retryAfter, seconds] of [
			['3600', 3600],
			['0', undefined],
			['-5', undefined],
			['Wed, 30 Dec 2026 12:00:00 GMT', undefined],
			[undefined, undefined],
		] as const) {
			services.platform.request = () => platformError('rate-limit-exceeded', 429, { retryAfter });
			expect(await requestAccount(env, request)).toMatchObject({ error: 'rate_limited', refused: true });
			expect(((await requestAccount(env, request)) as { retryAfterSeconds?: number }).retryAfterSeconds).toBe(seconds);
		}
	});

	it('needs the number of tries left to say that a code is wrong', async () => {
		const confirm = () => confirmAccount(env, { projectId: 'proj_1', code: CODE });
		for (const attemptsLeft of [0, 4]) {
			services.platform.confirm = () => platformError('wrong-code', 422, { attemptsLeft });
			expect(await confirm()).toEqual({ ok: false, error: 'wrong_code', state: 'try_again', attemptsLeft });
		}
		for (const attemptsLeft of [undefined, 'four', -1, 1.5]) {
			services.platform.confirm = () => platformError('wrong-code', 422, { attemptsLeft });
			expect(await confirm()).toEqual(NO_CLEAR_ANSWER);
		}
	});
});
