/**
 * The exit code of a command that a signal stopped: 128 plus the signal's
 * number, which is what a shell reports for a process the signal ended.
 */
const EXIT_CODES = { SIGINT: 130, SIGTERM: 143 } as const;

type StopSignal = keyof typeof EXIT_CODES;

const STOP_SIGNALS = Object.keys(EXIT_CODES) as StopSignal[];

export interface WaitInterrupt {
  /** Aborts when SIGINT or SIGTERM arrives while listening. */
  readonly signal: AbortSignal;
  /** Start listening. Call when the wait for the new database starts. */
  listen(): void;
  /**
   * Stop listening. Call when the wait is over, on every path. After a signal
   * stopped the wait it keeps listening instead, so that a second signal
   * cannot end the process while the result is being written.
   */
  release(): void;
  /** The exit code for the signal that stopped the wait, or undefined when none did. */
  exitCode(): number | undefined;
}

/**
 * Lets SIGINT (Ctrl+C) and SIGTERM stop the wait for a new database instead
 * of the process. Between the create request's answer and the end of the
 * wait the database exists and nothing has been printed, so a process that
 * ended there would lose it. A signal in that time aborts `signal`; the
 * command then prints its result as usual and exits with `exitCode()`.
 *
 * Outside that time this adds no listener, and a signal is handled as before.
 * On Windows SIGTERM never arrives; listening for it is allowed.
 * @param onStop - Called once, at the signal, before anything else reacts to it
 */
export function createWaitInterrupt(onStop?: () => void): WaitInterrupt {
  const controller = new AbortController();
  let received: StopSignal | undefined;
  let listening = false;

  const onSignal = (signal: StopSignal) => {
    // A second signal changes nothing: the result is already on its way out.
    if (received) return;
    received = signal;
    onStop?.();
    controller.abort();
  };

  return {
    signal: controller.signal,
    listen() {
      if (listening) return;
      listening = true;
      // First in line: the terminal spinner listens too, and would print that
      // the command was cancelled.
      for (const signal of STOP_SIGNALS) process.prependListener(signal, onSignal);
    },
    release() {
      if (!listening || received) return;
      listening = false;
      for (const signal of STOP_SIGNALS) process.removeListener(signal, onSignal);
    },
    exitCode() {
      return received ? EXIT_CODES[received] : undefined;
    },
  };
}
