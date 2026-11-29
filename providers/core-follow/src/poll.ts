import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  isClosed,
  markClosed,
  registerAckHandler,
  registerCloseHandler,
  toMonitorEvent,
  type EventSubject,
  type MonitorEvent,
  type SourceEvent,
  type SourcePollResult,
} from "@sourcefed/core";
import type { SourceContext } from "@sourcefed/sdk";
import type { CoreFollowSource } from "./schema.ts";

export const MAX_CORE_LINE_BYTES = 64 * 1024;
export const MAX_ACK_ID_BYTES = 256;
export const CORE_FOLLOW_MARGIN_MS = 30_000;
export const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000];
export const MAX_BACKOFF_COUNT = 5;
export const RESTART_LIMIT_DETAIL = "core-follow-restart-limit";
// Mirrors Rust's MAX_PENDING_EVENTS (rust/crates/core/src/store.rs): the child
// holds at most this many pending events, so the ack ledger needs no more ids.
export const MAX_ACKED_IDS = 1000;
export const MAX_ACK_STATUS_COUNT = 1_000_000;
export const ACK_REFUSAL_PREFIX_MISMATCH = "core-ack-id-prefix-mismatch";
export const ACK_REFUSAL_ID_TOO_LONG = "core-ack-id-too-long";
export const ACK_REFUSAL_ID_MISSING = "core-ack-id-missing";
export const ACK_REFUSAL_ID_EMPTY = "core-ack-id-empty";

export type CoreFollowAckRefusal =
  | typeof ACK_REFUSAL_PREFIX_MISMATCH
  | typeof ACK_REFUSAL_ID_TOO_LONG
  | typeof ACK_REFUSAL_ID_EMPTY
  | typeof ACK_REFUSAL_ID_MISSING;

const MAX_BUFFER_BYTES = 1024 * 1024;
const STDERR_TAIL_BYTES = 4096;
const FOLLOW_COMPLETE = "sourcefed-core: follow-complete";
const REAP_GRACE_MS = 2000;
const ACK_CONFIRMED = /^sourcefed-core: ack (.+?): (\d+) event\(s\) removed$/;

export class CoreFollowBinaryNotConfiguredError extends Error {
  constructor() {
    super("SOURCEFED_CORE_FOLLOW_BIN is not configured");
    this.name = "core-follow-binary-not-configured";
  }
}

export class CoreFollowBinaryNotAbsoluteError extends Error {
  constructor(value: string) {
    super(
      "SOURCEFED_CORE_FOLLOW_BIN must be an absolute path, got " +
        JSON.stringify(value),
    );
    this.name = "core-follow-binary-not-absolute";
  }
}

export class CoreFollowAckIdError extends Error {
  constructor(readonly reason: CoreFollowAckRefusal) {
    super(reason);
    this.name = "core-follow-ack-id-error";
  }
}

export function coreFollowBinary(): string {
  const binary = process.env.SOURCEFED_CORE_FOLLOW_BIN;
  if (!binary) throw new CoreFollowBinaryNotConfiguredError();
  if (!path.isAbsolute(binary))
    throw new CoreFollowBinaryNotAbsoluteError(binary);
  return binary;
}

/** The parts of the child boundary a test can replace. */
export type CoreFollowDeps = {
  spawn?: typeof spawn;
  sleep?: (ms: number) => Promise<void>;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
};

type ResolvedDeps = Required<CoreFollowDeps>;

