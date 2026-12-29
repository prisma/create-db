/**
 * Shows that a caller has the connection string of one database, without
 * sending the string. The project id cannot show that: it is part of the claim
 * link, which people share.
 *
 * The proof is an HMAC of the project id with the database password as the key.
 * This worker makes it once, when the platform hands out the password, and keeps
 * only its SHA-256. So what is stored can neither open the database nor be sent
 * as a proof. The direct and the pooled string have the same password and give
 * the same proof.
 */

/** Part of every proof, so a signature made for something else is never one. A new way to make proofs needs a new version. */
const PROOF_CONTEXT = 'create-db keep v1:';

const encoder = new TextEncoder();

const toHex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');

const toBase64Url = (bytes: ArrayBuffer) =>
	btoa(String.fromCharCode(...new Uint8Array(bytes)))
		.replaceAll('+', '-')
		.replaceAll('/', '_')
		.replaceAll('=', '');

function passwordOf(connectionString: unknown): string | undefined {
	if (typeof connectionString !== 'string') {
		return undefined;
	}
	try {
		return decodeURIComponent(new URL(connectionString).password) || undefined;
	} catch {
		return undefined;
	}
}

async function proofFor(password: string, projectID: string): Promise<string> {
	const key = await crypto.subtle.importKey('raw', encoder.encode(password), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const message = encoder.encode(PROOF_CONTEXT + projectID.replace(/^proj_/, ''));
	return toBase64Url(await crypto.subtle.sign('HMAC', key, message));
}

/** What is stored of a proof: its SHA-256 in hex. */
export async function hashProof(proof: string): Promise<string> {
	return toHex(await crypto.subtle.digest('SHA-256', encoder.encode(proof)));
}

type Connection = { endpoints?: { direct?: Endpoint; pooled?: Endpoint } | null } | null | undefined;
type Endpoint = { connectionString?: unknown } | null | undefined;

/** The hashes of the proofs these connections can make, one for each password. Empty when none has a password. */
export async function proofHashes(projectID: string, connections: unknown): Promise<string[]> {
	const strings = (Array.isArray(connections) ? (connections as Connection[]) : []).flatMap((connection) => [
		connection?.endpoints?.direct?.connectionString,
		connection?.endpoints?.pooled?.connectionString,
	]);
	const passwords = new Set(strings.map(passwordOf).filter((password) => password !== undefined));
	return Promise.all([...passwords].map(async (password) => hashProof(await proofFor(password, projectID))));
}
