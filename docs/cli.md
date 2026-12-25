# CLI reference

Tabsmith is a standalone CLI backed by a local bridge daemon (`tabsmith daemon`, managed on macOS via `tabsmith service`). Every command prints clean output to stdout and errors to stderr, exiting `1` on failure. Pass `--json` for structured JSON output and `--verbose` for bridge diagnostics on stderr.

```bash
tabsmith doctor
T=$(tabsmith open https://example.com --id)
tabsmith snapshot --tab "$T"
tabsmith pointer --tab "$T" --ref e3 --click --observe snapshot
tabsmith snapshot --tab "$T" --diff
tabsmith pointer --tab "$T" --ref e5 --text "hello" --replace
tabsmith eval --tab "$T" "document.title"
tabsmith scroll down --amount 600 --tab "$T"
tabsmith dialog --accept --tab "$T"
tabsmith console --level error --tab "$T"
tabsmith network --failed --type Fetch,XHR --tab "$T"
tabsmith network --body <requestId> --tab "$T"
tabsmith text --selector main --tab "$T"
tabsmith navigate https://example.com --tab "$T"
tabsmith navigate --back --tab "$T"
tabsmith viewport --width 390 --height 844 --dpr 3 --mobile --tab "$T"
tabsmith screenshot --annotate --out shot.png --tab "$T"
tabsmith close --tab "$T"
```

## Commands

