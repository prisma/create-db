import { describe, it, expect, vi, afterEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { handler as worker } from '../src/index';
import { closestRegion } from '../src/closest-region';

describe('closestRegion', () => {
	it.each([
		['Berlin', '52.5200', '13.4050', 'eu-central-1'],
		['London', '51.5074', '-0.1278', 'eu-west-3'],
		['New York', '40.7128', '-74.0060', 'us-east-1'],
		['Seattle', '47.6062', '-122.3321', 'us-west-1'],
		['Osaka', '34.6937', '135.5023', 'ap-northeast-1'],
		['Jakarta', '-6.2088', '106.8456', 'ap-southeast-1'],
		// Across the date line: a plain difference of longitudes would say us-west-1.
		['Kamchatka', '53.0452', '158.6483', 'ap-northeast-1'],
		['the opposite side of the Earth from Tokyo', '-35.6762', '-40.3497', 'us-east-1'],
		['the equator at the prime meridian', '0', '0', 'eu-west-3'],
	])('picks the region for %s', (_place, latitude, longitude, region) => {
		expect(closestRegion({ latitude, longitude })).toBe(region);
	});

	it.each([[undefined], [{}], [{ latitude: '52.5' }], [{ latitude: '', longitude: '' }], [{ latitude: 'north', longitude: 'east' }]])(
		'picks none for %j',
		(location) => {
			expect(closestRegion(location)).toBeNull();
		},
	);
});

describe('GET /regions/closest', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	async function get(cf?: Record<string, unknown>) {
		const ctx = createExecutionContext();
		const request = new Request('https://worker.example.com/regions/closest', { cf } as RequestInit);
		const res = await worker.fetch(
			request,
			{ ...env, CREATE_DB_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) } } as any,
			ctx,
		);
		await waitOnExecutionContext(ctx);
		return res;
	}

	it('answers with the region alone, from the place of the request, without asking anyone', async () => {
		const fetchMock = vi.spyOn(globalThis, 'fetch');

		const res = await get({ latitude: '48.8566', longitude: '2.3522', city: 'Paris' });

		expect(res.status).toBe(200);
		expect(res.headers.get('Cache-Control')).toBe('no-store');
		expect(await res.json()).toEqual({ region: 'eu-west-3' });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('answers null when the place is unknown', async () => {
		expect(await (await get()).json()).toEqual({ region: null });
	});
});
