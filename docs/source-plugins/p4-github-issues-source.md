# P4: github-issues Luau source

**Status: Held.** [RFC #56][rfc] tracks the Rust plugin path. A github-issues
Luau table in a barn stall emits
`item.matched` issue events and `issue.comment` comment events with their
decided fields (`author`, `subject`, `summary`, `at`, and `body` on comments),
and `error:limit` when the match cap binds. sourcefed#151's framed
`eventBefore` client carries every event to tack's daemon and the chauffeur
stall; the plugin triages `issue.comment` events only. [chauffeur#92][chauffeur92]'s
`triage` rule denies empty comment bodies and known bots, asks on missing or
unlisted `[bot]` authors, and allows a person's comment. No P4 code lands
until the tack Source SDK slice defines the source-stall contract. The
[RFC][rfc] tracks the work.

The prerequisites are on main: sourcefed#151 added `FramedEventBefore` and the
git-pinned `tack_protocol` client; tack#23 PR1-PR4 put the hook registry and
daemon dispatch on tack main; [barn#72][barn72], [barn#74][barn74] and
[barn#83][barn83] landed the bounded hook-table engine, tack hook decoding and
stall-originated control frames at barn rev
`95065f654e109de8153cf97643047be438f485b0`. The local
`sources/github-issues` draft is untested and unpublished.

## Depends on

It depends on the Rust core checking `store.is_seen` before `decide_before`, so a replayed boundary item makes no second hook or judge call.

tack's Source SDK does not yet define the source-stall contract: the poll
trigger, `ctx.emit`, `ctx.state`, `ctx.input` and the `http` need. sourcefed's
CI has no Luau runner. This is [RFC #56][rfc]'s "Source SDK" roadmap line. P4
cannot run without it, so status stays Held and code waits on the tack
Source SDK slice.

## You can

Watch a GitHub issue collection and receive its issue events with `author`
filled. A new comment on a watched issue arrives as an `issue.comment` event
with its `author`, `body` and `kind`. When more than 1,000 issues match, the
source emits `error:limit` and matching pauses until fewer match. Before the
event is stored, tack's daemon calls the chauffeur stall: an empty or
whitespace-only body and a known bot comment are dropped, a missing or
unlisted `[bot]` author is annotated for review, and a person's comment is
annotated and delivered to an agent session.

## The path of a comment

```mermaid
flowchart LR
    GitHub["GitHub issues API"] --> Source["github-issues Luau table<br/>barn stall"]
    Source -->|"ctx.emit: author, body, kind"| Core["sourcefed core<br/>PollEngine + FramedEventBefore"]
    Source -->|"error:limit when more than 1,000 match"| Limit["error:limit<br/>pause signal"]
    Limit --> Core
    Core -->|"Request::Hook eventBefore"| Daemon["tack daemon"]
    Daemon -->|"framed stall call"| Stall["barn stall<br/>chauffeur plugin<br/>judges comments, skips others"]
    Stall -->|"deny / allow / ask"| Daemon
    Daemon -->|"Reply::Hook"| Core
    Core -->|"drop: id seen; keep: annotated JSON line"| Bridge["sourcefed TS bridge"]
    Bridge -->|"session.synthetic"| Session["agent session"]
```

## Parts

### 1. Luau source table

The github-issues source is a plain Luau table in a barn stall. It declares a
poll trigger and an `http` need the host grants, emits `item.matched` issue
events carrying `author`, and emits `issue.comment` events carrying `author`,
`body` and `kind`. The poll reads comments through the same granted `http`
need; no webhook listener is part of this slice. The ids and kinds match the
published TypeScript provider in
`providers/github/src/issues/events.ts`, so the cutover delivers nothing twice:
`item.matched:<repo>#<number>:<at>` and
`issue.comment:<repo>#<number>:<commentId>`. The emit shape and cursor bound
are decided in this page's [Decided](#decided) table. The host-shape comments
in the draft record assumptions about `ctx.emit`, `ctx.state`, `ctx.input` and
the granted `http` argument; the runner is barn's Luau sandbox at the rev
pinned above.

Files: `sources/github-issues/plugin.luau`, its recorded fixtures, and golden
transcript tests under `sources/github-issues/fixtures/`.

```luau
ctx.emit({
    id = "issue.comment:" .. repo .. "#" .. tostring(number)
        .. ":" .. tostring(commentId),
    kind = "issue.comment",
    author = comment.user.login,
    body = comment.body,
    summary = "New comment by " .. comment.user.login
        .. " on GitHub issue " .. repo .. "#" .. tostring(number),
    subject = { repo = repo, number = number, commentId = commentId },
    at = comment.created_at,
})
```

**Verified by** golden transcript tests over recorded GitHub issue and comment
payloads, including the cursor bound, planned in CI once the tack Source SDK
slice decides the Luau runner. sourcefed CI has no Luau runner; the Source SDK
contract is undecided.

### 2. Dependencies and the real path

The table uses barn-luau's bounded hook-table engine and tack's hook wire. barn
runs the stall under `barn-exec` with a grant; tack's daemon registers the
`eventBefore` hook and dispatches it over one NDJSON socket. sourcefed's
git-pinned client writes `Request::Hook` and reads `Reply::Hook`; sourcefed
never launches barn and passes no names to the stall loader.

Files: none in this repo for barn or tack. sourcefed's client is
`rust/crates/core/src/event_before_framed.rs` (#151), and the wire shape is in
the framed client page ([P3][p3]).

**Verified by** barn's and tack's own CI at the pinned revs, and sourcefed#151's
framed client tests for the wire, verdict mapping and bounded failure reasons.

### 3. Comment events into chauffeur triage

The comment event's `author`, `body` and `kind` reach the chauffeur stall in
the hook input. The stall's plugin builds one judgment request with
`hook = "sourcefed.event"` and a subject of `{ author, body, kind }`. The
plugin calls the judgment engine only for `issue.comment` events. For
those events, [chauffeur#92][chauffeur92]'s `triage` rule reads `body` and
`author` in this order:

| Body and author                                                    | Outcome | Event after the verdict                       |
| ------------------------------------------------------------------ | ------- | --------------------------------------------- |
| Empty or whitespace-only body                                      | `deny`  | Dropped; id seen, nothing delivered           |
| `github-actions[bot]` or `dependabot[bot]`, ignoring ASCII case    | `deny`  | Dropped; id seen                              |
| A name ending in `[bot]`, ignoring ASCII case, or a missing author | `ask`   | Kept with `chauffeurOutcome = ask` for review |
| Any other author with a non-empty body                             | `allow` | Kept with `chauffeurOutcome = allow`          |

Other kinds are not judged. `item.matched` and `error:limit` events are kept
with the annotations `chauffeurTriaged = true` and `chauffeurOutcome = "skip"`,
so an issue event with no body is never denied by the triage rule.

The plugin maps `deny` to `ctx.drop()` (wire `drop`), and `allow` or `ask`
to a bounded annotation. A timeout, a busy hook, a decode error or a stalled
call keeps the event with a named reason: event hooks never drop on failure.
Wire `drop` carries no reason, so sourcefed records `plugin-drop:<plugin>`.

Files: none in this repo; the triage rule and stall plugin belong to
[chauffeur#92][chauffeur92].

**Verified by** chauffeur#92's CLI harness and stall callback judging the same
fixture through one engine, and its CI running the empty-body and Dependabot
drops on real comments once this source lands.

## Decided

| Choice            | Decision                                                                                                                                                                                                                                                                                    | By         | When       |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ---------- |
| Port order        | [#56][rfc] places this port at P4, after P3.                                                                                                                                                                                                                                                | owner      | 2026-11-28 |
| Emit shape        | Real kinds and ids from `providers/github/src/issues/events.ts`: `item.matched:<repo>#<number>:<at>` for issues and `issue.comment:<repo>#<number>:<commentId>` for comments, so cutover delivers nothing twice; events carry `author`, `subject`, `summary`, `at`, and `body` on comments. | manager    | 2026-11-28 |
| `item.unmatched`  | Deferred. P4's poll reads issues updated since its `updated_at` cursor, so it cannot see a matching issue leave; a full match set in `ctx.state` waits on the tack Source SDK contract.                                                                                                     | supervisor | 2026-11-28 |
| `error:limit`     | Carried over. When more than 1,000 issues match, P4 emits `kind = "error"`, `id = "error:limit:<at>"` with the summary and body from `providers/github/src/issues/events.ts:93`, so the pause signal survives cutover.                                                                      | supervisor | 2026-11-28 |
| Webhook delivery  | Deferred. The published TS provider also delivers a new issue comment from a verified `issue_comment` webhook (`providers/github/src/issues/webhook.ts`); P4 polls only until a webhook source slice defines the grant and need.                                                            | supervisor | 2026-11-28 |
| Cursor bound      | Bound `ctx.state.cursor` at sourcefed's `MAX_POSITION_LEN`, through the `MAX_POSITION_LEN` constant in `sources/github-issues/plugin.luau`.                                                                                                                                                 | supervisor | 2026-11-28 |
| Barn path         | The table runs in a barn stall at rev `95065f654e109de8153cf97643047be438f485b0`; sourcefed never launches barn and passes no names to the loader.                                                                                                                                          | owner      | 2026-11-28 |
| Triage verdicts   | chauffeur#92's `triage`: deny an empty body and a known bot, ask a missing or unlisted `[bot]` author, allow a person with a body. Deny drops; allow and ask annotate and keep.                                                                                                             | supervisor | 2026-11-28 |
| Event hook errors | Timeout, busy, decode error or stalled call keeps the event with a named reason; deny-on-failure belongs to tool hooks.                                                                                                                                                                     | supervisor | 2026-11-28 |

This is an untested local draft. barn#74 landed hook-table decoding, not a
source fixture harness, and sourcefed CI runs no Luau. The host-shape comments
in `sources/github-issues/plugin.luau` are recorded assumptions, not a merged
host contract. Executable proof waits on the tack Source SDK slice.

## End to end

Proof location follows the Source SDK decision (tack#148 Q6). The comment
proof uses the flow's real pieces: barn and tack are pinned by rev, sourcefed
supplies the Luau table and the framed client, and chauffeur supplies the stall
and its triage rule. Once the tack Source SDK lands, a real comment with an
empty body and a Dependabot comment
are dropped with their ids seen; a person's comment is annotated with
`chauffeurOutcome = allow` and delivered through the TS bridge to an agent
session; a missing or unlisted `[bot]` author is annotated for review. A
broken hook keeps the event with a named reason. The CLI harness judges the
same fixture and the verdicts agree. A poll with more than 1,000 matching
issues emits `error:limit` and the pause signal reaches the agent instead of
matching events.

P4 has no executable proof until the tack Source SDK slice lands. Its proofs
then run in CI; no test, mutant or process-handling run happens on the host,
and no new dependency is added without the owner's approval.

[p3]: p3-framed-client.md
[barn72]: https://github.com/wrkhse/barn/issues/72
[barn74]: https://github.com/wrkhse/barn/issues/74
[barn83]: https://github.com/wrkhse/barn/issues/83
[chauffeur92]: https://github.com/wrkhse/chauffeur/issues/92
[rfc]: https://github.com/wrkhse/sourcefed/issues/56
