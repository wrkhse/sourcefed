import assert from "node:assert/strict";
import type { SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import {
  clearClosed,
  closedMonitorCount,
  closeMonitor,
  isClosed,
  markClosed,
  MAX_CLOSED_MONITORS,
  type MonitorEvent,
  type SourcePollResult,
} from "@sourcefed/core";
import type { SourceContext } from "@sourcefed/sdk";
import { coreFollowSource } from "./monitor.ts";
import {
  ACK_REFUSAL_ID_TOO_LONG,
  ACK_REFUSAL_PREFIX_MISMATCH,
  acknowledgeCoreFollow,
  BACKOFF_MS,
  closeCoreFollow,
  coreFollowAckCount,
  coreFollowAckStatus,
  CoreFollowAckIdError,
  CoreFollowBinaryNotAbsoluteError,
  CoreFollowBinaryNotConfiguredError,
  coreFollowIdleMs,
  coreFollowRefusalsFor,
  coreFollowRunnerIds,
  MAX_ACKED_IDS,
  MAX_ACK_ID_BYTES,
  MAX_ACK_STATUS_COUNT,
  MAX_CORE_LINE_BYTES,
  pollCoreFollow,
  rawAckID,
  restartLimitFor,
  saturatingAckCount,
  type CoreFollowDeps,
} from "./poll.ts";
import type { CoreFollowSource } from "./schema.ts";

let savedBinary: string | undefined;

function eventsOf(result: SourcePollResult): MonitorEvent[] {
  if ("events" in result) return result.events;

  throw new Error("the poll was deferred");
}

/** Let the serialized ack-write chain drain without waiting on a real timer. */
function flushAckWrites(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

type SpawnCall = {
  command: string;
  args: string[];
  options: SpawnOptions;
};

type KillCall = { pid: number; signal: NodeJS.Signals };

type StubDeps = Required<CoreFollowDeps>;

class StubChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly writes: string[] = [];
  readonly stdin = {
    write: (chunk: string) => {
      this.writes.push(chunk);
      return true;
    },
  };
  private gone = false;

  get exited(): boolean {
    return this.gone;
  }

  constructor(readonly pid: number) {
    super();
  }

  line(json: unknown): void {
    this.stdout.emit("data", Buffer.from(JSON.stringify(json) + "\n"));
  }

  note(text: string): void {
    this.stderr.emit("data", Buffer.from(text));
  }

  exit(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    if (this.gone) return;
    this.gone = true;
    this.emit("exit", code, signal);
  }
}

type Harness = {
  source: CoreFollowSource;
  context: SourceContext<CoreFollowSource>;
  deps: StubDeps;
  calls: SpawnCall[];
  children: StubChild[];
  sleeps: number[];
  kills: KillCall[];
  child: () => StubChild;
};

function harness(job: string, clock: { now: Date }): Harness {
  const source: CoreFollowSource = {
    type: "core-follow",
    job,
    every: "60",
  };
  const calls: SpawnCall[] = [];
  const children: StubChild[] = [];
  const sleeps: number[] = [];
  const kills: KillCall[] = [];

  const spawn = ((command: string, args: string[], options: SpawnOptions) => {
    calls.push({ command, args, options });
    const child = new StubChild(4000 + children.length);
    children.push(child);
    return child;
  }) as unknown as StubDeps["spawn"];

  const deps: StubDeps = {
    spawn,
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
    kill: (pid: number, signal: NodeJS.Signals) => {
      kills.push({ pid, signal });
      const child = children.find((item) => item.pid === Math.abs(pid));
      child?.exit(0, signal);
    },
  };

  return {
    source,
    context: {
      source,
      cursor: undefined,
      monitorId: `core-follow-test-${job}`,
      http: {} as never,
      mcp: {} as never,
      now: () => clock.now,
    },
    deps,
    calls,
    children,
    sleeps,
    kills,
    child: () => {
      const child = children.at(-1);
      if (!child) throw new Error("no child spawned");
      return child;
    },
  };
}

/** Composite queued id the daemon hands to acknowledgeEvents. */
function queued(h: Harness, raw: string): string {
  return h.context.monitorId + ":" + raw;
}

describe("core-follow bridge", () => {
  before(() => {
    savedBinary = process.env.SOURCEFED_CORE_FOLLOW_BIN;
    process.env.SOURCEFED_CORE_FOLLOW_BIN = path.join(
      os.tmpdir(),
      "sourcefed-core",
    );
  });

  after(() => {
    if (savedBinary === undefined) delete process.env.SOURCEFED_CORE_FOLLOW_BIN;
    else process.env.SOURCEFED_CORE_FOLLOW_BIN = savedBinary;
  });

  test("an_ack_waits_for_delivery", async () => {
    const clock = { now: new Date("2026-11-29T00:00:00Z") };
    const h = harness("ack", clock);
    const line = {
      id: "timer:ack:2026-11-29T00:00:00Z",
      kind: "timer.fired",
      summary: "timer ack fired",
    };

    try {
      const first = await pollCoreFollow(h.context, h.deps);
      assert.deepEqual(eventsOf(first), []);

      h.child().line(line);
      const delivered = await pollCoreFollow(h.context, h.deps);
      assert.deepEqual(
        eventsOf(delivered).map((event) => event.id),
        [line.id],
      );
      assert.deepEqual(h.child().writes, []);

      // The stub replays on this child: the intake path is the same one a fresh
      // child uses when it re-emits a still-pending id from its state directory.
      h.child().line(line);
      const replay = await pollCoreFollow(h.context, h.deps);
      assert.deepEqual(
        eventsOf(replay).map((event) => event.id),
        [line.id],
      );
      assert.deepEqual(h.child().writes, []);

      acknowledgeCoreFollow(h.context.monitorId, [queued(h, line.id)]);
      await Promise.resolve();
      assert.deepEqual(h.child().writes, [`ack ${line.id}\n`]);
    } finally {
      await closeCoreFollow(h.context.monitorId, h.deps);
    }
  });

  test("a_replayed_unacked_event_is_delivered_again", async () => {
    const clock = { now: new Date("2026-11-29T00:00:00Z") };
    const h = harness("replay", clock);
    const line = { id: "timer:replay:1", kind: "timer.fired" };

    try {
      await pollCoreFollow(h.context, h.deps);
      h.child().line(line);
      const unacked = await pollCoreFollow(h.context, h.deps);
      assert.deepEqual(
        eventsOf(unacked).map((event) => event.id),
        [line.id],
      );
      assert.equal(eventsOf(unacked)[0]?.summary, "timer.fired");

      h.child().line(line);
      const again = await pollCoreFollow(h.context, h.deps);
      assert.deepEqual(
        eventsOf(again).map((event) => event.id),
        [line.id],
      );
      assert.deepEqual(h.child().writes, []);

      acknowledgeCoreFollow(h.context.monitorId, [queued(h, line.id)]);
      await Promise.resolve();
      assert.deepEqual(h.child().writes, [`ack ${line.id}\n`]);

      h.child().line(line);
      const consumed = await pollCoreFollow(h.context, h.deps);
      assert.deepEqual(eventsOf(consumed), []);
      await Promise.resolve();
      assert.deepEqual(h.child().writes, [
        `ack ${line.id}\n`,
        `ack ${line.id}\n`,
      ]);
    } finally {
      await closeCoreFollow(h.context.monitorId, h.deps);
    }
  });

  test("an_id_less_child_line_is_refused_by_name", async () => {
    const clock = { now: new Date("2026-11-29T00:00:00Z") };
    const h = harness("id-less", clock);

    try {
      await pollCoreFollow(h.context, h.deps);

      h.child().line({ kind: "timer.fired", summary: "no id" });
      h.child().line({ id: "", kind: "timer.fired", summary: "empty id" });

      const refused = await pollCoreFollow(h.context, h.deps);
      assert.deepEqual(eventsOf(refused), []);
      assert.deepEqual(coreFollowAckStatus(h.context.monitorId).refused, {
        "core-ack-id-missing": 2,
      });

      h.child().line({ id: "id-less-valid", kind: "timer.fired" });
      const delivered = await pollCoreFollow(h.context, h.deps);
      assert.deepEqual(
        eventsOf(delivered).map((event) => event.id),
        ["id-less-valid"],
      );
    } finally {
      await closeCoreFollow(h.context.monitorId, h.deps);
    }
  });

  test("an_over_long_line_and_an_oversized_id_are_rejected_by_name", async () => {
    const clock = { now: new Date("2026-11-29T00:00:00Z") };
    const h = harness("limits", clock);
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => {
      warnings.push(String(message));
    };

    try {
      await pollCoreFollow(h.context, h.deps);
      h.child().line({
        id: "long",
        kind: "timer.fired",
        summary: "x".repeat(MAX_CORE_LINE_BYTES),
      });
      h.child().line({
        id: "i".repeat(MAX_ACK_ID_BYTES + 1),
        kind: "timer.fired",
      });
      h.child().line({ id: "ok", kind: "timer.fired" });

      const result = await pollCoreFollow(h.context, h.deps);
      assert.deepEqual(warnings, [
        "core-line-too-long",
        "core-ack-id-too-long",
      ]);
      assert.deepEqual(
        eventsOf(result).map((event) => event.id),
        ["ok"],
      );
      assert.equal(eventsOf(result)[0]?.summary, "timer.fired");
      assert.equal(
        coreFollowSource.detail(h.source),
        "every 60s · core-ack-id-too-long · core-line-too-long",
      );
      assert.deepEqual(coreFollowRefusalsFor("core-follow:limits:60"), [
        "core-ack-id-too-long",
        "core-line-too-long",
      ]);
    } finally {
      console.warn = originalWarn;
      await closeCoreFollow(h.context.monitorId, h.deps);
    }
  });

  test("a_silent_child_is_reaped_and_restarted", async () => {
    const clock = { now: new Date("2026-11-29T00:00:00Z") };
    const h = harness("idle", clock);

    try {
      assert.equal(coreFollowIdleMs(60), 150_000);
      await pollCoreFollow(h.context, h.deps);

      for (let index = 0; index < 5; index += 1) {
        clock.now = new Date(clock.now.getTime() + 150_001);
        await pollCoreFollow(h.context, h.deps);
      }

      assert.deepEqual(
        h.kills,
        h.children
          .slice(0, 5)
          .map((child) => ({ pid: -child.pid, signal: "SIGTERM" })),
      );
      assert.deepEqual(h.sleeps, BACKOFF_MS.slice(0, 5));
      assert.equal(h.calls.length, 6);
      assert.equal(restartLimitFor(h.context.monitorId), true);
      assert.equal(
        coreFollowSource.detail(h.source),
        "every 60s · core-follow-restart-limit",
      );
    } finally {
      await closeCoreFollow(h.context.monitorId, h.deps);
    }
  });

  test("a_clean_exit_respawns_without_backoff_and_a_line_resets_the_count", async () => {
    const clock = { now: new Date("2026-11-29T00:00:00Z") };
    const h = harness("clean", clock);

    try {
      await pollCoreFollow(h.context, h.deps);
      h.child().note("sourcefed-core: follow-complete\n");
      h.child().exit(0, null);
      await pollCoreFollow(h.context, h.deps);
      assert.equal(h.calls.length, 2);
      assert.deepEqual(h.sleeps, []);

      h.child().exit(0, null);
      await pollCoreFollow(h.context, h.deps);
      assert.equal(h.calls.length, 3);
      assert.deepEqual(h.sleeps, [1000]);

      h.child().line({ id: "healthy", kind: "timer.fired" });
      const delivered = await pollCoreFollow(h.context, h.deps);
      assert.deepEqual(
        eventsOf(delivered).map((event) => event.id),
        ["healthy"],
      );

      h.child().exit(0, null);
      await pollCoreFollow(h.context, h.deps);
      assert.equal(h.calls.length, 4);
      assert.deepEqual(h.sleeps, [1000, 1000]);
    } finally {
      await closeCoreFollow(h.context.monitorId, h.deps);
    }
  });

  test("a_failed_child_spawn_is_reported_and_backs_off", async () => {
    const clock = { now: new Date("2026-11-29T00:00:00Z") };
    const h = harness("spawn-error", clock);
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(...args.map(String));
    };

    try {
      await pollCoreFollow(h.context, h.deps);

      h.child().emit("error", new Error("spawn failed"));

      await pollCoreFollow(h.context, h.deps);

      assert.equal(warnings.includes("core-follow-spawn-error"), true);
      assert.equal(h.sleeps.includes(BACKOFF_MS[0]), true);
      assert.equal(h.calls.length, 2);
    } finally {
      console.warn = originalWarn;
      await closeCoreFollow(h.context.monitorId, h.deps);
    }
  });

  test("the_child_gets_only_an_opaque_socket_and_plugin_argument", async () => {
    const clock = { now: new Date("2026-11-29T00:00:00Z") };
    const h = harness("argv", clock);
    const savedSocket = process.env.SOURCEFED_TACK_SOCKET;
    const savedPlugin = process.env.SOURCEFED_CORE_FOLLOW_PLUGIN;
    process.env.SOURCEFED_TACK_SOCKET = "/run/user/1000/tackd.sock";
    process.env.SOURCEFED_CORE_FOLLOW_PLUGIN = "chauffeur-triage";

    try {
      await pollCoreFollow(h.context, h.deps);
      const args = h.calls[0]?.args ?? [];
      assert.equal(args[0], "follow");
      assert.deepEqual(args.slice(1, 5), ["--job", "argv", "--every", "60"]);
      assert.equal(
        args.filter((arg) => arg === "--event-before-socket").length,
        1,
      );
      assert.equal(
        args.filter((arg) => arg === "--event-before-plugin").length,
        1,
      );
      assert.equal(
        args[args.indexOf("--event-before-socket") + 1],
        "/run/user/1000/tackd.sock",
      );
      assert.equal(
        args[args.indexOf("--event-before-plugin") + 1],
        "chauffeur-triage",
      );
      assert.equal(
        args.some((arg) => arg.startsWith("{")),
        false,
      );
      assert.equal(h.calls[0]?.options.detached, true);
    } finally {
      if (savedSocket === undefined) delete process.env.SOURCEFED_TACK_SOCKET;
      else process.env.SOURCEFED_TACK_SOCKET = savedSocket;
      if (savedPlugin === undefined)
        delete process.env.SOURCEFED_CORE_FOLLOW_PLUGIN;
      else process.env.SOURCEFED_CORE_FOLLOW_PLUGIN = savedPlugin;
      await closeCoreFollow(h.context.monitorId, h.deps);
    }
  });

  test("a_dropped_child_stays_alive_past_the_idle_deadline_stderr_liveness_is_the_observable", async () => {
    const clock = { now: new Date("2026-11-29T00:00:00Z") };
    const h = harness("dropped", clock);

    try {
      await pollCoreFollow(h.context, h.deps);

      for (let index = 0; index < 4; index += 1) {
        clock.now = new Date(clock.now.getTime() + 40_000);
        h.child().note("sourcefed-core: plugin-drop:chauffeur-triage\n");
      }

      await pollCoreFollow(h.context, h.deps);
      assert.deepEqual(h.kills, []);
      assert.equal(h.calls.length, 1);
      assert.equal(h.child().exited, false);
    } finally {
      await closeCoreFollow(h.context.monitorId, h.deps);
    }
  });

  test("a_close_observes_the_child_exit_and_empties_the_registry", async () => {
    const clock = { now: new Date("2026-11-29T00:00:00Z") };
    const h = harness("close", clock);

    try {
      await pollCoreFollow(h.context, h.deps);
      assert.deepEqual(coreFollowRunnerIds(), [h.context.monitorId]);
      const pid = h.child().pid;

      await closeCoreFollow(h.context.monitorId, h.deps);
      assert.equal(h.child().exited, true);
      assert.deepEqual(h.kills, [{ pid: -pid, signal: "SIGTERM" }]);
      assert.deepEqual(h.child().writes, ["stop\n"]);
      assert.deepEqual(coreFollowRunnerIds(), []);
    } finally {
      await closeCoreFollow(h.context.monitorId, h.deps);
    }
  });

  test("an_ack_ledger_is_bounded_at_the_rust_pending_cap", async () => {
    const clock = { now: new Date("2026-11-29T00:00:00Z") };
    const h = harness("ledger", clock);

    try {
      await pollCoreFollow(h.context, h.deps);

      const ids: string[] = [];
      for (let i = 0; i < MAX_ACKED_IDS + 1; i += 1) {
        ids[i] = `ledger-${i}`;
      }
      acknowledgeCoreFollow(
        h.context.monitorId,
        ids.map((id) => queued(h, id)),
      );
      await flushAckWrites();

      assert.equal(coreFollowAckCount(h.context.monitorId), MAX_ACKED_IDS);
      assert.equal(
        coreFollowAckStatus(h.context.monitorId).pending,
        MAX_ACKED_IDS,
      );
      assert.equal(coreFollowAckStatus(h.context.monitorId).evicted, 1);

      h.child().note(`sourcefed-core: ack ${ids[0]}: 1 event(s) removed\n`);
      assert.deepEqual(coreFollowAckStatus(h.context.monitorId), {
        acked: 1,
        pending: MAX_ACKED_IDS,
        refused: {},
        evicted: 1,
      });

      // The oldest id fell off the bounded ledger, so its replay is delivered.
      h.child().line({ id: ids[0], kind: "timer.fired" });
      const replayed = await pollCoreFollow(h.context, h.deps);
      assert.deepEqual(
        eventsOf(replayed).map((event) => event.id),
        [ids[0]],
      );
    } finally {
      await closeCoreFollow(h.context.monitorId, h.deps);
    }
  });

  test("a_re_evicted_id_is_still_counted_after_confirmation", async () => {
    const cap = MAX_ACKED_IDS;
    const clock = { now: new Date("2026-11-29T00:00:00Z") };
    const h = harness("eviction-order", clock);
    const id = h.context.monitorId;
    const ids = Array.from({ length: 2 * cap }, (_, i) => `evict-${i}`);

    try {
      await pollCoreFollow(h.context, h.deps);
      acknowledgeCoreFollow(
        id,
        ids.map((eventID) => queued(h, eventID)),
      );
      await flushAckWrites();
      assert.equal(coreFollowAckStatus(id).evicted, cap);

      for (const eventID of ids.slice(cap))
        h.child().note(`sourcefed-core: ack ${eventID}: 1 event(s) removed\n`);
      const before = coreFollowAckStatus(id).acked;
      h.child().note(`sourcefed-core: ack ${ids[0]}: 1 event(s) removed\n`);
      acknowledgeCoreFollow(id, [queued(h, ids[0])]);
      await flushAckWrites();
      const fresh = Array.from({ length: cap }, (_, i) => `fresh-${i}`);
      acknowledgeCoreFollow(
        id,
        fresh.map((eventID) => queued(h, eventID)),
      );
      await flushAckWrites();
      h.child().note(`sourcefed-core: ack ${ids[0]}: 1 event(s) removed\n`);
      assert.equal(coreFollowAckStatus(id).acked - before, 2);
    } finally {
      await closeCoreFollow(id, h.deps);
    }
  });

  test("a_confirmed_ack_leaves_the_ledger", async () => {
    const clock = { now: new Date("2026-11-29T00:00:00Z") };
    const h = harness("confirm", clock);
    const line = { id: "confirmed-1", kind: "timer.fired" };

    try {
      await pollCoreFollow(h.context, h.deps);

      h.child().line(line);
      const delivered = await pollCoreFollow(h.context, h.deps);
      assert.deepEqual(
        eventsOf(delivered).map((event) => event.id),
        [line.id],
      );

      acknowledgeCoreFollow(h.context.monitorId, [queued(h, line.id)]);
      await flushAckWrites();
      assert.equal(coreFollowAckCount(h.context.monitorId), 1);

      h.child().note("sourcefed-core: ack confirmed-1: 1 event(s) removed\n");
      assert.equal(coreFollowAckCount(h.context.monitorId), 0);

      h.child().line(line);
      const replayed = await pollCoreFollow(h.context, h.deps);
      assert.deepEqual(
        eventsOf(replayed).map((event) => event.id),
        [line.id],
      );
    } finally {
      await closeCoreFollow(h.context.monitorId, h.deps);
    }
  });

  test("an_acked_but_unconfirmed_replay_is_suppressed_after_a_respawn", async () => {
    const clock = { now: new Date("2026-11-29T00:00:00Z") };
    const h = harness("unconfirmed", clock);
    const line = { id: "unconfirmed-1", kind: "timer.fired" };

    try {
      await pollCoreFollow(h.context, h.deps);

      h.child().line(line);
      const delivered = await pollCoreFollow(h.context, h.deps);
      assert.deepEqual(
        eventsOf(delivered).map((event) => event.id),
        [line.id],
      );

      acknowledgeCoreFollow(h.context.monitorId, [queued(h, line.id)]);
      await flushAckWrites();
      assert.equal(coreFollowAckCount(h.context.monitorId), 1);

      h.child().exit(0, null);
      await pollCoreFollow(h.context, h.deps);

      h.child().line(line);
      const replayed = await pollCoreFollow(h.context, h.deps);
      assert.deepEqual(eventsOf(replayed), []);
      assert.equal(coreFollowAckCount(h.context.monitorId), 1);
    } finally {
      await closeCoreFollow(h.context.monitorId, h.deps);
    }
  });

  test("a_closed_monitor_refuses_to_spawn_again", async () => {
    const clock = { now: new Date("2026-11-29T00:00:00Z") };
    const h = harness("closed", clock);

    try {
      await pollCoreFollow(h.context, h.deps);
      const callsAfterSpawn = h.calls.length;

      await closeCoreFollow(h.context.monitorId, h.deps);

      const again = await pollCoreFollow(h.context, h.deps);
      assert.equal("deferred" in again, true);
      if ("deferred" in again) assert.equal(again.deferred, true);
      assert.equal(h.calls.length, callsAfterSpawn);
    } finally {
      await closeCoreFollow(h.context.monitorId, h.deps);
    }
  });

  test("the_job_cap_accepts_128_bytes_and_refuses_129", () => {
    const job = "y".repeat(128);
    assert.deepEqual(
      coreFollowSource.build({ job }, () => new Date()),
      {
        type: "core-follow",
        job,
        every: "60",
      },
    );
    assert.deepEqual(
      coreFollowSource.build({ job: "y".repeat(129) }, () => new Date()),
      { error: "core-follow-job-too-long" },
    );
  });

  test("a_monitor_stopped_before_its_first_tick_never_spawns", async () => {
    const clock = { now: new Date("2026-11-29T00:00:00Z") };
    const h = harness("early-stop", clock);

    try {
      await closeMonitor(h.context.monitorId);

      const result = await pollCoreFollow(h.context, h.deps);
      assert.equal("deferred" in result, true);
      assert.equal(h.calls.length, 0);
    } finally {
      await closeCoreFollow(h.context.monitorId, h.deps);
    }
  });

  test("an_old_confirmation_does_not_release_a_re_acknowledged_id", async () => {
    const clock = { now: new Date("2026-11-29T00:00:00Z") };
    const h = harness("reconfirm", clock);
    const line = { id: "reconfirm-1", kind: "timer.fired" };

    try {
      await pollCoreFollow(h.context, h.deps);

      h.child().line(line);
      const delivered = await pollCoreFollow(h.context, h.deps);
      assert.deepEqual(
        eventsOf(delivered).map((event) => event.id),
        [line.id],
      );

      acknowledgeCoreFollow(h.context.monitorId, [queued(h, line.id)]);
      await flushAckWrites();
      assert.equal(coreFollowAckCount(h.context.monitorId), 1);

      h.child().note("sourcefed-core: ack reconfirm-1: 1 event(s) removed\n");
      assert.equal(coreFollowAckCount(h.context.monitorId), 0);

      acknowledgeCoreFollow(h.context.monitorId, [queued(h, line.id)]);
      await flushAckWrites();
      assert.equal(coreFollowAckCount(h.context.monitorId), 1);

      h.child().note("sourcefed-core: some other line\n");
      assert.equal(coreFollowAckCount(h.context.monitorId), 1);

      h.child().note("sourcefed-core: ack reconfirm-1: 1 event(s) removed\n");
      assert.equal(coreFollowAckCount(h.context.monitorId), 0);
    } finally {
      await closeCoreFollow(h.context.monitorId, h.deps);
    }
  });

  test("the_closed_monitor_ledger_is_bounded", () => {
    const existing = closedMonitorCount();
    const ids: string[] = [];
    for (let i = 0; i < MAX_CLOSED_MONITORS + 1 + existing; i += 1) {
      ids[i] = `bounded-${i}`;
    }

    try {
      for (const id of ids) {
        markClosed(id);
      }

      assert.equal(closedMonitorCount(), MAX_CLOSED_MONITORS);
      assert.equal(isClosed(ids[0]), false);
      assert.equal(isClosed(ids[MAX_CLOSED_MONITORS]), true);
    } finally {
      for (const id of ids) {
        clearClosed(id);
      }
    }
  });

  test("a_missing_binary_is_a_named_error_not_a_path_lookup", async () => {
    const clock = { now: new Date("2026-11-29T00:00:00Z") };
    const h = harness("no-binary", clock);
    const savedBinary = process.env.SOURCEFED_CORE_FOLLOW_BIN;
    delete process.env.SOURCEFED_CORE_FOLLOW_BIN;

    try {
      await assert.rejects(
        pollCoreFollow(h.context, h.deps),
        (error) =>
          error instanceof CoreFollowBinaryNotConfiguredError &&
          error.name === "core-follow-binary-not-configured",
      );
      assert.equal(h.calls.length, 0);
      assert.equal(coreFollowRunnerIds().includes(h.context.monitorId), false);
    } finally {
      if (savedBinary === undefined)
        delete process.env.SOURCEFED_CORE_FOLLOW_BIN;
      else process.env.SOURCEFED_CORE_FOLLOW_BIN = savedBinary;
    }
  });

  test("a_bare_binary_name_is_rejected_by_name_without_a_spawn", async () => {
    const clock = { now: new Date("2026-11-29T00:00:00Z") };
    const h = harness("bare-binary", clock);
    const savedBinary = process.env.SOURCEFED_CORE_FOLLOW_BIN;
    process.env.SOURCEFED_CORE_FOLLOW_BIN = "sourcefed-core";

    try {
      await assert.rejects(
        pollCoreFollow(h.context, h.deps),
        (error) =>
          error instanceof CoreFollowBinaryNotAbsoluteError &&
          error.name === "core-follow-binary-not-absolute" &&
          String(error.message).includes("sourcefed-core"),
      );
      assert.equal(h.calls.length, 0);
    } finally {
      if (savedBinary === undefined)
        delete process.env.SOURCEFED_CORE_FOLLOW_BIN;
      else process.env.SOURCEFED_CORE_FOLLOW_BIN = savedBinary;
    }
  });

  test("raw_ids_with_colons_are_stripped_by_one_exact_prefix", () => {
    assert.equal(
      rawAckID("m:with:colon", "m:with:colon:timer:job:a:b"),
      "timer:job:a:b",
    );
    assert.throws(
      () => rawAckID("m", "m-x:timer:1"),
      (error) =>
        error instanceof CoreFollowAckIdError &&
        error.name === "core-follow-ack-id-error" &&
        error.reason === ACK_REFUSAL_PREFIX_MISMATCH,
    );
  });

  test("malformed_acks_are_refused_by_name", async () => {
    const clock = { now: new Date("2026-11-29T00:00:00Z") };
    const h = harness("malformed", clock);

    try {
      await pollCoreFollow(h.context, h.deps);

      acknowledgeCoreFollow(h.context.monitorId, [
        "wrong:id",
        h.context.monitorId + ":",
        h.context.monitorId + ":" + "x".repeat(MAX_ACK_ID_BYTES + 1),
      ]);
      await flushAckWrites();

      assert.deepEqual(h.child().writes, []);
      assert.deepEqual(coreFollowAckStatus(h.context.monitorId).refused, {
        "core-ack-id-prefix-mismatch": 1,
        "core-ack-id-empty": 1,
        "core-ack-id-too-long": 1,
      });

      acknowledgeCoreFollow(h.context.monitorId, [queued(h, "valid-1")]);
      await flushAckWrites();
      assert.deepEqual(h.child().writes, ["ack valid-1\n"]);
    } finally {
      await closeCoreFollow(h.context.monitorId, h.deps);
    }
  });

  test("a_real_child_event_named_overflow_can_be_acked", async () => {
    const clock = { now: new Date("2026-11-29T00:00:00Z") };
    const h = harness("overflow", clock);

    try {
      await pollCoreFollow(h.context, h.deps);

      acknowledgeCoreFollow(h.context.monitorId, [queued(h, "overflow")]);
      await flushAckWrites();
      assert.deepEqual(h.child().writes, ["ack overflow\n"]);
    } finally {
      await closeCoreFollow(h.context.monitorId, h.deps);
    }
  });

  test("ack_status_counts_and_saturates", async () => {
    const clock = { now: new Date("2026-11-29T00:00:00Z") };
    const h = harness("status", clock);
    const id = h.context.monitorId;
    const line = { id: "status-1", kind: "timer.fired" };

    try {
      await pollCoreFollow(h.context, h.deps);
      h.child().line(line);
      await pollCoreFollow(h.context, h.deps);

      acknowledgeCoreFollow(id, [queued(h, line.id)]);
      await flushAckWrites();
      assert.deepEqual(coreFollowAckStatus(id), {
        acked: 0,
        pending: 1,
        refused: {},
        evicted: 0,
      });

      h.child().note("sourcefed-core: ack status-1: 1 event(s) removed\n");
      assert.deepEqual(coreFollowAckStatus(id), {
        acked: 1,
        pending: 0,
        refused: {},
        evicted: 0,
      });

      acknowledgeCoreFollow(id, [queued(h, line.id)]);
      await flushAckWrites();
      assert.deepEqual(coreFollowAckStatus(id), {
        acked: 1,
        pending: 1,
        refused: {},
        evicted: 0,
      });

      h.child().note("sourcefed-core: ack status-1: 0 event(s) removed\n");
      assert.deepEqual(coreFollowAckStatus(id), {
        acked: 1,
        pending: 0,
        refused: {},
        evicted: 0,
      });

      assert.equal(saturatingAckCount(0), 1);
      assert.equal(
        saturatingAckCount(MAX_ACK_STATUS_COUNT - 1),
        MAX_ACK_STATUS_COUNT,
      );
      assert.equal(
        saturatingAckCount(MAX_ACK_STATUS_COUNT),
        MAX_ACK_STATUS_COUNT,
      );
    } finally {
      await closeCoreFollow(h.context.monitorId, h.deps);
    }
  });
});
