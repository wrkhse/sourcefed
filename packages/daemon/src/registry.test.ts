import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import {
  clearAckHandlers,
  InMemoryMonitorEventQueue,
  InMemoryMonitorStore,
  notifyAck,
  registerAckHandler,
  type MonitorTarget,
} from "@sourcefed/core";
import { daemonEnvironment } from "./utils";

type DaemonBundle = typeof import("./index.ts");

const BIN = "SOURCEFED_CORE_FOLLOW_BIN";
const SOCKET = "SOURCEFED_TACK_SOCKET";
const PLUGIN = "SOURCEFED_CORE_FOLLOW_PLUGIN";
const keys = [BIN, SOCKET, PLUGIN] as const;
const target: MonitorTarget = { kind: "test", id: "session-1" };

/** A fresh copy of the built daemon, so each case sees the environment at its import. */
function bundleURL(variant: string): string {
  return `${new URL("../dist/index.js", import.meta.url).href}?variant=${variant}`;
}

type Saved = Record<string, string | undefined>;

function save(): Saved {
  return Object.fromEntries(keys.map((key) => [key, process.env[key]]));
}

function restore(saved: Saved): void {
  for (const key of keys) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function offeredTypes(daemon: DaemonBundle): Array<string | undefined> {
  const schema = daemon.monitorCreateToolSchema() as {
    properties: {
      source: {
        anyOf: Array<{ properties: { type: { enum?: string[] } } }>;
      };
    };
  };

  return schema.properties.source.anyOf.map(
    (branch) => branch.properties.type.enum?.[0],
  );
}

describe("core-follow registration", () => {
  test("without a binary, the source is hidden and its creation is refused", async () => {
    const saved = save();
    delete process.env[BIN];

    try {
      const daemon = (await import(bundleURL("without-bin"))) as DaemonBundle;

      assert.equal(daemon.SOURCE_TYPES.includes("core-follow"), false);
      assert.equal(offeredTypes(daemon).includes("core-follow"), false);

      const service = new daemon.SourcefedDaemon({
        store: new InMemoryMonitorStore(),
        eventQueue: new InMemoryMonitorEventQueue(),
      });
      const result = await service.createMonitor(target, {
        name: "follow",
        sourceType: "core-follow",
      });
      assert.deepEqual(result, {
        ok: false,
        error: "core-follow-not-configured",
      });
      await service.stop();
    } finally {
      restore(saved);
    }
  });

  test("with a bare binary name, the source is hidden and its creation is refused", async () => {
    const saved = save();
    process.env[BIN] = "sourcefed-core";

    try {
      const daemon = (await import(bundleURL("bare-bin"))) as DaemonBundle;

      assert.equal(daemon.SOURCE_TYPES.includes("core-follow"), false);
      assert.equal(offeredTypes(daemon).includes("core-follow"), false);

      const service = new daemon.SourcefedDaemon({
        store: new InMemoryMonitorStore(),
        eventQueue: new InMemoryMonitorEventQueue(),
      });
      const result = await service.createMonitor(target, {
        name: "follow",
        sourceType: "core-follow",
      });
      assert.deepEqual(result, {
        ok: false,
        error: "core-follow-binary-not-absolute",
      });
      await service.stop();
    } finally {
      restore(saved);
    }
  });

  test("with a binary, the source is offered and its settings are inherited", async () => {
    const saved = save();
    const binary = path.join(os.tmpdir(), "sourcefed-core-follow");
    const socket = path.join(os.tmpdir(), "sourcefed-core-follow.sock");
    const plugin = path.join(os.tmpdir(), "sourcefed-core-follow-plugin");
    process.env[BIN] = binary;
    process.env[SOCKET] = socket;
    process.env[PLUGIN] = plugin;

    try {
      const daemon = (await import(bundleURL("with-bin"))) as DaemonBundle;

      assert.equal(daemon.SOURCE_TYPES.includes("core-follow"), true);
      assert.equal(offeredTypes(daemon).includes("core-follow"), true);

      const inherited = daemonEnvironment();
      assert.equal(inherited[BIN], binary);
      assert.equal(inherited[SOCKET], socket);
      assert.equal(inherited[PLUGIN], plugin);
    } finally {
      restore(saved);
    }
  });
});

describe("ack callback bridge", () => {
  test("notifyAck reaches the registered handler with exact ids until unregister", () => {
    clearAckHandlers();

    try {
      const calls: string[][] = [];
      const unregister = registerAckHandler("m-1", (ids) => {
        calls.push(ids);
      });

      notifyAck("m-1", ["e-1", "e-2"]);

      assert.deepEqual(calls, [["e-1", "e-2"]]);

      notifyAck("m-1", []);
      notifyAck("m-2", ["e-3"]);

      assert.deepEqual(calls, [["e-1", "e-2"]]);

      unregister();
      notifyAck("m-1", ["e-4"]);

      assert.deepEqual(calls, [["e-1", "e-2"]]);
    } finally {
      clearAckHandlers();
    }
  });
});
