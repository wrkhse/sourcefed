import { mkdir, unlink } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { connectDaemonClient } from "@sourcefed/daemon";
import {
  assert,
  assertEqual,
  cleanEnvironment,
  removeDir,
  sleep,
  startHostDaemon,
  tempDir,
} from "./harness.mjs";

const EVENT_LIMIT_MS = 25_000;
const ACK_WAIT_MS = 10_000;
// Lets a refused create settle before checking for a child connection.
const ACK_SETTLE_MS = 1_000;

class MissingCoreBinaryError extends Error {
  constructor() {
    super("SOURCEFED_TEST_CORE_BIN must name the built sourcefed-core binary");
    this.name = "MissingCoreBinaryError";
  }
}

const binary = process.env.SOURCEFED_TEST_CORE_BIN;
if (!binary) throw new MissingCoreBinaryError();

const home = cleanEnvironment().HOME;
const tackDir = path.join(home, "tack");
const tackSocket = path.join(tackDir, "t.sock");
const dir = await tempDir("sourcefed-it-core-follow-");
const target = { kind: "program", id: "cf" };
const stops = [];

// The fake tack daemon swaps this verdict when the drop phase begins.
let verdict = { kind: "annotate", fields: { fixture: "keep" } };
// One record per accepted connection, with the request line it carried.
const tackCalls = [];
const connections = new Set();

const server = createServer((connection) => {
  const call = { request: null };
  let replied = false;
  let buffered = "";

  tackCalls.push(call);
  connections.add(connection);
  connection.on("close", () => connections.delete(connection));
  connection.on("error", () => {});

  connection.on("data", (chunk) => {
    if (replied) return;
    buffered += chunk.toString("utf8");
    const end = buffered.indexOf("\n");
    if (end < 0) return;

    let request;
    try {
      request = JSON.parse(buffered.slice(0, end));
    } catch {
      connection.destroy();
      return;
    }
    replied = true;
    call.request = request;

    const reply = {
      kind: "hook",
      id: request.id,
      version: 1,
      outcome: verdict,
    };
    connection.end(JSON.stringify(reply) + "\n");
  });
});

await mkdir(tackDir, { recursive: true, mode: 0o700 });
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(tackSocket, resolve);
});
stops.push(async () => {
  for (const connection of connections) connection.destroy();
  await new Promise((resolve) => server.close(resolve));
  await unlink(tackSocket).catch(() => {});
});

