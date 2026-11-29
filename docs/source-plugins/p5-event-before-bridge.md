# P5: eventBefore caller + delivery bridge

**Status: In progress.** Part 1a lands the Rust caller; part 1b adds the thin
TypeScript bridge. `sourcefed-core follow` calls the [P3][p3] framed
`eventBefore` client and prints each kept event as one JSON line. It serves
[chauffeur#92][issue] piece 1, demo A. The [RFC][rfc] tracks the wider work.

## You can

Run one `sourcefed-core follow` against tack's daemon and watch a kept timer
event arrive in an OpenCode session as a synthetic message, with the plugin's
annotations intact. The P5 fixture plugin `p5-fixture` annotates one firing and
drops the next: the kept line carries `{"fixture":"keep"}`, and the dropped id
is recorded as seen with no line reaching the session.

## The path of a verdict

```mermaid
flowchart LR
    Timer["TimerSource<br/>sourcefed-core follow"] --> Engine
    Engine["PollEngine<br/>with_event_before"]
    Engine --> Client["FramedEventBefore<br/>plugin from config"]
    Client -->|"Request::Hook eventBefore"| Tack["tack daemon"]
    Tack -->|"stall call"| Stall["fixture or chauffeur-triage"]
    Stall -->|"BeforeVerdict"| Tack
    Tack -->|"Reply::Hook"| Client
    Client -->|"Keep / Annotate / Drop"| Engine
    Engine -->|"NDJSON line"| Bridge["core-follow source<br/>TS provider"]
    Bridge -->|"enqueue"| Queue["event queue"]
    Queue -->|"subscribe"| OC["OpenCodeBridge"]
    OC -->|"session.synthetic"| Session["agent session"]
    Session -->|"delivery, then acknowledgeEvents"| Bridge
    Bridge -->|"ack raw event id on stdin"| Timer
```

## What it builds

### 1. Rust: `follow` calls eventBefore

`sourcefed-core follow` gains `--event-before-socket <PATH>` and
`--event-before-plugin <NAME>`; both are required together. The binary builds
`FramedEventBefore::new(socket, name)` and passes it to
`PollEngine::with_event_before` with `EVENT_BEFORE_TIMEOUT`. The engine keeps
its 100 ms budget, its division of that budget across one commit, and every
named reason from [P3][p3]. Without both options the engine keeps `AllowAll`
and the current output. Demo A passes `chauffeur-triage`; P5 tests use the
`p5-fixture` plugin.

Files: `rust/crates/cli/src/main.rs`, `rust/crates/cli/src/lib.rs`,
`rust/crates/cli/tests/follow.rs`, `docs/rust-core.md`.

```bash
sourcefed-core follow --job demo --every 60 --state-dir state --max-polls 30 \
  --event-before-socket /tmp/tackd.sock \
  --event-before-plugin p5-fixture
```

A kept event is one line on stdout, including the plugin's fields:

```json
{
  "id": "timer:demo:2026-11-28T00:00:00Z",
  "kind": "timer.fired",
  "subject": { "source": "timer", "key": "demo" },
  "summary": "timer demo fired",
  "at": "2026-11-28T00:00:00Z",
  "annotations": { "fixture": "keep" }
}
```

The library seam keeps the binary thin:

```rust
let hook = FramedEventBefore::new("/tmp/tackd.sock", "p5-fixture");

let engine = sourcefed_cli::engine_with_hook(
    "demo".into(),
    60,
    Path::new("state"),
    Some(Arc::new(hook)),
)?;
```

`engine` delegates to `engine_with_hook` with no hook. Only the
`FramedEventBefore` hook is `#[cfg(unix)]`; on other targets the two
options return an error and the build keeps `AllowAll`.

**Structure.** `follow` takes both hook options or neither, and `parse_job` caps
the job at 128 bytes. Each hook outcome appears on stderr as
`sourcefed-core: <reason>`: the drop reason on a drop and the named
`event-before-*` reason on a keep after a failure.

```rust
struct Follow {
    job: String,
    every: u64,
    state_dir: PathBuf,
    max_polls: u32,
    event_before_socket: Option<PathBuf>,
    event_before_plugin: Option<String>,
}

pub const MAX_JOB_LEN: usize = 128;

pub fn parse_job(value: &str) -> Result<String, String>;

pub fn engine_with_hook(
    job: String,
    every: u64,
    state_dir: &Path,
    before: Option<Arc<dyn EventBefore>>,
) -> Result<PollEngine, Box<dyn Error>>;
```

**Verified by** the real binary tests in `rust/crates/cli/tests/follow.rs`
against a fake tack daemon on a temporary Unix socket:

- `a_kept_event_is_printed_with_its_annotations` asserts the exact line with
  `{"fixture":"keep"}` and that the id is pending in the store.
- `a_dropped_event_is_seen_but_not_pending` asserts the fixture's `drop`
  verdict prints no line, leaves `Store::is_seen` true and
  `Store::pending` empty.
- `a_dropped_id_is_not_re_emitted_after_a_restart` asserts the dropped id
  is absent from a later run on the same state directory.
- `a_failed_hook_keeps_the_event` drives timeout, peer close and decode
  failures through `follow`, asserts the full printed line in each, and
  leaves the exact named reasons to P3's framed tests.
- `the_plugin_name_and_socket_are_required_together` asserts each lone
  option is rejected; the assertion lives once on this page.
- `an_empty_job_is_rejected` asserts the exact `job is empty` message.
- `a_job_over_the_cap_is_rejected` asserts a 129-byte `--job` fails before
  polling with `job exceeds 128 bytes` and that a 128-byte job emits an id
  within 165 bytes. The drop and failed-hook tests assert the exact stderr
  reason lines.

Core tests in `event_before_framed.rs` drive `decide_before` with
`FramedEventBefore` over the same local-socket harness and assert that every
named reason yields `BeforeDecision::Keep { reason }`: connect,
connect-timeout, untrusted socket, encode, decode, peer closed, version, id,
unknown outcome, rewrite refused, invalid annotations, non-string annotation
and daemon error. `drop_reports_the_hook_name` from P3 asserts the exact
`plugin-drop:<hook>` reason; `follow` passes `p5-fixture`, so the
drop reason has a failing check. The P2 seam tests cover `event-before-error`,
`event-before-busy`, `event-before-panic` and `event-before-timeout`.

### 2. TypeScript: the `core-follow` bridge source

With `SOURCEFED_CORE_FOLLOW_BIN` set, `core-follow` is a source type users
see in `SOURCE_TYPES` and create through `monitor.create`; without it the
source stays out of `SOURCE_MAP` and the `monitor_create` schema, and a
create returns `core-follow-not-configured`. It stays out of the user guide and
skills until cutover. Its provider package owns one
`sourcefed-core follow` child. The binary path, tack socket and plugin name
come from configuration (`SOURCEFED_CORE_FOLLOW_BIN`,
`SOURCEFED_TACK_SOCKET`, `SOURCEFED_CORE_FOLLOW_PLUGIN`, all inherited
through `daemonEnvironment`). The child runs with `--job` and
`--every` from the source, `--state-dir` under `SOURCEFED_STATE_DIR`
keyed by monitor id, `--max-polls 65535`, `--event-before-socket <PATH>`
and `--event-before-plugin <NAME>`. Stdout lines become `MonitorEvent`s
through the runtime sink, the queue and the subscription path, which delivers
them with `session.synthetic`. `acknowledgeEvents` calls a registered
callback after delivery, and the bridge writes to stdin only then.

Queued ids are `<monitor.id>:<raw event id>`. The bridge removes exactly one
`<monitor.id>:` prefix and writes the raw child id as `ack <raw event id>\n`.
Both monitor ids and raw ids may contain `:`, so the boundary is an exact
one-prefix removal, not a split. The bridge refuses an id with a named reason
when the exact prefix is absent, when the raw remainder is empty, or when it
exceeds `MAX_ACK_ID_BYTES = 256`. The daemon filters its synthetic `overflow`
marker before it forwards acks. The queue flags the marker
`synthetic: true` when it records it, and the daemon filters acks on that flag
alone, so the marker leaves the queue and is never written to the child. A real
source or child event with kind `overflow`, even with the raw id `overflow`, is
still forwarded and acked. A child line with no id or an empty id is a protocol
violation, because the Rust `Event` requires a non-empty id of 1 to 256 bytes;
`parseCoreLine` rejects it as `core-ack-id-missing` with no delivery.

The bridge checks the job against the same 128-byte cap at
`monitor.create` and returns `core-follow-job-too-long`; a test asserts a
129-byte job is refused before any child is spawned.
The bridge records only acknowledged ids: an unacked replay is emitted again
and reaches the session; an acked replay is consumed and acked again, which
matches the daemon's duplicate suppression. An ack sent during shutdown may be
ignored, and only causes a duplicate delivery.

Files: `providers/core-follow/package.json`, `providers/core-follow/src/index.ts`,
`providers/core-follow/src/schema.ts`, `providers/core-follow/src/monitor.ts`,
`providers/core-follow/src/poll.ts`,
`providers/core-follow/src/core-follow.test.ts`,
`packages/core/src/sources/types/monitor-source.ts`,
`packages/daemon/package.json`, `packages/daemon/src/registry.ts`,
`packages/daemon/src/types/daemon.ts`, `packages/daemon/src/utils/env.ts`,
`packages/daemon/src/registry.test.ts` (new),
`scripts/integration/core-follow.test.mjs`.

```bash
SOURCEFED_CORE_FOLLOW_BIN=/opt/sourcefed/sourcefed-core \
SOURCEFED_TACK_SOCKET=/run/user/1000/tackd.sock \
SOURCEFED_CORE_FOLLOW_PLUGIN=chauffeur-triage \
sourcefed daemon
```

```ts
const created = await client.request("monitor.create", {
  target: { kind: "opencode-session", id: sessionID },
  name: "core-follow demo",
  sourceType: "core-follow",
  job: "demo",
  every: "60",
  pollIntervalSec: 15,
});
```

The provider's poll sets `delivery` to `poll`; the caller sends no
`delivery` field.

Bounds, all named in one place:

- **Line bytes:** the Rust line is bounded by the P3 fields: id, source and
  subject key at 256 bytes, summary and author at 512, and at most 32
  annotations of a 64-byte key and a 512-byte value, with no control
  characters. JSON escaping at most doubles those bytes, so a line is under
  41 KiB. `MAX_CORE_LINE_BYTES = 64 * 1024` sits above that maximum; a longer
  line is a corrupt child, rejected as `core-line-too-long` and discarded
  through its newline within a 1 MiB cap.
- **Ack ids:** the longest emitted id is `timer:<job>:<instant>`. 1a caps
  `--job` at 128 bytes, so the id is at most 165 bytes even with a
  nanosecond timestamp; the 256-byte ack cap is a backstop for a corrupt
  child. An over-cap id is refused at intake as `core-ack-id-too-long` with
  no delivery, and `ack <raw event id>\n` is at most 261 bytes, within Rust's
  512-byte stdin cap. The byte cap is checked on the raw remainder after the
  prefix is removed, and an empty remainder is refused. The four refusal
  reasons are `core-ack-id-prefix-mismatch`, `core-ack-id-too-long`,
  `core-ack-id-empty` and `core-ack-id-missing`.
- **Child deadline:** `CORE_FOLLOW_IDLE_MS = 2 * every * 1000 + CORE_FOLLOW_MARGIN_MS`,
  with `CORE_FOLLOW_MARGIN_MS = 30_000`; two periods cover the fixture's
  alternate drop, and the margin covers scheduling jitter. The limit derives
  from the period because `--every` runs to 3600 s. A child silent for the
  idle limit is killed and restarted. The limit is checked at `every=60` (150 s).
- **Queue:** the existing target queue is already bounded by
  `TARGET_QUEUE_LIMIT` (1000 unacknowledged events per target); past it the
  oldest are dropped and one `overflow` event records the loss. A stalled
  `session.synthetic` cannot grow it without limit.
- **Process-group reap:** the child is spawned with its own process group;
  shutdown sends `SIGTERM` to `-pid`, then `SIGKILL` after a 2 s grace,
  and waits for `exit` before the source closes. No child is left unref'd.
- **Restart:** `--max-polls 65535`; a clean exit at the limit respawns at once
  with no backoff only when `follow` wrote its `follow-complete` marker
  on stderr. Every other exit, including a clean one without that marker, uses
  backoff 1 s, 2 s, 4 s, 8 s, 16 s, then 30 s, at most 5 in a row. A healthy
  run — one that delivers a line — resets the count, so failures spread over
  days cannot stop the source. At the limit, `core-follow-restart-limit`
  appears in `MonitorView.detail` from the source's `detail()`,
  visible through `monitor.status`, and in the log.
- **Ack framing:** the written line is `ack <raw event id>\n`, one per
  delivered event, serialized, only after `acknowledgeEvents`; `stop\n` on
  shutdown. No ack is written on stdout, at startup, or before delivery.
- **Ack confirmation status:** a source may expose an optional generic status
  hook. The core-follow source's hook returns exactly
  `{ acked: number; pending: number; refused: Record<string, number>;
  evicted: number }`. `monitorView` renders any source's hook result under the
  single generic `MonitorView.sourceStatus` field, absent when the source has
  no hook, so the daemon has no source-specific branch. A hook must return
  small, fixed-shape JSON.
  `acked` counts acks the child confirmed with
  `sourcefed-core: ack <id>: N event(s) removed` where N is at least 1; the
  child also prints the line when 0 events were removed, and that does not
  count. `pending` counts acks forwarded but not yet confirmed; `refused`
  counts refusals by named reason; `evicted` counts acks dropped from the
  bounded pending ledger when it holds `MAX_ACKED_IDS = 1000` entries.
  `acked`, `evicted` and each `refused` value are plain integers that
  saturate at `MAX_ACK_STATUS_COUNT = 1_000_000`; `pending` never exceeds
  `MAX_ACKED_IDS`. Only `core-follow` monitors carry the field today, and it
  is developer-facing until cutover. The `monitor.status` RPC returns it in
  `result.monitor.sourceStatus`, and `sourcefed monitor status --id
  <MONITOR_ID>` prints it as JSON. A confirmed delivery reads
  `{"acked": 1, "pending": 0, "refused": {}, "evicted": 0}`. These fields are
  the observable for ack delivery through `monitor.status`.

The TypeScript side holds no verdict logic: it never imports tack wire types,
never opens the tack socket and never parses an `eventBefore` outcome. The
socket and plugin name are opaque arguments to the Rust child. No dependency is
added.

**Verified by** `providers/core-follow/src/core-follow.test.ts` with a stub
child and a fake `session.synthetic`:

- `an_ack_waits_for_delivery` asserts the delivery callback resolves before
  `ack <raw event id>` appears on stdin, and that withholding the ack replays
  the same line on the next child run.
- `a_replayed_unacked_event_is_delivered_again` asserts the replay reaches
  the session, while a replay of an acked id is consumed and acked again.
- `an_over_long_line_and_an_oversized_id_are_rejected_by_name` asserts
  `core-line-too-long` above 64 KiB, `core-ack-id-too-long` above 256
  bytes with no delivery, and that a valid line after both is read.
- `a_silent_child_is_reaped_and_restarted` asserts the 150 s idle limit at
  `every=60`, that the kill reaches the whole process group, that `exit`
  is awaited, and that the backoff and five-restart limit hold, with the reason
  in `MonitorView.detail`.
- `a_clean_exit_respawns_without_backoff_and_a_line_resets_the_count` asserts
  an immediate respawn only after the `follow-complete` marker, backoff for
  an unmarked clean exit, and that one delivered line clears earlier failures.
- `the_child_gets_only_an_opaque_socket_and_plugin_argument` asserts the argv
  contains `follow`, one `--event-before-socket <path>`, one
  `--event-before-plugin <name>`, and no verdict parsing.
- `core_follow_is_absent_until_configured` asserts `SOURCE_TYPES` and the
  `monitor_create` schema omit the source with no binary config, and that a
  create attempt names `core-follow-not-configured`.
- `a_daemon_ack_removes_exactly_one_child_event_and_confirms` drives
  `createQueuedMonitorEvent` through `SourcefedDaemon.acknowledgeEvents` and
  asserts the exact one-event-removed note and no child queue entry. Through
  `monitor.status`, `sourceStatus` reads
  `{ acked: 0, pending: 1, refused: {}, evicted: 0 }` and then
  `{ acked: 1, pending: 0, refused: {}, evicted: 0 }`.
- `a_synthetic_overflow_ack_is_never_forwarded_to_the_child` asserts the
  daemon removes its synthetic `overflow` event from the queue by its
  `synthetic` flag, writes no ack line for it and records no refusal.
- `a_real_child_event_named_overflow_can_be_acked` asserts a child event
  with the raw id `overflow` is forwarded as `ack overflow` and confirmed.
- The real queue overflow test gives an `InMemoryMonitorEventQueue` an
  explicit limit of 2, which triggers the real `recordOverflow` path. It
  asserts the synthetic marker is not forwarded to the child and a surviving
  event is acked normally.
- `a_real_overflow_event_survives_a_queue_overflow_and_is_acked` queues a
  real event whose kind and raw id are both `overflow`, triggers a real queue
  overflow, and asserts that event keeps its payload, stays unflagged, the
  daemon marker takes a distinct id, and the real event's ack is still
  forwarded to the child.
- `an_id_less_child_line_is_refused_by_name` asserts a child line with no id
  and one with an empty id are each rejected by `parseCoreLine` as
  `core-ack-id-missing`, with no delivery and a counted refusal.
- `a_replay_after_confirmation_moves_through_pending_again` asserts an id
  replayed after its confirmation is forwarded again, reads `pending: 1`
  and then confirms.
- `raw_ids_with_colons_are_stripped_by_one_exact_prefix` asserts monitor ids
  and raw ids containing `:` yield the exact raw id.
- `malformed_acks_are_refused_by_name` asserts a missing prefix, an empty raw
  remainder and an over-cap raw remainder write nothing and count under
  `core-ack-id-prefix-mismatch`, `core-ack-id-empty` and
  `core-ack-id-too-long`.
- `ack_status_counts_and_saturates` asserts `acked`, `pending`, `refused`
  and `evicted` move as described, that the pending ledger evicts its oldest
  entry at `MAX_ACKED_IDS`, and that `acked`, `evicted` and each refused
  value stop at `MAX_ACK_STATUS_COUNT`.
- `a_real_child_event_with_kind_and_id_overflow_is_still_acked` asserts a real
  child event with kind `overflow` and raw id `overflow` is forwarded and acked.
- `an_ack_ledger_is_bounded_at_the_rust_pending_cap` also asserts a
  confirmation for an evicted id increments `acked` to 1, while `pending`
  stays at `MAX_ACKED_IDS` and `evicted` is 1.

`scripts/integration/core-follow.test.mjs` runs the real built
`sourcefed-core` binary under the bridge with the existing fake tack socket.
It asserts a kept event reaches a subscriber through the HTTP event stream,
that `acknowledgeEvents` writes the child ack only after the subscriber
callback resolves, that no ack means redelivery, and that a clean respawn
does not replay an acked event while a `drop` verdict delivers nothing
and leaves the id seen. Demo A remains the joint proof in chauffeur.

## End to end

The Rust job runs `cargo fmt --check`, `cargo deny`, clippy with warnings
denied, nextest, doc tests and the docs build on the final tree; mutation
testing covers the changed Rust files. Real Unix sockets in the existing
framed-client harness provide the daemon boundary. The Check workflow runs
`npm run check`, the format gate and the TypeScript integration tests,
including the real-binary boundary test, which keeps main's restart scenario
unchanged. The exact `sourceStatus` `acked: 1` / `pending: 0` proof and the
real-path raw-id ack test live in the provider and daemon unit tests. The
strengthened fresh-delivery-after-restart assertion is tracked in issue
[#173][restart]. Demo A in [chauffeur#92][issue] is the joint proof: a real
Timer event crosses this bridge into a real OpenCode session.

## Cutover prerequisites

No silent drop path reaches users at cutover: each drop has a named reason, a
saturating `sourceStatus` count and a bounded log line. Issue [#174][drops]
tracks it. The queue's dedupe of reprinted ids is correct behaviour and still
gets a visible reason.

## Decided

| Choice         | Decision                                                                                               | By         | When       |
| -------------- | ------------------------------------------------------------------------------------------------------ | ---------- | ---------- |
| Caller         | The Rust core is the production eventBefore caller; TS only bridges                                    | owner      | 2026-11-28 |
| Plugin name    | `--event-before-plugin` names the hook; demo A uses `chauffeur-triage`                                 | manager    | 2026-11-28 |
| Dependencies   | No new dependency; `tack_protocol` stays git-pinned from [P3][p3]                                      | owner      | 2026-11-28 |
| TS scope       | No eventBefore logic, no second framed client in TS, no sourcefed dev dependency in chauffeur          | owner      | 2026-11-28 |
| Delivery       | Ack on stdin only after `session.synthetic`; delivery stays at-least-once                              | owner      | 2026-11-28 |
| Trust          | A same-user writer is outside the threat model (tack#23), as P3's socket trust check records           | owner      | 2026-11-28 |
| Failure policy | A filter failure keeps the event with a named reason, as [P3][p3] records                              | supervisor | 2026-11-28 |
| Surface        | `core-follow` registers only with `SOURCEFED_CORE_FOLLOW_BIN`; no guide or skills entry before cutover | manager    | 2026-11-28 |
| Seen-check     | `store.is_seen` before `decide_before` so a replayed id makes no hook call                             | manager    | 2026-11-29 |
| Ack id         | Strip one exact `<monitor.id>:` prefix so the child gets the raw id; refusals are named                | manager    | 2026-11-29 |
| Ack status     | Bounded counts from an optional source status hook, shown as `MonitorView.sourceStatus`                | manager    | 2026-11-29 |

P5 leaves no open question: `core-follow` is a provider package in
`SOURCE_MAP` that shares the daemon's queue, target and delivery paths.

[issue]: https://github.com/wrkhse/chauffeur/issues/92
[p3]: p3-framed-client.md
[rfc]: https://github.com/wrkhse/sourcefed/issues/56
[drops]: https://github.com/wrkhse/sourcefed/issues/174
[restart]: https://github.com/wrkhse/sourcefed/issues/173