type FollowChild = {
  pid?: number;
  stdin: {
    write(chunk: string): unknown;
    on?(event: "error", listener: (error: unknown) => void): unknown;
  } | null;
  stdout: {
    on(event: "data", listener: (chunk: string | Buffer) => void): unknown;
  };
  stderr: {
    on(event: "data", listener: (chunk: string | Buffer) => void): unknown;
  };
  on(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  on(event: "error", listener: (error: unknown) => void): unknown;
};

/** The one child a monitor owns, and everything that changes around it. */
type Runner = {
  child: FollowChild;
  buffer: string;
  stderr: string;
  stderrPending: string;
  linesSeen: number;
  healthy: boolean;
  restartLimited: boolean;
  refusals: Set<string>;
  backoffCount: number;
  lastLineAt: number;
  stopped: boolean;
  unregister: () => void;
  unregisterClose: () => void;
  timer?: Promise<void>;
  killed: boolean;
  exited: boolean;
  acked: Set<string>;
  ackOrder: string[];
  evictedIDs: Set<string>;
  evictedOrder: string[];
  ackConfirmed: number;
  ackRefused: Map<string, number>;
  ackEvicted: number;
  waiters: Set<(exited: boolean) => void>;
  writes: Promise<void>;
  context: SourceContext<CoreFollowSource>;
  ack: (ids: string[]) => Promise<void>;
};

const RUNNERS = Symbol.for("sourcefed.core-follow.runners");
// detail(source) cannot see monitorId, so the LABEL is shared by monitors with
// identical job+every; state and respawn stay per monitorId.
const sourceIndex = new Map<string, Set<string>>();

function registry(): Map<string, Runner> {
  const store = globalThis as unknown as Record<symbol, unknown>;
  let runners = store[RUNNERS];
  if (!runners) {
    runners = new Map<string, Runner>();
    store[RUNNERS] = runners;
  }
  return runners as Map<string, Runner>;
}

export function coreFollowSourceKey(source: CoreFollowSource): string {
  return `core-follow:${source.job}:${source.every}`;
}

/** Whether this monitor has hit five abnormal restarts in a row. */
export function restartLimitFor(monitorId: string): boolean {
  return registry().get(monitorId)?.restartLimited ?? false;
}

/** Whether any monitor sharing this label key is at the restart limit. */
export function restartLimitLabelFor(key: string): boolean {
  const ids = sourceIndex.get(key);
  if (!ids) return false;
  for (const id of ids) {
    if (registry().get(id)?.restartLimited) return true;
  }
  return false;
}

/** The monitor ids currently running under this source key. */
export function coreFollowRunnerIds(): string[] {
  return [...registry().keys()];
}

/** The sorted union of refusal reasons across monitors sharing this key. */
export function coreFollowRefusalsFor(key: string): string[] {
  const refusals = new Set<string>();
  const ids = sourceIndex.get(key);
  if (!ids) return [];
  for (const id of ids) {
    for (const reason of registry().get(id)?.refusals ?? [])
      refusals.add(reason);
  }
  return [...refusals].sort();
}

/** Two firing periods plus a margin of scheduling jitter. */
export function coreFollowIdleMs(everySeconds: number): number {
  return 2 * everySeconds * 1000 + CORE_FOLLOW_MARGIN_MS;
}

function resolveDeps(deps: CoreFollowDeps): ResolvedDeps {
  return {
    spawn: deps.spawn ?? spawn,
    sleep:
      deps.sleep ??
      ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    kill: deps.kill ?? ((pid, signal) => process.kill(pid, signal)),
  };
}

/** Splits complete, newline-terminated lines and keeps the trailing partial line. */
export function readCoreLines(buffer: string): {
  lines: string[];
  rest: string;
} {
  const lines: string[] = [];
  let rest = buffer;
  while (true) {
    const newline = rest.indexOf("\n");
    if (newline < 0) break;
    lines.push(rest.slice(0, newline));
    rest = rest.slice(newline + 1);
  }
  return { lines, rest };
}

/** One JSON line from the child, or undefined when it cannot be delivered. */
export function parseCoreLine(
  line: string,
  source: CoreFollowSource,
  now: () => Date,
  onRefusal?: (reason: CoreFollowAckRefusal) => void,
): MonitorEvent | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const raw = parsed as Record<string, unknown>;

  const id = typeof raw.id === "string" ? raw.id : undefined;
  if (id === undefined || id === "") {
    onRefusal?.(ACK_REFUSAL_ID_MISSING);
    return undefined;
  }
  if (Buffer.byteLength(id, "utf8") > MAX_ACK_ID_BYTES) {
    onRefusal?.(ACK_REFUSAL_ID_TOO_LONG);
    console.warn("core-ack-id-too-long");
    return undefined;
  }

  const kind = typeof raw.kind === "string" ? raw.kind : "core-follow";
  const at = typeof raw.at === "string" ? raw.at : now().toISOString();
  const summary = typeof raw.summary === "string" ? raw.summary : kind;
  const actionable =
    typeof raw.actionable === "boolean" ? raw.actionable : true;

  const event: SourceEvent = { kind, at, summary, actionable };
  if (id !== undefined) event.id = id;
  if (raw.subject !== undefined) event.subject = raw.subject as EventSubject;

  const annotations = raw.annotations;
  if (
    annotations !== null &&
    typeof annotations === "object" &&
    Object.keys(annotations).length <= 32 &&
    Object.values(annotations).every((value) => typeof value === "string")
  ) {
    event.body = JSON.stringify(annotations);
  }

  return toMonitorEvent(event, source);
}

