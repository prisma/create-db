import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import * as runtime from 'cloudflare:workers';
import CreateDbWorker from '../src/index';
import {
	callFromPage,
	codeSent,
	DAY_MS,
	declined,
	hold,
	HOUR_MS,
	makeEnv,
	MINUTE_MS,
	moved,
	newProject,
	openLink,
	platformError,
	randomId,
	requestKeep,
	startServices,
	toIso,
	TOKEN,
	workflows,
	type Services,
	type TestEnv,
} from './keep-helpers';

const SWITCH_VALUES = ['off', undefined, 'quiet', 'test', 'on', 'closed'];

let services: Services;
let testEnv: TestEnv;
let project: Awaited<ReturnType<typeof newProject>>;

/** What the platform says about the link in the email. */
let state: string;

beforeEach(async () => {
	services = startServices();
	// Without a switch: the buttons in a sent email work also when it is off.
	testEnv = makeEnv({ AGENT_SIGNUP: undefined });
	project = await newProject();
	await requestKeep(project, makeEnv());
	services.calls.length = 0;

	state = 'open';
	services.platform.read = () => (state === 'open' ? openLink(project.id) : Response.json({ projectId: project.id, state }));
	services.platform.confirm = () => {
		state = 'kept';
		return moved(project.id, { confirmedVia: 'button' });
	};
	services.platform.decline = () => {
		state = 'declined';
		return declined(project.id);
	};
});

afterEach(() => {
	vi.restoreAllMocks();
});

/** What a call may have changed: the record, the workflows, and what the platform was asked besides `read`. */
const changes = async () => ({
	stored: await project.stored(),
	workflows: workflows(testEnv),
	asked: services.platformCalls().filter(([operation]) => operation !== 'read'),
});

const refusals = [
	['link-not-valid', 404, 'link_not_valid'],
	['project-not-available', 404, 'ended'],
	['account-unavailable', 409, 'account_unavailable'],
	['workspace-limit', 429, 'workspace_limit'],
	['rate-limit-exceeded', 429, 'try_again'],
	['accounts-closed', 403, 'closed'],
	['resource-not-found', 404, 'closed'],
	['already-confirmed', 409, 'kept'],
	['try-again', 503, 'try_again'],
	['email-not-sent', 503, 'try_again'],
	['validation-error', 422, 'try_again'],
	['something-new', 400, 'try_again'],
] as const;

it.each(['readKeepLink', 'confirmKeepLink', 'declineKeepLink'] as const)(
	'%s asks the platform nothing about something that is not a token',
	async (method) => {
		for (const token of ['', TOKEN.slice(1), `${TOKEN}a`, `${TOKEN.slice(1)}+`, `${TOKEN.slice(1)}\n`, 7, null, {}]) {
			const answer = await callFromPage(method, testEnv, token as string);
			expect(answer).toEqual(method === 'readKeepLink' ? { state: 'link_not_valid' } : 'link_not_valid');
		}
		expect(services.calls).toEqual([]);
	},
);

describe.each(['readKeepLink', 'confirmKeepLink'] as const)('%s', (method) => {
	it.each(['kept', 'declined', 'ended'])('changes nothing when the link is already %s', async (linkState) => {
		state = linkState;
		if (linkState === 'kept') {
			await project.record.storeOutcome('claimed');
		}
		if (linkState === 'declined') {
			await callFromPage('declineKeepLink', testEnv);
			services.calls.length = 0;
		}
		const before = await changes();
		expect(await callFromPage(method, testEnv)).toEqual(method === 'readKeepLink' ? { state: linkState } : linkState);
		expect(await changes()).toEqual(before);
		expect(services.platformCalls()).toEqual([['read', { token: TOKEN }]]);
	});

	it.each(refusals)('changes nothing when the platform answers the first question with %s', async (code, status, expected) => {
		services.platform.read = () => platformError(code, status);
		const before = await changes();
		expect(await callFromPage(method, testEnv)).toEqual(method === 'readKeepLink' ? { state: expected } : expected);
		expect(await changes()).toEqual(before);
	});
});

it('is there for the claim worker, which calls these methods through a service binding', async () => {
	// The types here are older than `exports`.
	const createDbWorker = (runtime as unknown as { exports: { default: CreateDbWorker } }).exports.default;
	expect(await createDbWorker.readKeepLink('x')).toEqual({ state: 'link_not_valid' });
	expect(await createDbWorker.confirmKeepLink('x')).toBe('link_not_valid');
	expect(await createDbWorker.declineKeepLink('x')).toBe('link_not_valid');
	expect(await createDbWorker.getClaimLinkEnd(project.id)).toBe(toIso(project.deleteAt));
});

