import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import {
  createQueuedMonitorEvent,
  InMemoryMonitorEventQueue,
  InMemoryMonitorStore,
  type MonitorEvent,
  type MonitorRecord,
  type MonitorTarget,
} from "@sourcefed/core";
import {
  closeCoreFollow,
  coreFollowAckCount,
  pollCoreFollow,
  type CoreFollowDeps,
  type CoreFollowSource,
} from "@sourcefed/provider-core-follow";
import { dispatchDaemonRequest } from "./dispatch.ts";
import type { MonitorView } from "./types";

let SourcefedDaemon: typeof import("./daemon.ts").SourcefedDaemon;

type Daemon = InstanceType<typeof SourcefedDaemon>;
type Deps = Required<CoreFollowDeps>;
type CoreFollowContext = Parameters<typeof pollCoreFollow>[0];

const FIXED_AT = "2026-11-29T00:00:00Z";

class PendingChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly writes: string[] = [];
  pending: string[] = [];
  readonly notes: string[] = [];
  confirmationsHeld = false;
  held: string[] = [];
  readonly stdin = {
    write: (chunk: string) => {
      this.writes.push(chunk);
      const line = chunk.trimEnd();
      if (line.startsWith("ack ")) {
        const id = line.slice(4);
        const beforeCount = this.pending.length;
        this.pending = this.pending.filter((value) => value !== id);
        const removed = beforeCount - this.pending.length;
        const note = `sourcefed-core: ack ${id}: ${removed} event(s) removed\n`;
        this.notes.push(note);
        if (this.confirmationsHeld) this.held.push(note);
        else this.note(note);
      }
      return true;
    },
  };

  note(text: string): void {
    this.stderr.emit("data", Buffer.from(text));
  }

  holdConfirmations(): void {
    this.confirmationsHeld = true;
  }

  releaseConfirmations(): void {
    this.confirmationsHeld = false;
    for (const note of this.held) this.note(note);
    this.held = [];
  }

  line(event: MonitorEvent): void {
    if (event.id !== undefined) this.pending.push(event.id);
    this.stdout.emit("data", Buffer.from(JSON.stringify(event) + "\n"));
  }
}

type Harness = {
  monitor: MonitorRecord;
  event: MonitorEvent;
  queue: InMemoryMonitorEventQueue;
  daemon: Daemon;
  child: PendingChild;
  deps: Deps;
  context: CoreFollowContext;
};

function makeHarness(label: string, queueLimit = 1000): Harness {
  const source: CoreFollowSource = {
    type: "core-follow",
    job: "demo",
    every: "60",
  };
  const target: MonitorTarget = { kind: "test", id: `session-${label}` };
  const monitor: MonitorRecord = {
    id: `m:red:${label}`,
    name: `red-${label}`,
    source,
    target,
    delivery: "poll",
    pollIntervalSec: 15,
    enabled: true,
    createdAt: FIXED_AT,
    updatedAt: FIXED_AT,
    cursors: {},
  };
  const event: MonitorEvent = {
    source,
    kind: "timer.fired",
    id: `timer:demo:with:colons:${FIXED_AT}`,
    at: FIXED_AT,
    summary: "red proof fired",
    actionable: true,
  };
  const queue = new InMemoryMonitorEventQueue(queueLimit);
  const daemon = new SourcefedDaemon({
    store: new InMemoryMonitorStore({ monitors: [monitor] }),
    eventQueue: queue,
  });
  const child = new PendingChild();
  const deps: Deps = {
    spawn: (() => child) as unknown as Deps["spawn"],
    sleep: async () => {},
    kill: () => {},
  };
  const context: CoreFollowContext = {
    source,
    cursor: undefined,
    monitorId: monitor.id,
    http: {} as never,
    mcp: {} as never,
    now: () => new Date(FIXED_AT),
  };
  return { monitor, event, queue, daemon, child, deps, context };
}