function writeAck(runner: Runner, id: string): void {
  runner.writes = runner.writes
    .then(() => {
      if (!runner.acked.has(id)) {
        runner.acked.add(id);
        runner.ackOrder.push(id);
        while (runner.ackOrder.length > MAX_ACKED_IDS) {
          const oldest = runner.ackOrder.shift();
          if (oldest !== undefined) {
            runner.acked.delete(oldest);
            runner.evictedIDs.add(oldest);
            runner.evictedOrder.push(oldest);
            while (runner.evictedOrder.length > MAX_ACKED_IDS) {
              const evicted = runner.evictedOrder.shift();
              if (evicted !== undefined) runner.evictedIDs.delete(evicted);
            }
            runner.ackEvicted = saturatingAckCount(runner.ackEvicted);
          }
        }
      }
      if (!runner.stopped) runner.child.stdin?.write(`ack ${id}\n`);
    })
    .catch(() => {
      // A closed stdin only causes a duplicate delivery, never a lost event.
    });
}

/** The write side core calls after acknowledgeEvents delivers ids. */
export function acknowledgeCoreFollow(monitorId: string, ids: string[]): void {
  void registry().get(monitorId)?.ack(ids);
}

/** Ids acknowledged by this monitor but not yet confirmed by the child. */
export function coreFollowAckCount(monitorId: string): number {
  return registry().get(monitorId)?.acked.size ?? 0;
}

export type CoreFollowAckStatus = {
  acked: number;
  pending: number;
  refused: Record<string, number>;
  evicted: number;
};

/** Strip exactly one monitor-id prefix; the remainder is the child's raw id. */
export function rawAckID(monitorID: string, queuedID: string): string {
  const prefix = monitorID + ":";
  if (!queuedID.startsWith(prefix))
    throw new CoreFollowAckIdError(ACK_REFUSAL_PREFIX_MISMATCH);

  const raw = queuedID.slice(prefix.length);
  if (raw === "") throw new CoreFollowAckIdError(ACK_REFUSAL_ID_EMPTY);
  if (Buffer.byteLength(raw, "utf8") > MAX_ACK_ID_BYTES)
    throw new CoreFollowAckIdError(ACK_REFUSAL_ID_TOO_LONG);

  return raw;
}

export function saturatingAckCount(value: number): number {
  return value >= MAX_ACK_STATUS_COUNT ? MAX_ACK_STATUS_COUNT : value + 1;
}

function refuseAck(runner: Runner, reason: CoreFollowAckRefusal): void {
  runner.refusals.add(reason);
  runner.ackRefused.set(
    reason,
    saturatingAckCount(runner.ackRefused.get(reason) ?? 0),
  );
}

