# Guidelines

This repository applies the Superaligned guideline catalog from `~/repos/guidelines`.

## Enforcement

| Concern | Rule | Check |
| --- | --- | --- |
| Formatting and lint | `GEN-CS-011`, `GEN-CS-021`, `GEN-CS-022` | `biome check .` across TS, JS, MJS, and JSON with block statements and unused checks |
| Zero comments | `GEN-CS-001` | `ast-grep scan -c .ast-grep/sgconfig.yml --no-ignore hidden` plus `scripts/guards.ts` |
| Editor defaults | `GEN-CS-011`, `GEN-CS-020` | `.editorconfig` (LF, UTF-8, 2-space indent, tab_width 4, trailing newline) |
| Strict types | `GEN-EP-002` | `tsc --noEmit` with the full strict profile |
| ESM with explicit extensions | `GEN-EP-003` | TypeScript `NodeNext` plus `.ts` specifiers |
| Loopback-only bridge | local invariant | `scripts/guards.ts` |
| CLI stdout ownership | local invariant | `scripts/guards.ts` blocks `console.log` in all non-CLI `src/` files |
| Dependencies boundary | `GEN-TS-001` | `scripts/guards.ts` refuses MCP SDK and third-party schema libraries (`zod`, `ajv`, `joi`, `yup`, `valibot`) |
| Unsafe type patterns | `GEN-TS-003` | `scripts/guards.ts` and Biome refuse `any`, forced casts, non-null assertions, empty catches across `src/`, `scripts/`, `test/`, and `extension/` |
| Numeric ceilings | `GEN-EP-006`, `GEN-EP-019` | `scripts/guards.ts`: 600 non-blank source lines, 600 non-blank extension lines, 2 runtime dependencies |
| Supply-chain hardening | `GEN-EP-025`, `GEN-EP-026` | `scripts/guards.ts` refuses install lifecycle scripts and checks `bunfig.toml` `minimumReleaseAge = 604800` |
| CLI command surface | `GEN-EP-012` | `scripts/guards.ts` requires every documented CLI command in `src/cli.ts` |
| MV3 extension & brand | `WEB-EXT-001`, `WEB-EXT-002`, `WEB-EXT-008`, `WEB-EXT-015` | `scripts/guards.ts` checks MV3 service worker, icon files on disk, `tabs` permission, and branding; ephemeral tab ownership uses `chrome.storage.session` |
| Version sync | local invariant | `scripts/guards.ts` keeps `package.json` and the manifest `version`/`version_name` in step |
| Tests | `GEN-CS-013`, `GEN-EP-009` | `bun test` plus `bun run e2e:chrome` against real Chrome |

## Debt

`GEN-TS-002` is partially applied. `src/channel.ts` exposes an Effect surface with a tagged `ChannelError`, and `asPromiseChannel` is the single adapter used by the CLI and tests. The owner/proxy internals and the bridge request lifecycle are still promise-based. Exit condition: move the bridge pending requests, timers, and heartbeat to `Scope` and `Deferred`, then delete the promise adapter.

## Ceilings

- Source file: 600 non-blank lines
- Extension file: 600 non-blank lines
- Runtime dependencies: 2

Raise a ceiling in `AGENTS.md` and this file in the same change that needs it.
