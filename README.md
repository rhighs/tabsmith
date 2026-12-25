<p align="center">
  <img alt="Tabsmith" src="assets/logo.png" width="148">
</p>

<p align="center">
  <b>Tabsmith</b><br>
  Fast, parallel CLI and Chrome extension for your signed-in browser.<br>
  Real tabs, cookies, and sessions over Chrome DevTools Protocol, bound to <code>127.0.0.1</code>.
</p>

<p align="center">
  <a href="docs/quickstart.md">Quickstart</a> |
  <a href="docs/cli.md">CLI reference</a> |
  <a href="docs/security.md">Security</a> |
  <a href="docs/development.md">Development</a> |
  <a href="CONTRIBUTING.md">Contributing</a> |
  <a href="RELEASING.md">Releasing</a> |
  <a href="CHANGELOG.md">Changelog</a>
</p>

<p align="center">
  <sub>Works with any coding agent that has a shell</sub><br>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logos/works-with-dark.svg">
    <img alt="Works with Claude Code, Codex, OpenCode, OpenClaw, OMP, Cursor, Gemini CLI, Copilot CLI, Kiro CLI, Amp, Cline CLI, Devin CLI, and Claude Desktop" src="assets/logos/works-with-light.svg" width="100%">
  </picture>
</p>

## Install

macOS and Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/rhighs/tabsmith/main/install.sh | sh
```

Start the local background bridge daemon (macOS):

```sh
export PATH="$HOME/.local/bin:$PATH"
tabsmith service install
```

Load the unpacked extension in Chrome (`chrome://extensions` > **Developer mode** > **Load unpacked**) from the directory printed by `tabsmith extension-path`, open the **Tabsmith Browser Bridge** popup, click **Connect to Tabsmith**, approve on the local page, and verify with `tabsmith doctor`.

Update later with `tabsmith update`, or look first with `tabsmith update --check`. The command arrived in 0.5.0, so on an older version run the install command again.

Building from source: `git clone https://github.com/rhighs/tabsmith.git && cd tabsmith && ./scripts/install.sh`.

## Agent setup prompt

Paste this into any agent with a shell:

```text
Install and set up Tabsmith so you can drive my signed-in Chrome browser locally from the CLI:

1. Run `curl -fsSL https://raw.githubusercontent.com/rhighs/tabsmith/main/install.sh | sh` and make sure `~/.local/bin` is on `PATH`.
2. On macOS, run `tabsmith service install` to keep the local bridge daemon running under launchd (on Linux, run `tabsmith daemon`).
3. Run `tabsmith extension-path` and guide me to load that folder unpacked in `chrome://extensions` and click Connect to Tabsmith in the popup.
4. Verify with `tabsmith doctor` and report the daemon, bridge port, and extension version.
```

## Features

- **Real browser profile, zero MCP bloat:** One lightweight CLI and local bridge daemon talking to your signed-in Chrome profile over `chrome.debugger` with real cookies, sessions, and CDP input events.
- **Safe parallel background tabs:** Opens agent tabs in the background inside a single yellow `Tabsmith` group per window, isolates parallel CLI agents with `--session <id>` / `TABSMITH_SESSION`, tracks popup/`target="_blank"` tabs, and runs per-tab queues with CDP focus emulation.
- **Several browsers at once:** One daemon keeps several browsers and Chrome profiles connected, each with its own name and token. `tabsmith browsers` lists them, and `--browser <name>` or `TABSMITH_BROWSER` picks one. With several paired, a call with a tab id needs a name. Tested on Linux with Chromium 161, Brave 159, and Edge 159. Arc is not tested yet.
- **Compact snapshots, diffs, and AXTree:** Captures interactive elements across ARIA roles, open shadow roots, and same-origin iframes with stable refs (`e1`, `e2`), incremental `--diff` deltas, full CDP accessibility trees (`--ax`), cross-origin iframe bounds, and WebMCP tool discovery.
- **Precise, fast actuation:** Instant clicks, right/middle-click, modifier chords, drag-and-drop, sticky-header occlusion recovery, per-character `--keystrokes` mode, CDP wheel scrolling, `fill`, `batch` (up to 50 steps), `eval`, `viewport` emulation, and non-hanging JS dialog policies.
- **You can see the agent:** A glow marks the tab an agent is working in, and a pointer with its session name shows where it clicks and types. The agent's own snapshots and screenshots leave both out.
- **DevTools-grade diagnostics:** Buffers console logs (with object previews and browser `Log.enable` entries) and network requests with on-demand `--body <requestId>` inspection, plus DPR-aware, annotated, cropped, or full-page screenshots.
- **Local-only security and secret redaction:** Binds the bridge (`127.0.0.1:47389`) to loopback only, pins the extension origin, stores tokens and `copy` outputs with mode `0600`, redacts provider tokens and URL secrets without mangling git SHAs, and allowlists local upload paths via `realpath`.

Any process running as your OS user can reach `127.0.0.1:47389` and read `~/.local/share/tabsmith`. Connect only a Chrome profile you are willing to expose to local agents, and use **Disconnect**, **Close all** (agent tabs), or **Unpair** in the extension popup at any time. See [docs/security.md](docs/security.md).

## Quickstart

```bash
tabsmith doctor
T=$(tabsmith open https://example.com --id)
tabsmith snapshot --tab "$T"
tabsmith pointer --tab "$T" --ref e1 --click --observe snapshot
tabsmith snapshot --tab "$T" --diff
tabsmith console --tab "$T" --level error
tabsmith network --tab "$T" --failed
tabsmith close --tab "$T"
```

Multi-tab reads, JS evaluation, and form fills:

```bash
tabsmith fill --tab "$T" "App Name=Tabsmith" "#country=Germany" --submit Save --observe text
tabsmith eval --tab "$T" "document.title"
tabsmith screenshot --tab "$T" --annotate --out shot.png
```

Full command reference: [docs/cli.md](docs/cli.md).

MIT licensed. See [LICENSE](LICENSE).