describe('the page before a click', () => {
	it('shows who asked, when the database was made and when it is deleted now, and changes nothing', async () => {
		const before = await changes();
		for (const AGENT_SIGNUP of SWITCH_VALUES) {
			expect(await callFromPage('readKeepLink', makeEnv({ AGENT_SIGNUP }))).toEqual({
				state: 'open',
				agent: 'claude',
				emailHint: 'a•••@example.com',
				databaseCreatedAt: '2026-12-29T12:00:00Z',
				deletionDate: toIso(before.stored.keepUntil),
			});
		}
		expect(await changes()).toEqual(before);
		expect(services.events()).toEqual(SWITCH_VALUES.map(() => ['keep_page_viewed', { 'project-id': project.id }]));
	});

	it('shows the time the platform knows when there is none on record', async () => {
		services.platform.read = () => openLink(`proj_${randomId()}`);
		expect(await callFromPage('readKeepLink', testEnv)).toMatchObject({ state: 'open', deletionDate: '2027-01-28T12:00:00Z' });

		const unavailable = () => Promise.reject(new Error('unavailable'));
		const failing = { idFromName: String, get: () => ({ readOutcome: unavailable, readDates: unavailable }) };
		expect(await callFromPage('readKeepLink', makeEnv({ PROJECT_EXPIRY: failing }))).toMatchObject({
			state: 'open',
			deletionDate: '2027-01-28T12:00:00Z',
		});
	});

	it('has nothing to keep once the database was deleted, also when the platform does not know yet', async () => {
		await project.record.storeOutcome('deleted');
		expect(await callFromPage('readKeepLink', testEnv)).toEqual({ state: 'ended' });
	});
});

