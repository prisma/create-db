import { describe, it, expect, vi, afterEach } from 'vitest';
import { env, createExecutionContext, runInDurableObject, runDurableObjectAlarm } from 'cloudflare:test';
import CreateDbWorker from '../src/index';
import { type ClaimRequest, LOCK_MS, RETENTION_MS, SETTLE_MS } from '../src/claim-request';

const MINUTE_MS = 60 * 1000;
const namespace = (env as unknown as { CLAIM_REQUEST: DurableObjectNamespace<ClaimRequest> }).CLAIM_REQUEST;

const worker = () => new CreateDbWorker(createExecutionContext(), env as any);
const newId = () => crypto.randomUUID().replaceAll('-', '');
const request = (over = {}) => ({
	projectID: 'proj_1',
	code: 'BCDF-2345',
	pollTokenHash: 'a'.repeat(64),
	client: 'claude-code',
	expiresAt: Date.now() + 10 * MINUTE_MS,
	...over,
});

async function opened(over = {}) {
	const id = newId();
	expect(await worker().openClaimRequest(id, request(over))).toBe(true);
	return id;
}

/** Date.now() inside the Durable Object, which shares this isolate. */
function moveClock(ms: number) {
	const now = Date.now();
	vi.spyOn(Date, 'now').mockReturnValue(now + ms);
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe('claim requests', () => {
	it('waits until someone answers, then keeps the first answer and says who gave it', async () => {
		const id = await opened();
		expect((await worker().readClaimRequest(id))?.status).toBe('waiting');
		expect(await worker().finishClaimRequest(id, 'cancelled')).toEqual({ status: 'cancelled', ended: true });
		expect(await worker().finishClaimRequest(id, 'cancelled')).toEqual({ status: 'cancelled', ended: false });
		expect(await worker().finishClaimRequest(id, 'deleted')).toEqual({ status: 'cancelled', ended: false });
		expect((await worker().readClaimRequest(id))?.status).toBe('cancelled');
	});

	it('gives the status only for the right poll token, and nothing but the status', async () => {
		const id = await opened();
		const poll = await worker().pollClaimRequest(id, 'a'.repeat(64));
		expect(Object.keys(poll!).sort()).toEqual(['expiresAt', 'status']);
		expect(await worker().pollClaimRequest(id, 'b'.repeat(64))).toBeNull();
		expect(await worker().pollClaimRequest(newId(), 'a'.repeat(64))).toBeNull();
	});

	it('never hands out the stored hash of the poll token', async () => {
		const id = await opened();
		expect(JSON.stringify(await worker().readClaimRequest(id))).not.toContain('a'.repeat(64));
	});

	it('refuses an id that is not one of its own, and one that is taken', async () => {
		expect(await worker().openClaimRequest('proj_1', request())).toBe(false);
		expect(await worker().readClaimRequest('../x')).toBeNull();
		const id = await opened();
		expect(await worker().openClaimRequest(id, request({ projectID: 'proj_other' }))).toBe(false);
		expect((await worker().readClaimRequest(id))?.projectID).toBe('proj_1');
	});

	it('lets one of two approvals at the same time move the database', async () => {
		const id = await opened();
		const locks = await Promise.all([worker().lockClaimRequest(id), worker().lockClaimRequest(id)]);
		expect(locks.filter(Boolean)).toHaveLength(1);
	});

	it('does not let a cancel end a request whose database is being moved', async () => {
		const id = await opened();
		const key = await worker().lockClaimRequest(id);
		expect(await worker().finishClaimRequest(id, 'cancelled')).toEqual({ status: 'waiting', ended: false });
		expect(await worker().finishClaimRequest(id, 'deleted', key!)).toEqual({ status: 'deleted', ended: true });
	});

	it('reports a database that moved, however late the answer comes', async () => {
		const id = await opened();
		await worker().lockClaimRequest(id);
		moveClock(LOCK_MS + 1);
		expect((await worker().finishClaimRequest(id, 'cancelled'))?.ended).toBe(true);
		expect(await worker().finishClaimRequest(id, 'kept')).toEqual({ status: 'kept', ended: true });
		expect(await worker().finishClaimRequest(id, 'cancelled')).toEqual({ status: 'kept', ended: false });
	});

	it('does not let a late attempt free the lock of the next one', async () => {
		const id = await opened();
		const first = await worker().lockClaimRequest(id);
		moveClock(LOCK_MS + 1);
		expect(await worker().lockClaimRequest(id)).not.toBeNull();
		await worker().unlockClaimRequest(id, first!);
		expect(await worker().lockClaimRequest(id)).toBeNull();
	});

	it('remembers an attempt without an answer, and for how long it may still move the database', async () => {
		const id = await opened();
		const attempt = async () => (await worker().readClaimRequest(id))?.attempt;
		expect(await attempt()).toBe('none');
		await worker().lockClaimRequest(id);
		expect(await attempt()).toBe('open');
		moveClock(SETTLE_MS + 1);
		expect(await attempt()).toBe('past');
	});

	it('forgets an attempt that surely moved nothing, but not the one before it', async () => {
		const id = await opened();
		const attempt = async () => (await worker().readClaimRequest(id))?.attempt;
		await worker().unlockClaimRequest(id, (await worker().lockClaimRequest(id))!);
		expect(await attempt()).toBe('none');
		await worker().lockClaimRequest(id);
		moveClock(LOCK_MS + 1);
		await worker().unlockClaimRequest(id, (await worker().lockClaimRequest(id))!);
		expect(await attempt()).toBe('open');
	});

	it('does not call a request cancelled while the database may still move', async () => {
		const [open, past] = [await opened(), await opened()];
		await worker().lockClaimRequest(open);
		await worker().lockClaimRequest(past);
		const now = Date.now();
		const clock = vi.spyOn(Date, 'now').mockReturnValue(now + LOCK_MS + 1);
		expect(await worker().finishClaimRequest(open, 'cancelled')).toEqual({ status: 'uncertain', ended: true });
		clock.mockReturnValue(now + SETTLE_MS + 1);
		expect(await worker().finishClaimRequest(past, 'cancelled')).toEqual({ status: 'cancelled', ended: true });
	});

	it('belongs to the first browser that opens it', async () => {
		const id = await opened();
		expect((await worker().readClaimRequest(id))?.browser).toBeNull();
		const answers = await Promise.all(['one', 'two'].map((browser) => worker().bindClaimRequest(id, browser)));
		expect(answers.filter(Boolean)).toHaveLength(1);
		const { browser } = (await worker().readClaimRequest(id))!;
		expect(await worker().bindClaimRequest(id, browser!)).toBe(true);
		expect(await worker().bindClaimRequest(newId(), 'one')).toBe(false);
	});

	it('can be tried again after an attempt that moved nothing, or that never came back', async () => {
		const id = await opened();
		await worker().unlockClaimRequest(id, (await worker().lockClaimRequest(id))!);
		expect(await worker().lockClaimRequest(id)).not.toBeNull();
		moveClock(LOCK_MS + 1);
		expect(await worker().lockClaimRequest(id)).not.toBeNull();
	});

	it('expires, and can then be neither approved nor cancelled', async () => {
		const id = await opened();
		moveClock(10 * MINUTE_MS + 1);
		expect((await worker().pollClaimRequest(id, 'a'.repeat(64)))?.status).toBe('expired');
		expect(await worker().lockClaimRequest(id)).toBeNull();
		expect(await worker().finishClaimRequest(id, 'cancelled')).toEqual({ status: 'expired', ended: false });
	});

	it('finishes an approval that started just before the end', async () => {
		const id = await opened({ expiresAt: Date.now() + 1000 });
		await worker().lockClaimRequest(id);
		moveClock(2000);
		expect((await worker().readClaimRequest(id))?.status).toBe('waiting');
		expect((await worker().finishClaimRequest(id, 'kept'))?.ended).toBe(true);
		expect((await worker().readClaimRequest(id))?.status).toBe('kept');
	});

	it('rejects a result that is not on the list', async () => {
		const id = await opened();
		expect(await worker().finishClaimRequest(id, 'https://example.com' as any)).toEqual({ status: 'waiting', ended: false });
	});

	it('removes itself an hour after it has expired', async () => {
		const expiresAt = Date.now() + 10 * MINUTE_MS;
		const id = await opened({ expiresAt });
		const stub = namespace.get(namespace.idFromName(id));
		expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBe(expiresAt + RETENTION_MS);
		await runDurableObjectAlarm(stub);
		expect(await worker().readClaimRequest(id)).toBeNull();
	});

	it('has no HTTP route', async () => {
		const id = await opened();
		for (const path of [`/claim-requests/${id}`, `/openClaimRequest`]) {
			const response = await worker().fetch(new Request(`https://create-db-temp.prisma.io${path}`));
			expect(response.status).toBe(405);
		}
	});
});
