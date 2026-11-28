# P5: eventBefore caller + delivery bridge

**Status: Planned.** `sourcefed-core follow` becomes the production caller of
the [P3][p3] framed `eventBefore` client, and a thin TypeScript bridge carries
its JSON lines into the existing OpenCode delivery path. It serves
[chauffeur#92][issue] piece 1, demo A. No code lands until this page is
approved. The [RFC][rfc] tracks the wider work.

## You can

Run one `sourcefed-core follow` against tack's daemon and watch a kept timer
event arrive in an OpenCode session as a synthetic message, with its hook
annotations intact. A bot-authored firing is dropped before commit: the id is
recorded as seen, no line reaches the session. A human firing annotated
`review=needs-work` is printed, delivered, and only then acknowledged to the
child that produced it.

## The path of a verdict

```mermaid
flowchart LR
    Timer["TimerSource<br/>sourcefed-core follow"] --> Engine
    Engine["PollEngine<br/>with_event_before"]
    Engine --> Client["FramedEventBefore"]
    Client -->|"Request::Hook eventBefore"| Tack["tack daemon"]
    Tack -->|"stall call"| Stall["quiet-bots stall"]
    Stall -->|"BeforeVerdict"| Tack
    Tack -->|"Reply::Hook"| Client
    Client -->|"Keep / Annotate / Drop"| Engine
    Engine -->|"NDJSON line"| Bridge["core-follow source<br/>TS daemon"]
    Bridge -->|"enqueue"| Queue["event queue"]
    Queue -->|"subscribe"| OC["OpenCodeBridge"]
    OC -->|"session.synthetic"| Session["agent session"]
    Session -->|"delivery, then monitor.ack"| Bridge
    Bridge -->|"ack id on stdin"| Timer
```

## What it builds

### 1. Rust: `follow` calls eventBefore

`sourcefed-core follow` gains `--event-before-socket <PATH>`. With the option,
the binary builds `FramedEventBefore::new(path, "quiet-bots")` and passes it to
`PollEngine::with_event_before` with `EVENT_BEFORE_TIMEOUT`. The engine keeps
its 100 ms budget, its division of that budget across one commit, and every
named reason from [P3][p3]. Without the option the engine keeps `AllowAll` and
the current output. The framed client owns the wire; this part constructs it
and commits what it returns.

Files: `rust/crates/cli/src/main.rs`, `rust/crates/cli/src/lib.rs`,
`rust/crates/cli/tests/follow.rs`, `docs/rust-core.md`.

```bash
sourcefed-core follow --job demo --every 1 --state-dir state --max-polls 30 \
  --event-before-socket /tmp/tackd.sock
```

A kept event is one line on stdout, including the hook's fields:

```json
{"id":"timer:demo:2026-11-28T00:00:00Z","kind":"timer.fired","subject":{"source":"timer","key":"demo"},"summary":"timer demo fired","at":"2026-11-28T00:00:00Z","annotations":{"review":"needs-work"}}
```

The library seam keeps the binary thin:

```rust
let hook = FramedEventBefore::new("/tmp/tackd.sock", "quiet-bots");

let engine = sourcefed_cli::engine_with_hook(
    "demo".into(),
    1,
    Path::new("state"),
    Some(Arc::new(hook)),
)?;
```

`engine` delegates to `engine_with_hook` with no hook. The option and its hook
are `#[cfg(unix)]`; on other targets the build keeps `AllowAll`.

**Verified by** the real binary tests in `rust/crates/cli/tests/follow.rs`
against a fake tack daemon on a temporary Unix socket:

- `a_kept_event_is_printed_with_its_annotations` asserts the exact JSON line,
  including the `annotations` map, and that the id is pending in the store.
- `a_dropped_event_is_seen_but_not_pending` asserts no line is printed,
  `Store::is_seen` is true for the id, and `Store::pending` is empty.
- `a_failed_hook_keeps_the_event` drives timeout, peer close and decode
  failures through `follow` and asserts the line is still printed.

Core tests in `event_before_framed.rs` drive `decide_before` with
`FramedEventBefore` over the same local-socket harness and assert that every
named reason yields `BeforeDecision::Keep { reason }`: connect,
connect-timeout, untrusted socket, encode, decode, peer closed, version, id,
unknown outcome, rewrite refused, invalid annotations, non-string annotation
and daemon error. The P2 seam tests cover `event-before-error`,
`event-before-busy`, `event-before-panic` and `event-before-timeout`.

### 2. TypeScript: the `core-follow` bridge source

A source definition in the TS daemon owns one `sourcefed-core follow` child.
Its binary path and tack socket come from configuration
(`SOURCEFED_CORE_FOLLOW_BIN`, `SOURCEFED_TACK_SOCKET`, both inherited through
`daemonEnvironment`). The source passes those values to the child as
`--event-before-socket <PATH>` and reads its stdout as bounded JSON lines.
Each line becomes a `MonitorEvent` through the runtime's existing sink, then
the existing subscription path delivers it with `session.synthetic`.
`acknowledgeEvents` calls a registered callback after that delivery, and the
bridge writes `ack <id>\n` on the child's stdin only then. An unacknowledged
id stays pending in the Rust state directory, so the next child run replays it.

Files: `packages/daemon/src/sources/core-follow.ts` (new),
`packages/daemon/src/registry.ts`, `packages/daemon/src/types/daemon.ts`,
`packages/daemon/src/utils/env.ts`, `packages/daemon/src/core-follow.test.ts`,
`scripts/integration/core-follow.test.mjs`.

```bash
SOURCEFED_CORE_FOLLOW_BIN=/opt/sourcefed/sourcefed-core \
SOURCEFED_TACK_SOCKET=/run/user/1000/tackd.sock \
sourcefed daemon
```

```ts
const { monitor } = await daemon.service.create({
  name: "core-follow demo",
  source: { type: "core-follow", job: "demo", every: "1" },
  delivery: "poll",
  target: { kind: "opencode-session", id: sessionID },
  pollIntervalSec: 15,
});
```

Bounds, all named in one place:

- **Line bytes:** a child line longer than 16 KiB
  (`MAX_CORE_LINE_BYTES = 16 * 1024`) is rejected with the reason
  `core-line-too-long`; the reader discards through the next newline within a
  1 MiB cap and continues. An ack id over 256 bytes is refused with
  `core-ack-id-too-long` and never written.
- **Child deadline:** 30 s (`CORE_FOLLOW_IDLE_MS = 30_000`) from spawn or the
  last complete line. A silent child is killed and restarted.
- **Process-group reap:** the child is spawned with its own process group;
  shutdown sends `SIGTERM` to `-pid`, then `SIGKILL` after a 2 s grace, and
  waits for `exit` before the source closes. No child is left unref'd.
- **Restart:** backoff 1 s, 2 s, 4 s, 8 s, 16 s, then 30 s, at most 5
  restarts. Exceeding the limit stops the source with
  `core-follow-restart-limit` logged once; recreating the monitor resets it.
- **Ack framing:** one line `ack <event-id>\n` per delivered id, serialized,
  written only after the daemon acknowledges that id; `stop\n` on shutdown.
  No ack is written on stdout, at startup, or before delivery.

The TypeScript side holds no verdict logic: it never imports tack wire types,
never opens the tack socket and never parses an `eventBefore` outcome. The
socket is an opaque argument to the Rust child. `package.json` gains no
dependency.

**Verified by** `packages/daemon/src/core-follow.test.ts` with a stub child and
a fake `session.synthetic`:

- `an_ack_waits_for_delivery` asserts the delivery callback resolves before
  `ack <id>` appears on stdin, and that withholding the ack replays the same
  line on the next child run.
- `an_over_long_line_is_rejected_by_name` asserts `core-line-too-long`, that
  the next valid line is read, and an ack id over 256 bytes is refused.
- `a_silent_child_is_reaped_and_restarted` asserts the deadline kill reaches
  the whole process group, `exit` is awaited, and the backoff sequence and
  five-restart limit hold, with `core-follow-restart-limit` logged.
- `the_child_gets_only_an_opaque_socket_argument` asserts the argv contains
  `follow` and one `--event-before-socket <path>` and no verdict parsing.

`scripts/integration/core-follow.test.mjs` runs the built daemon with a stub
child and asserts delivery through the HTTP event stream to a subscriber and
an ack after the subscriber callback.

## End to end

The Rust job runs `cargo fmt --check`, `cargo deny`, clippy with warnings
denied, nextest, doc tests and the docs build on the final tree; mutation
testing covers the changed Rust files. Real Unix sockets in the existing
framed-client harness provide the daemon boundary. The Check workflow runs
`npm run check`, the format gate and the TypeScript integration tests. Demo A
in [chauffeur#92][issue] is a later slice: a real Timer event crosses this
bridge into a real OpenCode session.

## Decided

| Choice | Decision | By | When |
| ------ | -------- | -- | ---- |
| Caller | The Rust core is the production eventBefore caller; TS only bridges | owner | 2026-11-28 |
| Dependencies | No new dependency; `tack_protocol` stays git-pinned from [P3][p3] | owner | 2026-11-28 |
| TS scope | No eventBefore logic, no second framed client in TS, no sourcefed dev dependency in chauffeur | owner | 2026-11-28 |
| Delivery | Ack on stdin only after `session.synthetic`; delivery stays at-least-once | owner | 2026-11-28 |
| Trust | TOCTOU against a hostile writer is out of scope; the sourcefed writer is meta-only | owner | 2026-11-28 |
| Failure policy | A filter failure keeps the event with a named reason, as [P3][p3] records | supervisor | 2026-11-28 |

## Open questions

- Is the hook name fixed to `quiet-bots` for this slice, or a source input?
  Recommended: fixed, matching the P3 and P4 hook contract.
- Is the bridge a monitor source `core-follow`, as drawn here, or a daemon
  worker with no monitor record? Recommended: a monitor source, so the
  existing queue, target and delivery path carry the events.

[issue]: https://github.com/wrkhse/chauffeur/issues/92
[p3]: p3-framed-client.md
[rfc]: https://github.com/wrkhse/sourcefed/issues/56