| Command | Purpose |
| --- | --- |
| `daemon` | Run the local bridge daemon on `127.0.0.1:47389` |
| `service [install\|start\|stop\|restart\|uninstall\|status]` | Manage the macOS launchd daemon |
| `doctor` | Check binary freshness, launchd state, plist validity, daemon, and extension health, per browser when several are paired |
| `update [--check] [--version X.Y.Z] [--force] [--no-restart]` | Install the latest release, or the one named by `--version`, then restart the launchd daemon and reload the extension in connected browsers. `--check` only looks. `--force` reinstalls, or replaces a source checkout |
| `status` | Bridge and extension state, loaded vs on-disk version, recent activity, per browser when several are paired |
| `pair [--name name]` | Generate a one-time pairing code and wait for that pairing. `--name` names the browser |
| `browsers` | List every paired browser: name, connected or not, loaded version, and browser |
| `browsers remove <name>` | Unpair one browser. The others stay paired and connected |
| `tabs [--agent] [--filter s] [--limit n]` | List open tabs with ids, groups, active marker, and `[yours]`/`[agent]` tags |
| `open <url...> [--active] [--keep-open] [--id]` | Open URL(s) in background agent tabs (`--id` prints tab IDs only) |
| `close [--tab n \| --tabs n,m \| --all] [--force]` | Close one tab, several tabs, or agent tabs (see [who can use which tab](#who-can-use-which-tab)) |
| `group [--tab n]` | Move a tab into the `Tabsmith` tab group |
| `activate [--tab n]` | Bring a tab and its Chrome window to the foreground |
| `snapshot [--scope css] [--filter s] [--limit n] [--diff] [--ax] [--boxes]` | Interactive elements, incremental `--diff`, or CDP accessibility tree (`--ax`) |
| `text [--selector css] [--max-chars n]` | Visible page text across light DOM, shadow DOM, and same-origin iframes |
| `eval <expr> [--out file]` | Evaluate JavaScript in page context (optional `0600` file output) |
| `pointer (--ref e1 \| --selector css \| --target s \| --x n --y n)` | Move, click, right/middle-click, modifier-click, drag (`--drag-to`), type (`--replace`, `--keystrokes`), select `<select>`, handle inline `--dialog`, or `--observe` |
| `scroll [up\|down\|left\|right\|top\|bottom] [--amount n] [--wheel] [--into-view]` | Instant scroll of viewport or element, or CDP `mouseWheel` events |
| `key <chord> [--repeat n]` | Press named keys or chords (`Enter`, `ArrowDown`, `Meta+A`, `Meta+Shift+Z`) |
| `dialog [--accept \| --dismiss] [--prompt s] [--policy p]` | Inspect or handle an open JS dialog, or set a persistent per-tab policy |
| `console [--level l] [--filter s] [--limit n] [--clear]` | Read buffered console logs, exceptions, and browser log entries |
| `network [--failed] [--status-min n] [--type t] [--url s] [--body id] [--clear]` | Read buffered network requests or fetch a response body (`--body`) |
| `upload <file...> [--ref e1 \| --selector css]` | Attach allow-listed local files to a file input |
| `batch (--steps json \| --file path\|-)` | Run up to 50 ordered steps (`click`, `hover`, `type`, `key`, `scroll`, `waitFor`, `navigate`, `snapshot`, `eval`) in one round trip |
| `fill (--fields json \| target=value...) [--submit [target]]` | Fill multiple form fields (including native `<select>`) and optionally submit |
| `copy (--ref e1 \| --selector css) --out <file\|->` | Write a raw element value to a mode `0600` file (or stdout with `--out -`) |
| `navigate (<url> \| --back \| --forward \| --reload)` | Load a URL or navigate history with settle, `--wait-*`, `--dialog`, and `--observe` |
| `screenshot [--annotate] [--full-page] [--ref e1 \| --selector css] [--format png\|jpeg\|webp] [--quality n] [--out file\|-]` | Capture tab(s) as image with viewport/DPR metadata |
| `viewport [--width n --height n] [--dpr n] [--mobile] [--color-scheme dark\|light\|none] [--reset]` | Emulate viewport size, DPR, mobile mode, or color scheme |
| `extension <reload\|path>` | Reload the extension service worker or print its unpacked path |

## Several browsers

One daemon keeps several browsers and Chrome profiles connected. Each one has a name of 1 to 32 lowercase letters, digits, or hyphens.

```bash
tabsmith pair --name personal
tabsmith browsers
tabsmith tabs --browser personal
export TABSMITH_BROWSER=personal
tabsmith tabs
tabsmith browsers remove personal
```

- `--browser <name>` works on every command that talks to a browser. `TABSMITH_BROWSER` sets the default, and the flag wins. An unknown name exits `1` and lists the paired names.
- With no name and one browser connected, that one is used. With more than one connected, the call fails and lists the names.
- With several browsers paired, a call with `--tab` or `--tabs` needs `--browser` or `TABSMITH_BROWSER`, even when only one browser is connected. Two browsers can use the same tab id.
- `status` exits `0` when at least one of the browsers it shows is connected. `doctor` fails when any of them is stale or not connected. Add `--browser <name>` to check just one.
- `extension reload` reloads one browser and waits for that one to come back.
- `pair`, `browsers`, and `browsers remove` do not use `--browser`. `TABSMITH_BROWSER` is read by the CLI only, never by the daemon.

## Parallel agents, sessions, and focus

- Pass the same `--session <id>` on every call (or set `TABSMITH_SESSION`) so parallel agents keep to their own tabs.
- `open` opens tabs in the background (`active: false`) inside a single yellow `Tabsmith` group per window so agent work never steals your focus.
- Actions on the same tab run sequentially in a per-tab queue; actions on different tabs run concurrently.
- Background tabs receive CDP focus emulation (`Emulation.setFocusEmulationEnabled`), so clicks, typing, scrolling, snapshots, `eval`, and screenshots work without switching the active tab.
- Only actions touching the OS clipboard need temporary tab activation (`--clipboard`), serialized under a global clipboard lock. Prefer `copy --out <file>` to read element values without touching the clipboard.
- Attached debugger sessions detach automatically after 60s of inactivity (swept by MV3 alarm even across service-worker sleep).

### Who can use which tab

A tab opened with `--session a` belongs to session `a`, and so does every tab that its page opens, whichever tab is active at that moment.

```bash
T=$(tabsmith open https://example.com --session a --id)
tabsmith text --tab "$T" --session a
tabsmith text --tab "$T" --session b
```

The last call fails with `tab 12 belongs to another session; open a new tab or use one of your own`.

- Every command that takes `--tab` or `--tabs` is refused on another session's tab. A call with no session is refused on every session's tab.
- Without `--tab`, a session that never opened a tab falls back to the active tab. That is refused too when the active tab belongs to another session.
- Tabs that no session owns, such as your own tabs and tabs opened without `--session`, work for every call.
- `tabs --session b` leaves out tabs that other sessions own. `tabs` with no session lists every tab.
- `snapshot`, `text`, `console`, `network`, and `screenshot` with `--tabs` report the error for the refused tab and still return the others.
- `close --tabs` closes nothing if one of the tabs belongs to another session. `--force` does not change that.
- `close --all` with a session closes that session's tabs, with or without `--force`. With no session it closes agent tabs that no session owns, except those opened with `--keep-open`. `close --all --force` with no session closes every agent tab, including tabs that sessions own.

## What you see in the tab

While an agent works in a tab, Tabsmith draws two things over the page:

- **A blue glow around the edge.** An agent is working in this tab.
- **A blue pointer.** It moves to the place where the agent clicks, hovers, drags, types, or uses `key` or `scroll` on an element. A click also draws a ring. If the agent passed `--session <id>`, a small tag next to the pointer shows that name.

The agent does not see any of this. `snapshot`, `text`, `--ax` and `screenshot` leave it out, and clicks go through it to the page. Actions do not wait for the pointer, so a click can land a moment before the pointer arrives. Nothing is drawn while a tab is in the background or its window is minimized. When the tab is back on screen within 20 seconds of the last command, the glow appears and the pointer goes straight to the last place the agent used.

Tabsmith cannot tell when another window covers the browser completely. Some systems slow down drawing in a covered window, and a click there can then take up to a second longer.

Pointer and glow fade out 20 seconds after the last command and come back with the next one. They are also removed when the debugger detaches. With "reduce motion" set in the operating system, the pointer jumps to its place and the ring does not grow.
