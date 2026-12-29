import * as z from 'zod';
import { knownAgent } from './contract';

/** A proof, or the token of a link: 32 bytes in base64url. */
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const callFields = {
	projectId: z
		.string()
		.regex(/^(proj_)?[a-z0-9]{1,64}$/)
		.transform((projectId) => (projectId.startsWith('proj_') ? projectId : `proj_${projectId}`)),
	/** One for each connection string the command found. One right proof is enough. */
	proofs: z.array(z.string().regex(SECRET_PATTERN)).min(1).max(5),
	agent: z.string().transform(knownAgent),
	cliVersion: z.string().max(64).optional(),
	telemetry: z.boolean().default(true),
};

/** The address and the code are only strings here, because a wrong one has an error of its own. */
export const requestFields = z.object({ ...callFields, email: z.string() });
export const confirmFields = z.object({ ...callFields, code: z.string() });

export function isToken(token: unknown): token is string {
	return typeof token === 'string' && SECRET_PATTERN.test(token);
}

const MAX_EMAIL_LENGTH = 254;

/** One `@`, a domain with a dot in it, no spaces and no invisible characters. Whether it exists shows when the email is sent. */
const EMAIL_PATTERN = /^[^\s\p{C}@]+@[^\s\p{C}@.]+(\.[^\s\p{C}@.]+)+$/u;

/** The address in lower case, or undefined when it cannot be one. */
export function parseEmail(value: string): string | undefined {
	const email = value.trim().toLowerCase();
	return email.length <= MAX_EMAIL_LENGTH && EMAIL_PATTERN.test(email) ? email : undefined;
}

/** The six digits of a code, also when somebody wrote it as `123 456` or `123-456`. */
export function parseCode(value: string): string | undefined {
	const code = value.replace(/[\s-]/g, '');
	return /^\d{6}$/.test(code) ? code : undefined;
}
