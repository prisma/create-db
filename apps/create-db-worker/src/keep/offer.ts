/**
 * How far keeping a database by email is switched on. The README explains the
 * values. Set `AGENT_SIGNUP` in the Cloudflare dashboard, not in
 * `wrangler.jsonc`: a value in the file comes back with every deploy.
 */
const SWITCH_VALUES = ['off', 'quiet', 'test', 'on', 'closed'] as const;
export type AgentSignup = (typeof SWITCH_VALUES)[number];
export type AgentSignupEnv = { AGENT_SIGNUP?: string };

/**
 * The value of the switch, in any case and with spaces around it: it is typed
 * by hand, and `closed` may have to work at once. A missing or unknown one is
 * `off`.
 */
export function agentSignup(env: AgentSignupEnv): AgentSignup {
	const typed = env.AGENT_SIGNUP?.trim().toLowerCase();
	return SWITCH_VALUES.find((value) => value === typed) ?? 'off';
}

/**
 * What the command tells the agent to offer the user when its task is done:
 * keeping the database with a code sent by email, or the claim link.
 */
export type AgentOffer = 'email' | 'link';

/**
 * Half of the projects, by their id alone, with or without its `proj_`. This is
 * `agentQuestionVariant` in `packages/create-db/src/utils/agent-question-variant.ts`,
 * which this worker cannot import. The salt is another one, so the halves here
 * have nothing to do with the halves there.
 */
function halfOf(projectId: string): AgentOffer {
	// FNV-1a, then a mix so that every bit of the hash reaches the lowest one.
	let hash = 0x811c9dc5;
	for (const character of `agent-signup:${projectId.replace(/^proj_/, '')}`) {
		hash = Math.imul(hash ^ (character.codePointAt(0) ?? 0), 0x01000193);
	}
	hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
	hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
	hash ^= hash >>> 16;
	return hash & 1 ? 'email' : 'link';
}

/** The offer for a new project. Undefined while the switch makes none. */
export function agentOffer(env: AgentSignupEnv, projectId: string): AgentOffer | undefined {
	switch (agentSignup(env)) {
		case 'on':
			return 'email';
		case 'test':
			return halfOf(projectId);
		default:
			return undefined;
	}
}
