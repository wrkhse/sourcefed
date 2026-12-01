import assert from "node:assert/strict";
import { test } from "node:test";

import { installDaemonShutdown } from "./daemon.ts";

test("a stop signal stops the daemon before the process exits", async () => {
  const calls: string[] = [];
  let stopped: () => void = () => {};
  let exited: () => void = () => {};
  const stoppedOnce = new Promise<void>((resolve) => {
    stopped = resolve;
  });
  const exitedOnce = new Promise<void>((resolve) => {
    exited = resolve;
  });
  const cleanup = installDaemonShutdown(
    async () => {
      calls.push("stop");
      stopped();
    },
    (code) => {
      calls.push("exit:" + code);
      exited();
      return undefined as never;
    },
  );
  try {
    process.emit("SIGTERM");
    await stoppedOnce;
    await exitedOnce;
    assert.deepEqual(calls, ["stop", "exit:0"]);
    process.emit("SIGTERM");
    assert.deepEqual(calls, ["stop", "exit:0"]);
  } finally {
    cleanup();
  }
});