describe('the button "Keep my database"', () => {
	it('finishes like the code does', async () => {
		expect(await callFromPage('confirmKeepLink', testEnv)).toBe('kept');

		expect(services.platformCalls()).toEqual([
			['read', { token: TOKEN }],
			['confirm', { token: TOKEN }],
		]);
		expect(await project.record.readOutcome()).toBe('claimed');
		expect(services.events()).toEqual([
			[
				'claim_successful',
				{
					'project-id': project.id,
					'claim-message-variant': 'final',
					'workspace-id': '1',
					'database-id': '1',
					'claim-method': 'button',
					'new-account': true,
				},
			],
		]);

		// A second click finds the link used.
		expect(await callFromPage('confirmKeepLink', testEnv)).toBe('kept');
		expect(services.events()).toHaveLength(1);
	});

	it('changes nothing while the switch is closed, and works with every other value', async () => {
		const before = await changes();
		expect(await callFromPage('confirmKeepLink', makeEnv({ AGENT_SIGNUP: 'closed' }))).toBe('closed');
		expect(await changes()).toEqual(before);
		expect(services.calls).toEqual([]);

		for (const AGENT_SIGNUP of SWITCH_VALUES.filter((value) => value !== 'closed')) {
			state = 'open';
			expect(await callFromPage('confirmKeepLink', makeEnv({ AGENT_SIGNUP }))).toBe('kept');
		}
		expect(services.platformCalls().filter(([operation]) => operation === 'confirm')).toHaveLength(5);
	});

	it.each(refusals)('shows what became of it when the platform answers %s', async (code, status, expected) => {
		services.platform.confirm = () => platformError(code, status, { retryAfter: '60' });
		const { keepUntil } = await project.stored();
		expect(await callFromPage('confirmKeepLink', testEnv)).toBe(expected);

		expect(await project.record.read()).toBe(keepUntil);
		expect(await project.record.readOutcome()).toBeNull();
		expect(workflows(testEnv)).toEqual([]);
		expect(services.events()).toEqual([['keep_failed', { step: 'button', error: expect.any(String), 'project-id': project.id }]]);
	});

	it('can be pressed again when the platform did not answer', async () => {
		const confirm = services.platform.confirm;
		services.platform.confirm = () => Promise.reject(new DOMException('timed out', 'TimeoutError'));
		expect(await callFromPage('confirmKeepLink', testEnv)).toBe('try_again');
		services.platform.confirm = confirm;
		expect(await callFromPage('confirmKeepLink', testEnv)).toBe('kept');
	});

	it('puts the claim on record when the page loads again after the answer got lost', async () => {
		const confirm = services.platform.confirm;
		services.platform.confirm = async (body) => {
			await confirm(body);
			throw new DOMException('timed out', 'TimeoutError');
		};
		expect(await callFromPage('confirmKeepLink', testEnv)).toBe('try_again');
		expect(await project.record.readOutcome()).toBeNull();
		services.platform.confirm = confirm;
		services.calls.length = 0;

		// Not while the switch says that nothing may be confirmed.
		expect(await callFromPage('readKeepLink', makeEnv({ AGENT_SIGNUP: 'closed' }))).toEqual({ state: 'kept' });
		expect((await changes()).asked).toEqual([]);

		for (let load = 1; load <= 2; load++) {
			expect(await callFromPage('readKeepLink', testEnv)).toEqual({ state: 'kept' });
			expect(await project.record.readOutcome()).toBe('claimed');
			expect((await changes()).asked).toEqual([['confirm', { token: TOKEN }]]);
		}
		const claims = services.events().filter(([event]) => event === 'claim_successful');
		expect(claims).toEqual([[expect.any(String), expect.objectContaining({ 'project-id': project.id, 'claim-method': 'button' })]]);
	});

	it('shows that the database is kept also when its claim cannot be put on record', async () => {
		state = 'kept';
		for (const confirm of [() => platformError('try-again', 503), () => Promise.reject(new TypeError('Network connection lost'))]) {
			services.platform.confirm = confirm;
			expect(await callFromPage('readKeepLink', testEnv)).toEqual({ state: 'kept' });
		}
		expect(await project.record.readOutcome()).toBeNull();
		expect(services.events().map(([event]) => event)).toEqual(['keep_page_viewed', 'keep_page_viewed']);
	});

	it('does not ask for an account while the database is being deleted', async () => {
		const { keepUntil } = await project.stored();
		vi.spyOn(Date, 'now').mockReturnValue(keepUntil);
		await project.record.startDeletion();
		expect(await callFromPage('confirmKeepLink', testEnv)).toBe('ended');
		expect((await changes()).asked).toEqual([]);
	});

	it('goes on when the browser is gone', async () => {
		const { held, release } = hold();
		services.platform.confirm = () => held.then(() => moved(project.id, { confirmedVia: 'button' }));
		const ctx = createExecutionContext();
		const waitUntil = vi.spyOn(ctx, 'waitUntil');
		void new CreateDbWorker(ctx, testEnv as any).confirmKeepLink(TOKEN);
		await vi.waitFor(() => expect(services.platformCalls()).toHaveLength(2));
		expect(waitUntil).toHaveBeenCalledTimes(1);

		release();
		await waitUntil.mock.calls[0]![0];
		await waitOnExecutionContext(ctx);
		expect(await project.record.readOutcome()).toBe('claimed');
	});

	it('sends no event about a project that somebody asked to keep with telemetry off', async () => {
		await requestKeep(project, makeEnv(), { telemetry: false });
		services.calls.length = 0;
		await callFromPage('readKeepLink', testEnv);
		await callFromPage('confirmKeepLink', testEnv);
		expect(await project.record.readOutcome()).toBe('claimed');
		expect(services.events()).toEqual([]);
	});
});

