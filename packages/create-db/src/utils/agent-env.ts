// These markers are injected into child processes. Ordinary terminals can
// also have API keys and CODEX_HOME, so those aren't agent signals.
const AGENT_ENV_VARS = [
  "CLAUDECODE",
  "CURSOR_AGENT",
  "CODEX_CI",
  "CODEX_THREAD_ID",
  "CODEX_SESSION_ID",
  "CODEX_SANDBOX",
  "CODEX_SANDBOX_NETWORK_DISABLED",
];

/** A CI runner or agent may allocate a pseudo-terminal without a person at it. */
export function isPlainOutput(output: NodeJS.WriteStream = process.stdout): boolean {
  return (
    !output.isTTY ||
    process.env.CI !== undefined ||
    AGENT_ENV_VARS.some((key) => process.env[key] !== undefined)
  );
}
