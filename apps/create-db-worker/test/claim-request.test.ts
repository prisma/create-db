import { describe, it, expect, vi, afterEach } from 'vitest';
import { env, createExecutionContext, runInDurableObject, runDurableObjectAlarm } from 'cloudflare:test';
import CreateDbWorker from '../src/index';
import { type ClaimRequest, LOCK_MS, RETENTION_MS } from '../src/claim-request';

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

	it('remembers that someone approved', async () => {
		const id = await opened();
		expect((await worker().readClaimRequest(id))?.attempted).toBe(false);
		await worker().unlockClaimRequest(id, (await worker().lockClaimRequest(id))!);
		expect((await worker().readClaimRequest(id))?.attempted).toBe(true);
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
