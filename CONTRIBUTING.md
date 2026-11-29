# Contributing

1. Install Node.js 22+ and a compatible OpenCode release.
2. Run `npm install`.
3. Run `npm run check` before opening a pull request.
4. Keep source-specific behavior inside its source directory.
5. Do not commit `.env`, `.state`, credentials, or real workspace identifiers.

Changes that affect webhook payloads or monitor persistence should include focused
regression tests.

## One-time local setup

Enable this repository's pre-commit hook once per checkout:

```sh
git config core.hooksPath .githooks
```

On each commit the hook formats only staged files: rustfmt on staged .rs paths (the Rust workspace lives under rust/) and tidy v2.0.0 on the other staged files using the repository's tidy config, then re-stages them. tidy skips file types it does not recognize. A recognized file it cannot parse, a partially staged file, or a tidy download/checksum/platform failure stops the commit with a named reason. It runs no clippy, compile or tests. The tidy pins are plain data in .github/tidy.env; the binary is verified by SHA-256 on first use and the cached archive is verified on every run at `~/.cache/wrkhse/tidy-<sha>/`. CI runs the hook selftest on Ubuntu and macOS on pull requests that change hook paths, on pushes to main, daily on main, and on demand.

## Monitors and transports

The abstract `Monitor` consolidates transport fallback and recovery and composes whichever
generic `PollMonitor` and `WebhookMonitor` transports a source exposes as class attributes.
Each provider is its own package (`@sourcefed/provider-{jira,github,slack,yab,schedule,timer,core-follow}`) with monitor and
event modules; the built-in registry (`SOURCE_MAP`) is composed by the daemon, which imports
the provider packages directly. Jira exposes only polling; GitHub and Slack expose both. Do
not add source-specific transport branches to tools, scheduling, or the daemon.

## Manual review procedure for fork PRs

Fork pull requests cannot be reviewed in CI: the review job has no reviewer secrets for a fork, so the required `review` context fails by name with `review blocked: pull request from a fork; no secrets for the reviewer`. A fork PR must not be merged by bypassing that check.

To review one, an authorized maintainer mirrors the fork head into this repository and reviews the mirror:

1. Fetch the fork head into a branch here: `git fetch origin pull/<number>/head:fork-review-<number>` and `git push origin fork-review-<number>`.
2. Open a pull request from `fork-review-<number>` to `main`. The required checks, including the review bot, run there with secrets and post the verdict.
3. The maintainer follows that posted verdict. If it says `FIX FIRST`, fix the mirror branch and re-review; if it says `MERGE AS IS`, merge the mirror PR.
4. Close the original fork PR as superseded by the mirror PR. Record the mirror PR number in the fork PR so the review is auditable.

This path is a human decision tracked in wrkhse/workhorse#103; do not change the workflow's fork behaviour without an owner decision.