/** Cumulative confirmation and refusal counts for a live monitor. */
export function coreFollowAckStatus(monitorID: string): CoreFollowAckStatus {
  const runner = registry().get(monitorID);
  if (!runner) return { acked: 0, pending: 0, refused: {}, evicted: 0 };

  return {
    acked: runner.ackConfirmed,
    pending: runner.acked.size,
    refused: Object.fromEntries(runner.ackRefused),
    evicted: runner.ackEvicted,
  };
}

function boundBuffer(buffer: string): string {
  let kept = buffer;
  while (Buffer.byteLength(kept, "utf8") > MAX_BUFFER_BYTES) {
    const newline = kept.indexOf("\n");
    kept = newline < 0 ? "" : kept.slice(newline + 1);
  }
  return kept;
}

function appendStdout(runner: Runner, chunk: string | Buffer): void {
  runner.buffer += chunk.toString("utf8");

  let search = 0;
  let kept = "";
  while (true) {
    const newline = runner.buffer.indexOf("\n", search);
    if (newline < 0) {
      kept += runner.buffer.slice(search);
      break;
    }
    const line = runner.buffer.slice(search, newline);
    if (Buffer.byteLength(line, "utf8") > MAX_CORE_LINE_BYTES) {
      runner.refusals.add("core-line-too-long");
      console.warn("core-line-too-long");
    } else {
      kept += line + "\n";
    }
    search = newline + 1;
  }
  runner.buffer = boundBuffer(kept);
}

function appendStderr(runner: Runner, chunk: string | Buffer): void {
  const incoming = chunk.toString("utf8");
  const text = runner.stderr + incoming;
  runner.stderr =
    text.length > STDERR_TAIL_BYTES ? text.slice(-STDERR_TAIL_BYTES) : text;
  runner.lastLineAt = runner.context.now().getTime();

  const pending = runner.stderrPending + incoming;
  const newline = pending.lastIndexOf("\n");
  let complete = "";
  if (newline >= 0) {
    complete = pending.slice(0, newline + 1);
    runner.stderrPending = pending.slice(newline + 1);
  } else {
    runner.stderrPending = pending;
  }
  if (runner.stderrPending.length > STDERR_TAIL_BYTES) {
    runner.stderrPending = runner.stderrPending.slice(-STDERR_TAIL_BYTES);
  }

  for (const raw of complete.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const match = ACK_CONFIRMED.exec(line);
    if (!match) continue;
    const id = match[1];
    const removed = Number(match[2]);
    // A confirmation releases a pending or recently evicted id. Both deletes
    // run so a second confirmation cannot count the same id twice.
    const wasAcked = runner.acked.delete(id);
    const wasEvicted = runner.evictedIDs.delete(id);
    if (wasEvicted) {
      const evictedAt = runner.evictedOrder.indexOf(id);
      if (evictedAt >= 0) runner.evictedOrder.splice(evictedAt, 1);
    }
    if (!wasAcked && !wasEvicted) continue;
    if (removed > 0)
      runner.ackConfirmed = saturatingAckCount(runner.ackConfirmed);
    const at = runner.ackOrder.indexOf(id);
    if (at >= 0) runner.ackOrder.splice(at, 1);
  }
}

function settle(
  runner: Runner,
  ms: number,
  sleep: (ms: number) => Promise<void>,
): Promise<boolean> {
  if (runner.exited) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let done = false;
    const finish = (exited: boolean) => {
      if (done) return;
      done = true;
      runner.waiters.delete(finish);
      resolve(exited);
    };
    runner.waiters.add(finish);
    void sleep(ms).then(() => finish(runner.exited));
  });
}

function signalGroup(
  deps: ResolvedDeps,
  pid: number,
  name: NodeJS.Signals,
): void {
  try {
    deps.kill(-pid, name);
  } catch {
    // The group is already gone; the exit wait below settles it.
  }
}

async function reap(runner: Runner, deps: ResolvedDeps): Promise<void> {
  if (runner.exited) return;
  runner.killed = true;
  const pid = runner.child.pid;
  if (pid === undefined) return;

  signalGroup(deps, pid, "SIGTERM");
  if (!(await settle(runner, REAP_GRACE_MS, deps.sleep))) {
    signalGroup(deps, pid, "SIGKILL");
    await settle(runner, REAP_GRACE_MS, deps.sleep);
  }
}

