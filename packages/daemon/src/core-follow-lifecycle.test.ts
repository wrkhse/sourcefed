import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  InMemoryMonitorEventQueue,
  InMemoryMonitorStore,
  type MonitorTarget,
} from "@sourcefed/core";

type DaemonBundle = typeof import("./index.ts");
type Daemon = InstanceType<DaemonBundle["SourcefedDaemon"]>;

const BUNDLE = `${new URL("../dist/index.js", import.meta.url).href}?core-follow-lifecycle=1`;
const target: MonitorTarget = { kind: "test", id: "lifecycle" };
const ENV_KEYS = [
  "SOURCEFED_CORE_FOLLOW_BIN",
  "SOURCEFED_STATE_DIR",
  "SOURCEFED_TACK_SOCKET",
  "SOURCEFED_CORE_FOLLOW_PLUGIN",
] as const;
type Saved = Record<string, string | undefined>;

function saveEnv(): Saved {
  return Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreEnv(saved: Saved): void {
  for (const key of ENV_KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

async function marker(file: string, expected?: string): Promise<string> {
  const deadline = Date.now() + 10_000;
  let text = "";
  while (Date.now() < deadline) {
    try {
      text = await readFile(file, "utf8");
    } catch {
      text = "";
    }
    if (text.length > 0 && (expected === undefined || text === expected))
      return text;
    await delay(50);
  }
  assert.ok(text.length > 0, `${file} never appeared`);
  if (expected !== undefined) assert.equal(text, expected);
  return text;
}

test("monitor stop and daemon stop reap the detached core-follow child", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "sourcefed-cf-lifecycle-"),
  );
  const pidFile = path.join(directory, "pid");
  const exitFile = path.join(directory, "exit");
  const binary = path.join(directory, "fake-core");
  const saved = saveEnv();
  let daemon: Daemon | undefined;

  try {
    // The shell script stands in for the detached core-follow child: its marker file is the exit proof.
    await writeFile(
      binary,
      "#!/bin/sh\n" +
        `printf '%s' "$$" > "${pidFile}"\n` +
        `trap 'printf exited > "${exitFile}"; exit 0' TERM\n` +
        "while :; do sleep 1; done\n",
      { mode: 0o700 },
    );
    process.env.SOURCEFED_CORE_FOLLOW_BIN = binary;
    process.env.SOURCEFED_STATE_DIR = directory;
    delete process.env.SOURCEFED_TACK_SOCKET;
    delete process.env.SOURCEFED_CORE_FOLLOW_PLUGIN;

    const bundle = (await import(BUNDLE)) as DaemonBundle;
    daemon = new bundle.SourcefedDaemon({
      store: new InMemoryMonitorStore(),
      eventQueue: new InMemoryMonitorEventQueue(),
      pollLoopSec: 1,
    });
    await daemon.start();

    const created = await daemon.createMonitor(target, {
      name: "stop-monitor",
      sourceType: "core-follow",
      job: "stop-monitor",
      every: "60",
      pollIntervalSec: 1,
    });
    assert.ok(created.ok, "monitor creation succeeded");
    assert.ok(created.monitor, "creation returned a monitor");
    const monitorID = created.monitor.id;

    const firstPID = await marker(pidFile);
    assert.match(firstPID, /^\d+$/, "the child wrote its pid");

    const stopped = await daemon.stopMonitor(target, monitorID);
    assert.ok(stopped.ok, "monitor stop succeeded");
    assert.equal(
      await readFile(exitFile, "utf8"),
      "exited",
      "the child has exited when stopMonitor resolves",
    );

    await rm(pidFile, { force: true });
    await rm(exitFile, { force: true });

    await daemon.start();
    const second = await daemon.createMonitor(target, {
      name: "daemon-stop",
      sourceType: "core-follow",
      job: "daemon-stop",
      every: "60",
      pollIntervalSec: 1,
    });
    assert.ok(second.ok, "second monitor creation succeeded");
    assert.ok(second.monitor, "second creation returned a monitor");

    await marker(pidFile);
    await daemon.stop();
    assert.equal(await readFile(exitFile, "utf8"), "exited");
  } finally {
    await daemon?.stop().catch(() => {});
    restoreEnv(saved);
    await rm(directory, { recursive: true, force: true });
  }
});