describe('the button "This wasn\'t me"', () => {
	/** The time three days from the last whole second. */
	const inThreeDays = () => Math.floor(Date.now() / 1000) * 1000 + 3 * DAY_MS;

	it('leaves the database three days at most, with every value of the switch', async () => {
		for (const AGENT_SIGNUP of SWITCH_VALUES) {
			state = 'open';
			testEnv = makeEnv({ AGENT_SIGNUP });
			project = await newProject();
			await requestKeep(project, makeEnv());
			const from = inThreeDays();
			expect(await callFromPage('declineKeepLink', testEnv)).toBe('declined');

			const deleteAt = (await project.record.read())!;
			expect(deleteAt).toBeGreaterThanOrEqual(from);
			expect(deleteAt).toBeLessThanOrEqual(inThreeDays());
			expect(workflows(testEnv)).toEqual([[project.id, deleteAt]]);
			expect(services.platformCalls().pop()).toEqual(['decline', { token: TOKEN }]);
			expect(services.events().pop()).toEqual(['keep_declined', { 'project-id': project.id }]);
		}
	});

	it('gives a database no more time than it had', async () => {
		const tomorrow = Math.floor(Date.now() / 1000) * 1000 + DAY_MS;
		project = await newProject({ deleteAt: tomorrow });
		expect(await callFromPage('declineKeepLink', testEnv)).toBe('declined');
		expect(await project.record.read()).toBe(tomorrow);
	});

	it('leaves the database alone when somebody has asked with another address since', async () => {
		const { stored } = await changes();
		services.platform.decline = () => declined(project.id, false);
		expect(await callFromPage('declineKeepLink', testEnv)).toBe('declined');
		expect(await project.stored()).toEqual(stored);
		expect(workflows(testEnv)).toEqual([]);
		expect(services.events()).toEqual([['keep_declined', { 'project-id': project.id }]]);
	});

	it('makes up for a first try whose answer got lost', async () => {
		const decline = services.platform.decline;
		services.platform.decline = async (body) => {
			await decline(body);
			throw new DOMException('timed out', 'TimeoutError');
		};
		expect(await callFromPage('declineKeepLink', testEnv)).toBe('try_again');
		expect(await project.record.read()).toBe((await project.stored()).keepUntil);
		services.platform.decline = decline;

		expect(await callFromPage('declineKeepLink', testEnv)).toBe('declined');
		const deleteAt = await project.record.read();
		expect(deleteAt).toBeLessThanOrEqual(inThreeDays());
		expect(workflows(testEnv)).toEqual([[project.id, deleteAt]]);

		// Pressed once more a day later, nothing moves.
		vi.spyOn(Date, 'now').mockReturnValue(Date.now() + DAY_MS);
		expect(await callFromPage('declineKeepLink', testEnv)).toBe('declined');
		expect(await project.record.read()).toBe(deleteAt);
	});

	it('does not stop a later request that is accepted, and a refused one changes nothing', async () => {
		const { keepUntil } = await project.stored();
		await callFromPage('declineKeepLink', testEnv);
		const shortened = await project.record.read();
		expect(shortened).toBeLessThan(keepUntil);

		services.platform.request = () => platformError('rate-limit-exceeded', 429);
		expect((await requestKeep(project, makeEnv())).status).toBe(429);
		expect(await project.record.read()).toBe(shortened);

		services.platform.request = codeSent;
		expect((await requestKeep(project, makeEnv())).json().deletionDate).toBe(toIso(keepUntil));
		expect(await project.record.read()).toBe(keepUntil);

		// The old email again, while the newer request has another address.
		services.platform.decline = () => declined(project.id, false);
		expect(await callFromPage('declineKeepLink', testEnv)).toBe('declined');
		expect(await callFromPage('confirmKeepLink', testEnv)).toBe('declined');
		expect(await project.record.read()).toBe(keepUntil);
	});

	it.each(refusals)('changes nothing when the platform answers %s', async (code, status, expected) => {
		services.platform.decline = () => platformError(code, status);
		const { stored } = await changes();
		expect(await callFromPage('declineKeepLink', testEnv)).toBe(expected);
		expect(await project.stored()).toEqual(stored);
		expect(workflows(testEnv)).toEqual([]);
		expect(services.events()).toEqual([]);
	});

	/** The button while the record of the project cannot be reached: only the platform knows about it then. */
	const pressHalfWay = () => {
		const failing = { decline: () => Promise.reject(new Error('unavailable')), readDates: async () => ({}) };
		return callFromPage('declineKeepLink', makeEnv({ PROJECT_EXPIRY: { idFromName: String, get: () => failing } }));
	};

	it('asks to press again when the deletion time could not be moved in two tries', async () => {
		expect(await pressHalfWay()).toBe('try_again');
		expect(services.errors()).toEqual(Array(2).fill('[keep] no answer from the record of a project'));

		expect(await callFromPage('declineKeepLink', testEnv)).toBe('declined');
		expect(await project.record.read()).toBeLessThanOrEqual(inThreeDays());
	});

	it('is finished when the page loads again after it stopped half-way', async () => {
		await pressHalfWay();
		const { keepUntil } = await project.stored();
		expect(await project.record.read()).toBe(keepUntil);
		services.calls.length = 0;

		expect(await callFromPage('readKeepLink', testEnv)).toEqual({ state: 'declined' });
		const deleteAt = await project.record.read();
		expect(deleteAt).toBeLessThanOrEqual(inThreeDays());
		expect(workflows(testEnv)).toEqual([[project.id, deleteAt]]);
		const after = await changes();
		expect(after.asked).toEqual([['decline', { token: TOKEN }]]);

		// From then on, the page has nothing to finish.
		vi.spyOn(Date, 'now').mockReturnValue(Date.now() + HOUR_MS);
		expect(await callFromPage('readKeepLink', testEnv)).toEqual({ state: 'declined' });
		expect(await changes()).toEqual(after);
	});

	it('is finished in the same way when the answer to the request was never stored', async () => {
		project = await newProject();
		const { deleteAt: keepUntil } = (await project.record.keep({ noEvents: false }))!;
		await pressHalfWay();
		expect(await project.record.read()).toBe(keepUntil);

		expect(await callFromPage('readKeepLink', testEnv)).toEqual({ state: 'declined' });
		const deleteAt = await project.record.read();
		expect(deleteAt).toBeLessThanOrEqual(inThreeDays());
		expect(workflows(testEnv)).toEqual([[project.id, deleteAt]]);
	});

	it('is finished in the same way for a later request, also when an earlier one was declined completely', async () => {
		const { keepUntil } = await project.stored();
		await callFromPage('declineKeepLink', testEnv);
		const shortened = await project.record.read();
		expect(shortened).toBeLessThan(keepUntil);

		vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000);
		await requestKeep(project, makeEnv());
		await pressHalfWay();
		expect(await project.record.read()).toBe(keepUntil);
		testEnv = makeEnv();
		services.calls.length = 0;

		expect(await callFromPage('readKeepLink', testEnv)).toEqual({ state: 'declined' });
		const deleteAt = await project.record.read();
		expect(deleteAt).toBeLessThanOrEqual(inThreeDays());
		expect(workflows(testEnv)).toEqual([[project.id, deleteAt]]);
		expect((await changes()).asked).toEqual([['decline', { token: TOKEN }]]);
	});

	it('is not finished by the page when somebody has asked with another address since', async () => {
		state = 'declined';
		services.platform.decline = () => declined(project.id, false);
		const { stored } = await changes();
		expect(await callFromPage('readKeepLink', testEnv)).toEqual({ state: 'declined' });
		expect(await project.stored()).toEqual(stored);
		expect(workflows(testEnv)).toEqual([]);
	});

	it('shows that the request is stopped also when it cannot be finished, or when the database is gone', async () => {
		state = 'declined';
		const failing = { idFromName: String, get: () => ({ readDates: () => Promise.reject(new Error('unavailable')) }) };
		expect(await callFromPage('readKeepLink', makeEnv({ PROJECT_EXPIRY: failing }))).toEqual({ state: 'declined' });
		await project.record.storeOutcome('deleted');
		expect(await callFromPage('readKeepLink', testEnv)).toEqual({ state: 'declined' });
		expect((await changes()).asked).toEqual([]);

		// The answer does not wait for the record.
		const { held, release } = hold();
		const waiting = { idFromName: String, get: () => ({ readDates: () => held.then(() => ({})) }) };
		const ctx = createExecutionContext();
		expect(await new CreateDbWorker(ctx, makeEnv({ PROJECT_EXPIRY: waiting }) as any).readKeepLink(TOKEN)).toEqual({ state: 'declined' });
		release();
		await waitOnExecutionContext(ctx);
	});

	it('starts the workflow for the new time also when the first answer of the record got lost', async () => {
		const { record } = project;
		let tries = 0;
		const losing = {
			decline: async (input: { pressedAt: number; latest: number }) => {
				const deleteAt = await record.decline(input);
				if (++tries === 1) {
					throw new Error('unavailable');
				}
				return deleteAt;
			},
			readDates: () => record.readDates(),
		};
		testEnv = makeEnv({ PROJECT_EXPIRY: { idFromName: String, get: () => losing } });
		expect(await callFromPage('declineKeepLink', testEnv)).toBe('declined');
		expect(tries).toBe(2);
		expect(workflows(testEnv)).toEqual([[project.id, await record.read()]]);
	});

	it('changes nothing for a request that the platform accepted after the button was pressed', async () => {
		const { keepUntil } = await project.stored();
		const decline = services.platform.decline;
		services.platform.decline = async (body) => {
			const answer = await decline(body);
			vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000);
			expect((await requestKeep(project, makeEnv())).status).toBe(202);
			return answer;
		};
		expect(await callFromPage('declineKeepLink', testEnv)).toBe('declined');
		expect(await project.record.read()).toBe(keepUntil);
		expect(workflows(testEnv)).toEqual([]);
	});

	it('leaves enough time for its own workflow: nothing is deleted before', async () => {
		await callFromPage('declineKeepLink', testEnv);
		const deleteAt = (await project.record.read())!;
		vi.spyOn(Date, 'now').mockReturnValue(deleteAt - HOUR_MS);
		expect(await project.record.startDeletion()).toBe('postponed');
		vi.spyOn(Date, 'now').mockReturnValue(deleteAt + MINUTE_MS);
		expect(await project.record.startDeletion()).toBe('delete');
	});
});