function flushAckWrites(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

describe("core-follow ack through the daemon", () => {
  let savedBinary: string | undefined;

  before(async () => {
    savedBinary = process.env.SOURCEFED_CORE_FOLLOW_BIN;
    process.env.SOURCEFED_CORE_FOLLOW_BIN = path.join(
      os.tmpdir(),
      "sourcefed-core-red-proof",
    );
    ({ SourcefedDaemon } = await import("./daemon.ts"));
  });

  after(() => {
    if (savedBinary === undefined) delete process.env.SOURCEFED_CORE_FOLLOW_BIN;
    else process.env.SOURCEFED_CORE_FOLLOW_BIN = savedBinary;
  });

  test("a_daemon_ack_removes_exactly_one_child_event_and_confirms", async () => {
    const { monitor, event, queue, daemon, child, deps, context } =
      makeHarness("raw-id");

    try {
      assert.equal(
        createQueuedMonitorEvent(monitor, event).id,
        `${monitor.id}:${event.id}`,
      );

      await pollCoreFollow(context, deps);
      child.holdConfirmations();

      const queued = await queue.enqueue({ monitor, event });
      assert.equal(queued.id, `${monitor.id}:${event.id}`);

      child.line(event);
      await daemon.acknowledgeEvents(monitor.target, [queued.id]);
      await flushAckWrites();

      assert.deepEqual(child.writes, [`ack ${event.id}\n`]);
      assert.deepEqual(child.pending, []);

      const beforeStatus = (await dispatchDaemonRequest(
        daemon,
        "monitor.status",
        { target: monitor.target, id: monitor.id },
      )) as { ok: boolean; monitor?: MonitorView };
      assert.equal(beforeStatus.ok, true);
      assert.deepEqual(beforeStatus.monitor?.sourceStatus, {
        acked: 0,
        pending: 1,
        refused: {},
        evicted: 0,
      });

      child.releaseConfirmations();
      const afterStatus = (await dispatchDaemonRequest(
        daemon,
        "monitor.status",
        { target: monitor.target, id: monitor.id },
      )) as { ok: boolean; monitor?: MonitorView };
      assert.equal(afterStatus.ok, true);
      assert.deepEqual(afterStatus.monitor?.sourceStatus, {
        acked: 1,
        pending: 0,
        refused: {},
        evicted: 0,
      });

      assert.deepEqual(child.notes, [
        `sourcefed-core: ack ${event.id}: 1 event(s) removed\n`,
      ]);
      assert.equal(coreFollowAckCount(monitor.id), 0);
    } finally {
      await closeCoreFollow(monitor.id, deps);
    }
  });

  test("a_child_event_with_kind_overflow_is_still_acked", async () => {
    const { monitor, queue, daemon, child, deps, context } =
      makeHarness("overflow-kind");
    const event: MonitorEvent = {
      source: monitor.source,
      kind: "overflow",
      id: "real-overflow-kind-1",
      at: FIXED_AT,
      summary: "real child event whose kind is overflow",
      actionable: true,
    };

    try {
      await pollCoreFollow(context, deps);

      const queued = await queue.enqueue({ monitor, event });
      assert.equal(queued.id, `${monitor.id}:${event.id}`);

      child.line(event);
      await daemon.acknowledgeEvents(monitor.target, [queued.id]);
      await flushAckWrites();

      assert.deepEqual(child.writes, [`ack real-overflow-kind-1\n`]);

      const status = (await dispatchDaemonRequest(daemon, "monitor.status", {
        target: monitor.target,
        id: monitor.id,
      })) as { ok: boolean; monitor?: MonitorView };
      assert.equal(status.ok, true);
      assert.deepEqual(status.monitor?.sourceStatus, {
        acked: 1,
        pending: 0,
        refused: {},
        evicted: 0,
      });
    } finally {
      await closeCoreFollow(monitor.id, deps);
    }
  });

  test("a_synthetic_overflow_ack_is_never_forwarded_to_the_child", async () => {
    const { monitor, queue, daemon, child, deps, context } = makeHarness(
      "overflow",
      2,
    );

    try {
      await pollCoreFollow(context, deps);

      for (const id of ["one", "two", "three"]) {
        const event: MonitorEvent = {
          source: monitor.source,
          kind: "timer.fired",
          id,
          at: FIXED_AT,
          summary: `tick ${id}`,
          actionable: true,
        };
        await queue.enqueue({ monitor, event });
      }

      const queued = (await queue.read(monitor.target)).find(
        (entry) => entry.event.kind === "overflow",
      );
      assert(queued);
      assert.equal(queued.id, `${monitor.id}:overflow`);
      assert.equal(queued.synthetic, true);

      await daemon.acknowledgeEvents(monitor.target, [queued.id]);
      await flushAckWrites();

      assert.deepEqual(child.writes, []);
      assert.equal(
        (await queue.read(monitor.target)).some(
          (entry) => entry.id === queued.id,
        ),
        false,
      );

      const status = (await dispatchDaemonRequest(daemon, "monitor.status", {
        target: monitor.target,
        id: monitor.id,
      })) as { ok: boolean; monitor?: MonitorView };
      assert.equal(status.ok, true);
      assert.deepEqual(status.monitor?.sourceStatus, {
        acked: 0,
        pending: 0,
        refused: {},
        evicted: 0,
      });

      const surviving = (await queue.read(monitor.target)).filter(
        (entry) => entry.event.kind !== "overflow",
      );
      const real = surviving[0];
      assert(real);
      assert.notEqual(real.event.id, undefined);
      assert.equal(real.synthetic, undefined);

      await daemon.acknowledgeEvents(monitor.target, [real.id]);
      await flushAckWrites();

      assert.deepEqual(child.writes, [`ack ${real.event.id}\n`]);
    } finally {
      await closeCoreFollow(monitor.id, deps);
    }
  });

  test("a_real_child_event_with_kind_and_id_overflow_is_still_acked", async () => {
    const { monitor, queue, daemon, child, deps, context } =
      makeHarness("overflow-raw-id");
    const event: MonitorEvent = {
      source: monitor.source,
      kind: "overflow",
      id: "overflow",
      at: FIXED_AT,
      summary: "real child event whose kind and raw id are both overflow",
      actionable: true,
    };

    try {
      await pollCoreFollow(context, deps);

      const queued = await queue.enqueue({ monitor, event });
      assert.equal(queued.id, `${monitor.id}:overflow`);
      assert.equal(queued.synthetic, undefined);

      child.line(event);
      await daemon.acknowledgeEvents(monitor.target, [queued.id]);
      await flushAckWrites();

      assert.deepEqual(child.writes, [`ack overflow\n`]);

      const status = (await dispatchDaemonRequest(daemon, "monitor.status", {
        target: monitor.target,
        id: monitor.id,
      })) as { ok: boolean; monitor?: MonitorView };
      assert.equal(status.ok, true);
      assert.deepEqual(status.monitor?.sourceStatus, {
        acked: 1,
        pending: 0,
        refused: {},
        evicted: 0,
      });
    } finally {
      await closeCoreFollow(monitor.id, deps);
    }
  });

  test("a_real_overflow_event_survives_a_queue_overflow_and_is_acked", async () => {
    const { monitor, queue, daemon, child, deps, context } = makeHarness(
      "overflow-collision",
      2,
    );
    const real: MonitorEvent = {
      source: monitor.source,
      kind: "overflow",
      id: "overflow",
      at: FIXED_AT,
      summary: "a real child event whose kind and raw id are both overflow",
      actionable: true,
    };
    const ticks: MonitorEvent[] = ["one", "two", "three"].map((id) => ({
      source: monitor.source,
      kind: "timer.fired",
      id,
      at: FIXED_AT,
      summary: `tick ${id}`,
      actionable: true,
    }));

    try {
      await pollCoreFollow(context, deps);

      const queuedReal = await queue.enqueue({ monitor, event: real });
      assert.equal(queuedReal.id, `${monitor.id}:overflow`);

      for (const tick of ticks) {
        await queue.enqueue({ monitor, event: tick });
      }

      const entries = await queue.read(monitor.target);
      const survivedReal = entries.find((entry) => entry.id === queuedReal.id);
      assert(survivedReal);
      assert.equal(survivedReal.event.kind, "overflow");
      assert.equal(survivedReal.event.id, "overflow");
      assert.equal(survivedReal.event.summary, real.summary);
      assert.equal(survivedReal.synthetic, undefined);

      const synthetic = entries.find((entry) => entry.synthetic === true);
      assert(synthetic);
      assert.notEqual(synthetic.id, queuedReal.id);

      for (const id of ["four", "five"]) {
        const tick: MonitorEvent = {
          source: monitor.source,
          kind: "timer.fired",
          id,
          at: FIXED_AT,
          summary: `tick ${id}`,
          actionable: true,
        };
        await queue.enqueue({ monitor, event: tick });
      }

      const repeatedEntries = await queue.read(monitor.target);
      const repeated = repeatedEntries.find(
        (entry) => entry.synthetic === true,
      );
      assert(repeated);
      assert.equal(repeated.id, synthetic.id);
      assert.equal(repeated.event.subject?.dropped, 3);

      child.line(real);
      await daemon.acknowledgeEvents(monitor.target, [queuedReal.id]);
      await flushAckWrites();

      assert.deepEqual(child.writes, ["ack overflow\n"]);
    } finally {
      await closeCoreFollow(monitor.id, deps);
    }
  });

  test("a_replay_after_confirmation_moves_through_pending_again", async () => {
    const { monitor, event, queue, daemon, child, deps, context } =
      makeHarness("replay");
    const statusOf = async () => {
      const result = (await dispatchDaemonRequest(daemon, "monitor.status", {
        target: monitor.target,
        id: monitor.id,
      })) as { ok: boolean; monitor?: MonitorView };
      assert.equal(result.ok, true);
      return result.monitor?.sourceStatus;
    };

    try {
      await pollCoreFollow(context, deps);
      child.holdConfirmations();

      const first = await queue.enqueue({ monitor, event });
      child.line(event);
      await daemon.acknowledgeEvents(monitor.target, [first.id]);
      await flushAckWrites();

      child.releaseConfirmations();
      assert.deepEqual(await statusOf(), {
        acked: 1,
        pending: 0,
        refused: {},
        evicted: 0,
      });

      child.line(event);
      await pollCoreFollow(context, deps);
      assert.deepEqual(await statusOf(), {
        acked: 1,
        pending: 0,
        refused: {},
        evicted: 0,
      });

      child.holdConfirmations();
      const replayed = await queue.enqueue({ monitor, event });
      await daemon.acknowledgeEvents(monitor.target, [replayed.id]);
      await flushAckWrites();
      assert.deepEqual(await statusOf(), {
        acked: 1,
        pending: 1,
        refused: {},
        evicted: 0,
      });

      child.releaseConfirmations();
      assert.deepEqual(await statusOf(), {
        acked: 2,
        pending: 0,
        refused: {},
        evicted: 0,
      });
      assert.deepEqual(child.pending, []);
    } finally {
      await closeCoreFollow(monitor.id, deps);
    }
  });
});
