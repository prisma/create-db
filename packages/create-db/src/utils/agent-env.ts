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

/** Which coding agent runs this command, as one of a few fixed names. */
export function agentClient(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CLAUDECODE !== undefined) return "claude-code";
  if (env.CURSOR_AGENT !== undefined) return "cursor";
  if (AGENT_ENV_VARS.some((key) => key.startsWith("CODEX_") && env[key] !== undefined)) {
    return "codex";
  }
  return "other";
}

/**
 * Whether a browser opened from here would be in front of the person. False
 * in CI, over SSH, and on Linux without a display.
 */
export function hasLocalBrowser(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (env.CI !== undefined || env.SSH_CONNECTION || env.SSH_TTY) return false;
  return platform !== "linux" || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}
