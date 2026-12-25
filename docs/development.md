# Development

```bash
bun run check
```

One gate runs Biome formatting and lint, the `ast-grep` zero-comment scan, strict TypeScript type checking, structural guards, and unit tests. Agents read [AGENTS.md](../AGENTS.md) first; contributors read [CONTRIBUTING.md](../CONTRIBUTING.md).

```bash
bun run e2e:chrome
```

The acceptance run loads the extension into a throwaway Chrome profile, pairs and names it on the local approval page, unpairs it from the popup, and exercises snapshots, pointer actions, form fills, batches, native JS dialogs, console and network telemetry, scrolling, native `<select>` controls, history navigation, everything a click can set off, parallel sessions, tab ownership across sessions, tab auto-close, the agent pointer, and recovery after a service restart and a service worker stop.

It starts Google Chrome from `/Applications` by default. Set `E2E_CHROME` to run another Chromium binary, `E2E_CHROME_ARGS` to add space-separated browser flags, and `E2E_PORT` to move the bridge off port 47389. Set `E2E_SHOTS` to a folder to keep the screenshots of the agent pointer.

```bash
bun run e2e:browsers
```

This run starts a real daemon and two throwaway profiles, and one agent works in each browser at the same time, all through the CLI. It checks that no agent can list, read, change, or close another agent's tab, also when both browsers have a tab with the same id, that calls without a name stop, and that every browser comes back after a daemon restart.

Set `E2E_BROWSERS` to a comma-separated list of browser binaries to run it across products. One binary is started twice. `E2E_CHROME_ARGS` applies here too, and `E2E_PORT` replaces the free port it picks. It passes on Linux with Chromium 161, Brave 159, and Edge 159. Arc is not tested yet.

The repository follows the Superaligned guideline catalog. The scopes, ceilings, and current debt are in [guidelines.md](guidelines.md).

## Versions and releasing

Tabsmith follows [Semantic Versioning](https://semver.org) (`X.Y.Z`). `package.json` holds the single product version, mirrored into `extension/manifest.json` (`version` holds the numeric `X.Y.Z` core required by Chrome; `version_name` holds the full SemVer string). The guards and release scripts fail on any drift.

[RELEASING.md](../RELEASING.md) has the steps.

## Chrome Web Store

```bash
bun run pack:extension
```

This writes `dist/tabsmith-browser-bridge-<version>.zip` from `extension/` without the manifest `key` so the Chrome Web Store can sign the package with its own key. Every release attaches this zip.

Upload only final releases. After the first upload, open the item's **Package** tab, click **View public key**, and place the key body in `extension/manifest.json` under `key`. Unpacked and store builds then share the store's ID; set `EXTENSION_ID` in `src/config.ts` to match so the bridge keeps one pinned origin.
