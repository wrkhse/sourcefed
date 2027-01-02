# Sourcefed in Blood: a preview

This branch holds a rewrite of [Sourcefed](https://github.com/wrkhse/sourcefed/tree/main) as a plugin for
[Tack](https://github.com/wrkhse/tack), written in [Blood](https://github.com/anomalyco/blood). The original is on `main`, and is
the one to use. This one is early, does less, and has no releases.

> **Do not install both.** Each installs a command called `sourcefed`, and both read your own sources from
> `~/.config/sourcefed/sources`, in different formats.

[What it does](sourcefed/README.md)

## Build and test

You need Blood 0.0.28, Python 3 and a C compiler: on macOS `xcode-select --install`, on Linux `clang`, `lld` and `musl-dev`.

```bash
./build.sh out    # fetches the Tack pinned in tack.sha256
./test.sh out
```

`test.sh` leaves out `sourcefed/tests/live`, which needs Bun and packages from npm, and `OUT` set to the full path of `out`.

The history before this branch comes from Tack's repository, up to v0.2.0.