function onExit(runner: Runner, deps: ResolvedDeps, code: number | null): void {
  if (runner.exited) return;
  runner.exited = true;
  for (const waiter of [...runner.waiters]) waiter(runner.exited);
  runner.waiters.clear();
  if (runner.stopped) return;

  const pending = restart(runner, deps, code === 0 && !runner.killed).catch(
    () => {},
  );
  runner.timer = pending;
  void pending.then(() => {
    if (runner.timer === pending) runner.timer = undefined;
  });
}

async function restart(
  runner: Runner,
  deps: ResolvedDeps,
  clean: boolean,
): Promise<void> {
  if (clean && runner.stderr.includes(FOLLOW_COMPLETE)) {
    runner.backoffCount = 0;
    runner.restartLimited = false;
  } else {
    runner.backoffCount = Math.min(
      runner.backoffCount + 1,
      MAX_BACKOFF_COUNT + 1,
    );
    if (runner.backoffCount >= MAX_BACKOFF_COUNT) {
      runner.restartLimited = true;
    }
    const index = Math.min(runner.backoffCount - 1, BACKOFF_MS.length - 1);
    await deps.sleep(BACKOFF_MS[index]);
  }
  if (!runner.stopped) spawnChild(runner, deps);
}

function spawnChild(runner: Runner, deps: ResolvedDeps): void {
  const { source, monitorId, now } = runner.context;
  const args = [
    "follow",
    "--job",
    source.job,
    "--every",
    source.every,
    "--state-dir",
    path.join(
      process.env.SOURCEFED_STATE_DIR ?? os.tmpdir(),
      "core-follow",
      monitorId.replace(/[^a-zA-Z0-9_-]/g, "_"),
    ),
    "--max-polls",
    "65535",
  ];

  const socket = process.env.SOURCEFED_TACK_SOCKET;
  const plugin = process.env.SOURCEFED_CORE_FOLLOW_PLUGIN;
  if (socket && plugin) {
    args.push("--event-before-socket", socket);
    args.push("--event-before-plugin", plugin);
  }

  const child = deps.spawn(coreFollowBinary(), args, {
    detached: true,
    stdio: "pipe",
    env: process.env,
  }) as unknown as FollowChild;
  runner.child = child;
  // An EPIPE after the child dies must not become an unhandled error event.
  if (child.stdin && typeof child.stdin.on === "function")
    child.stdin.on("error", () => {});
  // A missing or non-executable binary emits "error" instead of "exit". Treat
  // it as an abnormal exit so the backoff applies instead of crashing the daemon.
  child.on("error", () => {
    console.warn("core-follow-spawn-error");
    onExit(runner, deps, null);
  });
  runner.exited = false;
  runner.killed = false;
  runner.buffer = "";
  runner.stderr = "";
  runner.lastLineAt = now().getTime();

  child.stdout.on("data", (chunk) => appendStdout(runner, chunk));
  child.stderr.on("data", (chunk) => appendStderr(runner, chunk));
  child.on("exit", (code) => onExit(runner, deps, code));
}

