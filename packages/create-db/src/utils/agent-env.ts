// These markers are injected into child processes. Ordinary terminals can
// also have API keys and CODEX_HOME, so those aren't agent signals.
const AGENT_ENV_VARS = {
  claude: ["CLAUDECODE"],
  cursor: ["CURSOR_AGENT"],
  codex: [
    "CODEX_CI",
    "CODEX_THREAD_ID",
    "CODEX_SESSION_ID",
    "CODEX_SANDBOX",
    "CODEX_SANDBOX_NETWORK_DISABLED",
  ],
} as const;

export type AgentName = keyof typeof AGENT_ENV_VARS | "none";

/**
 * The coding agent this process runs under, for the analytics events: one of
 * the names above, never the value of a variable. `none` is a person or an
 * agent that sets no known marker. When an agent starts another one, both
 * markers are set and the first name in the list wins.
 */
export function agentName(env: NodeJS.ProcessEnv = process.env): AgentName {
  for (const [name, keys] of Object.entries(AGENT_ENV_VARS)) {
    if (keys.some((key) => env[key] !== undefined)) return name as AgentName;
  }
  return "none";
}

/** A CI runner or agent may allocate a pseudo-terminal without a person at it. */
export function isPlainOutput(output: NodeJS.WriteStream = process.stdout): boolean {
  return (
    !output.isTTY ||
    process.env.CI !== undefined ||
    agentName() !== "none"
  );
}
