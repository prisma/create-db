import { describe, expect, it } from 'vitest';
import { hashProof, proofHashes } from '../src/keep-proof';

/** Made with Node.js, not with this code, for the password `p@ss/wörd` and this project. Whoever makes a proof must get these values. */
const PROJECT_ID = 'proj_cmexample0001';
const PROOF = 'ctJZYs_eevxFHPnUSQPSEZClc7J6vWtTMYLgVlByCys';
const PROOF_HASH = 'e5c5fd71720678fc1e4f9b5c81ec7a3eb0af6a6b4981915f5ff0aa2bb11f9e6e';

const direct = (password: string) => `postgres://user:${encodeURIComponent(password)}@db.example.com:5432/postgres?sslmode=require`;
const pooled = (password: string) => `postgres://user:${encodeURIComponent(password)}@pooled.example.com:5432/postgres`;
const connection = (password: string) => ({
	endpoints: { direct: { connectionString: direct(password) }, pooled: { connectionString: pooled(password) } },
});

describe('proof hashes', () => {
	it('are the same as the ones another implementation makes', async () => {
		expect(await hashProof(PROOF)).toBe(PROOF_HASH);
		expect(await proofHashes(PROJECT_ID, [connection('p@ss/wörd')])).toEqual([PROOF_HASH]);
	});

	it('do not depend on the connection string or the form of the project id', async () => {
		for (const connectionString of [direct('p@ss/wörd'), pooled('p@ss/wörd')]) {
			for (const id of [PROJECT_ID, PROJECT_ID.replace('proj_', '')]) {
				expect(await proofHashes(id, [{ endpoints: { direct: { connectionString } } }])).toEqual([PROOF_HASH]);
			}
		}
	});

	it('differ for another password and another project', async () => {
		const hashes = [
			...(await proofHashes(PROJECT_ID, [connection('p@ss/wörd'), connection('other')])),
			...(await proofHashes('proj_cmexample0002', [connection('p@ss/wörd')])),
		];
		expect(hashes).toHaveLength(3);
		expect(new Set(hashes).size).toBe(3);
	});

	it('are left out for anything without a password', async () => {
		for (const connections of [
			undefined,
			null,
			'text',
			{},
			[],
			[null],
			[{}],
			[{ endpoints: null }],
			[{ endpoints: { direct: { port: 5432 }, pooled: null } }],
			[
				{
					endpoints: { direct: { connectionString: 'not a url' }, pooled: { connectionString: 'postgres://user@db.example.com/postgres' } },
				},
			],
			[{ endpoints: { direct: { connectionString: 'postgres://user:%zz@db.example.com/postgres' } } }],
		]) {
			expect(await proofHashes(PROJECT_ID, connections)).toEqual([]);
		}
	});
});