function createRunner(
  context: SourceContext<CoreFollowSource>,
  deps: ResolvedDeps,
): Runner | undefined {
  if (isClosed(context.monitorId)) return undefined;
  // spawnChild installs child before this runner is stored or returned.
  const runner: Runner = {
    child: undefined as unknown as FollowChild,
    buffer: "",
    stderr: "",
    stderrPending: "",
    linesSeen: 0,
    healthy: false,
    restartLimited: false,
    refusals: new Set<string>(),
    backoffCount: 0,
    lastLineAt: context.now().getTime(),
    stopped: false,
    unregister: () => {},
    unregisterClose: () => {},
    acked: new Set<string>(),
    ackOrder: [],
    evictedIDs: new Set<string>(),
    evictedOrder: [],
    ackConfirmed: 0,
    ackRefused: new Map<string, number>(),
    ackEvicted: 0,
    exited: true,
    killed: false,
    waiters: new Set<(exited: boolean) => void>(),
    writes: Promise.resolve(),
    context,
    ack: async (ids) => {
      for (const queuedID of ids) {
        try {
          writeAck(runner, rawAckID(runner.context.monitorId, queuedID));
        } catch (error) {
          if (error instanceof CoreFollowAckIdError) {
            refuseAck(runner, error.reason);
            continue;
          }
          throw error;
        }
      }
    },
  };
  const unregister = registerAckHandler(context.monitorId, runner.ack);
  runner.unregister = typeof unregister === "function" ? unregister : () => {};
  const unregisterClose = registerCloseHandler(context.monitorId, () =>
    closeCoreFollow(context.monitorId),
  );
  runner.unregisterClose =
    typeof unregisterClose === "function" ? unregisterClose : () => {};
  const key = coreFollowSourceKey(context.source);
  let ids = sourceIndex.get(key);
  if (!ids) {
    ids = new Set<string>();
    sourceIndex.set(key, ids);
  }
  ids.add(context.monitorId);
  spawnChild(runner, deps);
  return runner;
}

/** One poll: take the complete lines the child has written since the last one. */
export async function pollCoreFollow(
  context: SourceContext<CoreFollowSource>,
  deps: CoreFollowDeps = {},
): Promise<SourcePollResult> {
  if (isClosed(context.monitorId)) return { deferred: true };
  coreFollowBinary();
  const resolved = resolveDeps(deps);
  const runners = registry();
  let runner = runners.get(context.monitorId);

  if (runner) {
    if (runner.timer) await runner.timer;
    if (runners.get(context.monitorId) !== runner) return { deferred: true };
    if (isClosed(context.monitorId)) return { deferred: true };
    const idleMs = coreFollowIdleMs(Number(context.source.every));
    if (context.now().getTime() - runner.lastLineAt > idleMs) {
      await reap(runner, resolved);
      if (runner.timer) await runner.timer;
      if (runners.get(context.monitorId) !== runner) return { deferred: true };
      if (isClosed(context.monitorId)) return { deferred: true };
    }
  } else {
    const created = createRunner(context, resolved);
    if (!created) return { deferred: true };
    runner = created;
    runners.set(context.monitorId, runner);
  }

  const { lines, rest } = readCoreLines(runner.buffer);
  runner.buffer = rest;

  const events: MonitorEvent[] = [];
  for (const line of lines) {
    const event = parseCoreLine(line, context.source, context.now, (reason) =>
      refuseAck(runner, reason),
    );
    if (!event) continue;

    runner.linesSeen += 1;
    runner.healthy = true;
    runner.lastLineAt = context.now().getTime();
    runner.backoffCount = 0;
    runner.restartLimited = false;

    if (event.id && runner.acked.has(event.id)) {
      writeAck(runner, event.id);
      continue;
    }
    events.push(event);
  }

  return {
    cursor: { checkedAt: context.now().toISOString() },
    events,
    terminal: false,
  };
}

/** Stop the child, drain its exit and release the ack handler. */
export async function closeCoreFollow(
  monitorId: string,
  deps: CoreFollowDeps = {},
): Promise<void> {
  markClosed(monitorId);
  const runners = registry();
  const runner = runners.get(monitorId);
  if (!runner) return;

  runner.stopped = true;
  try {
    runner.child.stdin?.write("stop\n");
  } catch {
    // A closed stdin only causes a duplicate delivery, never a lost event.
  }
  await reap(runner, resolveDeps(deps));
  if (runner.timer) await runner.timer;
  runner.unregister();
  runner.unregisterClose();
  runners.delete(monitorId);
  const key = coreFollowSourceKey(runner.context.source);
  const ids = sourceIndex.get(key);
  if (!ids) return;
  ids.delete(monitorId);
  if (ids.size === 0) sourceIndex.delete(key);
}
