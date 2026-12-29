# AGENTS.md

Tabsmith follows the Superaligned guideline catalog at `~/repos/guidelines`. Pull it before a change that touches standards:

```sh
git -C ~/repos/guidelines pull --ff-only
```

## Scopes adopted

- `general/code-style`
- `general/engineering-practices`
- `general/typescript`
- `general/web/chrome-extensions`
- `general/writing`
- `general/workflow`

Where a runtime-specific rule conflicts with a general one, the stricter rule wins. Cite rule IDs in review comments.

## Gate

```sh
bun run check
```

That runs Biome across TS/JS/JSON, the `ast-grep` zero-comment scan, the strict type check, the structural guards, and the test suite. The real-Chrome acceptance run is separate:

```sh
bun run e2e:chrome
```

Do not call a change done on a subset of the gate.

## Workflow choices

- Flakes (`GEN-WF-001`): rerun the failing test alone; record the test, date, and run. Never skip or retry it silently.
- Gate (`GEN-WF-002`): run the full gate on the merging commit.
- Branches (`GEN-WF-003`): work on `main` for single-theme changes; use a branch when a change spans multiple concerns.
- Reviews (`GEN-WF-004`): grade every finding as blocker, major, minor, or note.

## Repository rules

- Tabsmith is CLI-only (no MCP server, no `@modelcontextprotocol/sdk`, no `zod`).
- The bridge binds `127.0.0.1` only. Never add a wildcard bind.
- The bridge daemon runs under launchd (macOS), systemd (Linux), or Task Scheduler (Windows) via `tabsmith service` (`tabsmith daemon`). Do not document raw background jobs (`&`, `nohup`) as the way to keep it alive.
- Pairing is required. The extension origin is pinned. Do not add a URL-parameter bypass.
- Only CLI modules (`src/cli.ts`, `src/cli-commands.ts`, `src/cli-service.ts`, `src/cli-doctor.ts`, `src/cli-update.ts`) write human output to stdout. Runtime daemon logs go to stderr.
- Keep the runtime dependency count at or below 2. Raise the ceiling in this file and `scripts/guards.ts` when it changes.
- Keep source files at or below 600 non-blank lines and extension files at or below 600 non-blank lines (`GEN-EP-019`). Never strip blank lines to dodge the ceiling (`GEN-CS-024`).
- Zero comments in code and config files (`GEN-CS-001`), mechanically enforced by `.ast-grep/` and `scripts/guards.ts` (only `#!` shebangs are allowed). Move rationale into clear names, types, tests, or docs.
- Commit messages are one title line, with no body and no trailers such as `Co-Authored-By`. The commit hook refuses anything else.
- No package install lifecycle scripts (`GEN-EP-025`) and 7-day minimum release age in `bunfig.toml` (`GEN-EP-026`).
- MV3 extension invariants (`WEB-EXT-001`, `WEB-EXT-002`, `WEB-EXT-008`, `WEB-EXT-015`): `manifest_version: 3`, `background.service_worker`, declared icon assets on disk, `tabs` permission, and ephemeral tab-ownership state persisted in `chrome.storage.session`.
- Ephemeral tabs opened by an agent session default to background (`active: false`). Parallel CLI agents isolate tab ownership via `--session <id>` or `TABSMITH_SESSION`.
- The extension is `Tabsmith Browser Bridge`. Do not reintroduce old product names.
- Versions follow SemVer (`X.Y.Z`), held in `package.json` and mirrored into `extension/manifest.json` (`version` core + `version_name`). Prepare releases with `bun run release:prepare <version>`, update `CHANGELOG.md` with `git-cliff --tag v<version> -o CHANGELOG.md`, and publish with `bun run publish v<version>`. Never hand-edit versions or tags directly. See `RELEASING.md`.

## Known debt

- `GEN-TS-002`: first slice landed in `src/channel.ts`. The channel surface is Effect, `ChannelError` is tagged, and `asPromiseChannel` is the one adapter used by the CLI and tests. The owner/proxy internals and the bridge request lifecycle still use promises. Exit condition: move the bridge pending requests, timers, and heartbeat to `Scope` and `Deferred`, then delete the promise adapter.
