import { afterEach, describe, expect, it, vi } from "vitest";

import { createWaitInterrupt, type WaitInterrupt } from "../src/cli/interrupt.js";

// The listeners are called directly, as Node calls them for a signal: sending
// a real signal would reach the test runner too.

const SIGNALS = ["SIGINT", "SIGTERM"] as const;

/** Listeners that are not this test's, for example the test runner's own. */
const foreign = new Set<unknown>(SIGNALS.flatMap((signal) => process.listeners(signal)));
const own = (signal: (typeof SIGNALS)[number]) =>
  process.listeners(signal).filter((listener) => !foreign.has(listener));

const counts = () => SIGNALS.map((signal) => process.listenerCount(signal));

/** What Node does when the signal arrives: call the listeners, first in line first. */
function deliver(signal: (typeof SIGNALS)[number]) {
  for (const listener of own(signal)) (listener as (s: string) => void)(signal);
}

describe("createWaitInterrupt", () => {
  const before = counts();
  let interrupt: WaitInterrupt | undefined;

  afterEach(() => {
    // After a signal the listeners stay until the process ends: take them off by hand.
    for (const signal of SIGNALS) {
      for (const listener of own(signal)) process.removeListener(signal, listener);
    }
    interrupt = undefined;
    expect(counts()).toEqual(before);
  });

  it("listens for nothing until the wait starts", () => {
    interrupt = createWaitInterrupt();

    expect(counts()).toEqual(before);
    expect(interrupt.signal.aborted).toBe(false);
    expect(interrupt.exitCode()).toBeUndefined();
  });

  it("listens for SIGINT and SIGTERM during the wait and for nothing after it", () => {
    interrupt = createWaitInterrupt();

    interrupt.listen();
    expect(counts()).toEqual(before.map((count) => count + 1));

    interrupt.release();
    expect(counts()).toEqual(before);
    expect(interrupt.signal.aborted).toBe(false);
    expect(interrupt.exitCode()).toBeUndefined();
  });

  it("adds one listener per signal however often the wait is said to start or end", () => {
    interrupt = createWaitInterrupt();

    interrupt.listen();
    interrupt.listen();
    expect(counts()).toEqual(before.map((count) => count + 1));

    interrupt.release();
    interrupt.release();
    expect(counts()).toEqual(before);
  });

  it("does nothing when the wait ends without having started", () => {
    interrupt = createWaitInterrupt();

    interrupt.release();

    expect(counts()).toEqual(before);
  });

  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)("aborts on %s and gives exit code %i", (signal, code) => {
    const onStop = vi.fn();
    interrupt = createWaitInterrupt(onStop);
    interrupt.listen();

    deliver(signal);

    expect(interrupt.signal.aborted).toBe(true);
    expect(interrupt.exitCode()).toBe(code);
    expect(onStop).toHaveBeenCalledOnce();
  });

  it("calls onStop before it aborts, and before a listener that was there first", () => {
    const order: string[] = [];
    const earlier = () => order.push("earlier listener");
    process.on("SIGINT", earlier);
    interrupt = createWaitInterrupt(() => order.push("onStop"));
    interrupt.signal.addEventListener("abort", () => order.push("abort"));
    interrupt.listen();

    deliver("SIGINT");

    expect(order).toEqual(["onStop", "abort", "earlier listener"]);
  });

  it("ignores a second signal and keeps the first one's exit code", () => {
    const onStop = vi.fn();
    interrupt = createWaitInterrupt(onStop);
    interrupt.listen();

    deliver("SIGINT");
    deliver("SIGTERM");
    deliver("SIGINT");

    expect(interrupt.exitCode()).toBe(130);
    expect(onStop).toHaveBeenCalledOnce();
  });

  it("keeps listening after a signal, so a second one cannot end the process during the output", () => {
    interrupt = createWaitInterrupt();
    interrupt.listen();

    deliver("SIGTERM");
    interrupt.release();

    expect(counts()).toEqual(before.map((count) => count + 1));
  });

  it("does not react to a signal after the wait ended", () => {
    interrupt = createWaitInterrupt();
    interrupt.listen();
    interrupt.release();

    deliver("SIGINT");

    expect(interrupt.signal.aborted).toBe(false);
    expect(interrupt.exitCode()).toBeUndefined();
  });
});