try {
  // Run A: a kept firing reaches the subscriber, and nothing is acknowledged.
  const a = await start("core-follow-a");
  const created = await a.client.request("monitor.create", {
    target,
    name: "core follow demo",
    sourceType: "core-follow",
    job: "demo",
    every: "1",
  });
  assert(created.ok, "create core-follow monitor: " + created.error);

  const kept = [];
  let keep;
  const keptEvent = new Promise((resolve) => {
    keep = resolve;
  });
  const subA = await a.client.subscribe(
    target,
    async (events) => {
      kept.push(...events);
      if (kept.length > 0) keep();
    },
    { acknowledge: false },
  );
  stops.push(() => subA.close());

  assert(
    await within(keptEvent, EVENT_LIMIT_MS),
    "no kept event within " + EVENT_LIMIT_MS + " ms",
  );
  const first = kept[0].event;
  assertEqual(first.kind, "timer.fired", "the kept line is a timer firing");
  assert(first.id.startsWith("timer:demo:"), "unexpected event id " + first.id);
  assert(
    carriesFixture(first),
    "the annotating verdict's fixture reaches the subscriber",
  );
  const id = first.id;

  await subA.close();
  await a.client.close();
  await a.daemon.stop();

  // Run B: the unacked id replays and the default subscription acknowledges it.
  const b = await start("core-follow-b");
  const replayed = [];
  let replay;
  const replayEvent = new Promise((resolve) => {
    replay = resolve;
  });
  const subB = await b.client.subscribe(target, async (events) => {
    replayed.push(...events);
    if (replayed.some((entry) => entry.event.id === id)) replay();
  });
  stops.push(() => subB.close());

  assert(
    await within(replayEvent, EVENT_LIMIT_MS),
    "unacked " + id + " was not replayed",
  );
  assertEqual(
    replayed.find((entry) => entry.event.id === id).event.kind,
    "timer.fired",
    "the replay is the same firing",
  );
  assert(
    await waitUntil(async () => {
      const listed = await b.client.request("monitor.events", { target });
      return !listed.events.some((entry) => entry.event.id === id);
    }, ACK_WAIT_MS),
    "ack did not drain " + id + " from the queue",
  );
  assert(
    await waitUntil(async () => {
      const listed = await b.client.request("monitor.events", { target });
      return listed.events.some(
        (entry) =>
          entry.event.id !== id && entry.event.id.startsWith("timer:demo:"),
      );
    }, EVENT_LIMIT_MS),
    "no fresh timer:demo event after " + id + " was acked",
  );

  const proofTarget = { kind: "program", id: "cf-ack-proof" };
  const createdProof = await b.client.request("monitor.create", {
    target: proofTarget,
    name: "core follow ack proof",
    sourceType: "core-follow",
    job: "proof-demo",
    every: "1",
  });
  assert(createdProof.ok, "create ack proof monitor: " + createdProof.error);

  const proofEvents = [];
  let firstProof;
  const firstProofEvent = new Promise((resolve) => {
    firstProof = resolve;
  });
  const subProof = await b.client.subscribe(
    proofTarget,
    async (events) => {
      proofEvents.push(...events);
      if (proofEvents.length > 0) firstProof();
    },
    { acknowledge: false },
  );
  stops.push(() => subProof.close());

  assert(
    await within(firstProofEvent, EVENT_LIMIT_MS),
    "no proof event within " + EVENT_LIMIT_MS + " ms",
  );
  const acked = await b.client.request("monitor.ack", {
    target: proofTarget,
    eventIDs: [proofEvents[0].id],
  });
  assert(acked.ok, "ack the queued proof id");
  assert(
    await waitUntil(async () => {
      const result = await b.client.request("monitor.status", {
        target: proofTarget,
        id: createdProof.monitor.id,
      });
      return (
        JSON.stringify(result.monitor.sourceStatus) ===
        JSON.stringify({ acked: 1, pending: 0, refused: {}, evicted: 0 })
      );
    }, EVENT_LIMIT_MS),
    "ack was not confirmed by the child",
  );
  const removedProof = await b.client.request("monitor.remove", {
    target: proofTarget,
    id: createdProof.monitor.id,
  });
  assert(removedProof.ok, "remove the ack proof monitor");
  await subProof.close();
  await subB.close();
  await b.client.close();
  await b.daemon.stop();

  // Run C: the acknowledged id is consumed, not delivered again.
  const c = await start("core-follow-c");
  const listedPersisted = await c.client.request("monitor.list", { target });
  const persisted = listedPersisted.monitors.find(
    (monitor) => monitor.id === created.monitor.id,
  );
  assert(persisted, "the persisted core-follow monitor is listed for target");
  if (persisted.enabled === false) {
    const restarted = await c.client.request("monitor.start", {
      target,
      id: created.monitor.id,
    });
    assert(restarted.ok, "restart the persisted monitor: " + restarted.error);
  }

  const tackAtStart = tackCalls.length;
  const afterAck = [];
  const subC = await c.client.subscribe(
    target,
    async (events) => {
      afterAck.push(...events);
    },
    { acknowledge: false },
  );
  stops.push(() => subC.close());

  const queuedForC = await c.client.request("monitor.events", { target });
  const statusForC = await c.client.request("monitor.status", {
    target,
    id: created.monitor.id,
  });
  const logsForC = await c.client.request("monitor.logs", { target });

  assert(
    await waitUntil(
      () =>
        afterAck.some(
          (entry) =>
            entry.event.id !== id && entry.event.id.startsWith("timer:demo:"),
        ),
      EVENT_LIMIT_MS,
    ),
    `no fresh timer:demo event after the ack (the child is not firing): ` +
      `delivered=${JSON.stringify(afterAck.map((entry) => entry.event.id))} ` +
      `persisted=${JSON.stringify({
        enabled: persisted.enabled,
        lastPolledAt: persisted.lastPolledAt,
      })} ` +
      `tackDelta=${tackCalls.length - tackAtStart} ` +
      `queuedIds=${JSON.stringify(queuedForC.events.map((e) => e.id))} ` +
      `sourceStatus=${JSON.stringify(statusForC.monitor?.sourceStatus)} ` +
      `logIds=${JSON.stringify(logsForC.logs.map((l) => l.id))} ` +
      `daemonLog=${JSON.stringify(c.logs())}`,
  );
  assertEqual(
    afterAck.some((entry) => entry.event.id === id),
    false,
    "acked " + id + " was delivered again after a restart",
  );

  const fresh = afterAck.find(
    (entry) =>
      entry.event.id !== id && entry.event.id.startsWith("timer:demo:"),
  );
  const queued = (await c.client.request("monitor.events", { target })).events;
  assert(
    queued.some((entry) => entry.id === fresh.id),
    "the fresh event is enqueued for the target",
  );
  const restartedAck = await c.client.request("monitor.ack", {
    target,
    eventIDs: [fresh.id],
  });
  assert(restartedAck.ok, "ack the fresh queued id: " + restartedAck.error);
  assert(
    await waitUntil(async () => {
      const result = await c.client.request("monitor.status", {
        target,
        id: created.monitor.id,
      });
      return (
        JSON.stringify(result.monitor.sourceStatus) ===
        JSON.stringify({ acked: 1, pending: 0, refused: {}, evicted: 0 })
      );
    }, EVENT_LIMIT_MS),
    "restarted ack was not confirmed by the child",
  );
  assertEqual(
    (await c.client.request("daemon.health")).ok,
    true,
    "the daemon stays healthy after the ack",
  );
  await subC.close();

  // Drop phase: a fresh job on a fresh target delivers nothing.
  verdict = { kind: "drop" };
  const dropTarget = { kind: "program", id: "cf-drop" };
  const dropped = await c.client.request("monitor.create", {
    target: dropTarget,
    name: "core follow drop",
    sourceType: "core-follow",
    job: "drop-demo",
    every: "1",
  });
  assert(dropped.ok, "create drop monitor: " + dropped.error);

  let delivered;
  const droppedEvent = new Promise((resolve) => {
    delivered = resolve;
  });
  const subDrop = await c.client.subscribe(dropTarget, async (events) => {
    if (events.length > 0) delivered(events[0]);
  });
  stops.push(() => subDrop.close());

  assert(
    await waitUntil(
      () =>
        tackCalls.filter((call) =>
          String(call.request?.call?.input?.id ?? "").includes("drop-demo"),
        ).length >= 2,
      EVENT_LIMIT_MS,
    ),
    "the drop child never consulted the hook twice",
  );
  assertEqual(
    await within(droppedEvent, EVENT_LIMIT_MS),
    false,
    "a dropped firing reaches no subscriber",
  );
  assertEqual(
    (await c.client.request("daemon.health")).ok,
    true,
    "the daemon stays reachable through the drop phase",
  );
  await subDrop.close();

  // A 129-byte job is refused before any child opens the tack socket.
  const longJob = "x".repeat(129);
  const refused = await c.client.request("monitor.create", {
    target: { kind: "program", id: "cf-long" },
    name: "core follow long",
    sourceType: "core-follow",
    job: longJob,
    every: "1",
  });
  assertEqual(refused.ok, false, "a 129-byte job is refused");
  assertEqual(
    refused.error,
    "core-follow-job-too-long",
    "the refusal names the job cap",
  );
  await sleep(ACK_SETTLE_MS);
  assertEqual(
    tackCalls.some((call) =>
      String(call.request?.call?.input?.id ?? "").includes(longJob),
    ),
    false,
    "the refused job opened no tack connection",
  );

  console.log(
    "core-follow: a kept firing replays until acked, an ack stops the " +
      "replay, a drop delivers nothing, and a long job is refused — ok",
  );
} finally {
  for (const stop of stops.reverse()) await stop().catch(() => {});
  await removeDir(dir);
}

/** Starts the packed daemon with the real binary and a fake tack socket. */
async function start(name) {
  const daemon = await startHostDaemon({
    SOURCEFED_CORE_FOLLOW_BIN: binary,
    SOURCEFED_TACK_SOCKET: tackSocket,
    SOURCEFED_CORE_FOLLOW_PLUGIN: "chauffeur-triage",
    SOURCEFED_STATE_DIR: dir,
  });
  stops.push(daemon.stop);
  const client = await connectDaemonClient({ name, url: daemon.url });
  stops.push(() => client.close());
  return { daemon, client, logs: daemon.logs };
}

/** Whether `promise` settles within `ms`. */
async function within(promise, ms) {
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Whether `predicate` holds before `ms` runs out, polling every 100 ms. */
async function waitUntil(predicate, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(100);
  }
  return false;
}

/** Whether the annotating verdict's fields reach a delivered event. */
function carriesFixture(event) {
  return event.body === '{"fixture":"keep"}';
}
