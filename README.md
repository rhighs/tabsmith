<p align="center">
  <img alt="Tabsmith" src="assets/logo.png" width="112">
</p>

<p align="center">
  <b>Tabsmith</b><br>
  Lets coding agents use your real, signed-in Chrome from the command line.
</p>

<p align="center">
  <a href="docs/quickstart.md">Quickstart</a> |
  <a href="docs/cli.md">CLI reference</a> |
  <a href="docs/security.md">Security</a> |
  <a href="docs/privacy.md">Privacy</a> |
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

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/rhighs/tabsmith/main/install.ps1 | iex
```

Keep its local daemon running (macOS launchd, Linux systemd, or Windows logon task):

```sh
export PATH="$HOME/.local/bin:$PATH"
tabsmith service install
```

Then add the extension:

1. In `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and pick the folder that `tabsmith extension-path` prints.
2. Open the Tabsmith popup, click **Connect**, and allow it on the page that opens.
3. Run `tabsmith doctor` to check that everything is connected.

Update later with `tabsmith update`. To build from source, clone this repository and run `./scripts/install.sh`.

An agent can do all of this for you. Paste this into any agent with a shell:

```text
Install Tabsmith by following https://github.com/rhighs/tabsmith#install, tell me when to load the extension and click Connect, then check it with `tabsmith doctor`.
```

## What it does

- **Uses your own browser.** Same profile, cookies, and sign-ins, driven through `chrome.debugger` with real mouse and key events.
- **Stays out of your way.** Agents work in background tabs in one grey `Tabsmith` group per window. A click or a snapshot takes under 20 ms from shell to page and back, in background tabs too (Linux, Chromium 161).
- **Runs agents side by side.** `--session <id>` keeps each agent to its own tabs, and tabs that a page opens stay with the agent that caused them.
- **Handles several browsers.** One daemon keeps many browsers and profiles connected, each with its own name. Pick one with `--browser <name>`. Works with Chrome, Brave, Edge, Vivaldi, Opera, and Dia (tab groups are optional when a browser does not support them).
- **Reads pages compactly.** `snapshot` lists what can be clicked or filled, with short refs such as `e1`, through shadow DOM and same-origin frames. `--diff` prints only what changed.
- **Shows you the agent.** A black frame marks the tab an agent is working in, and a pointer with its session name shows where it clicks and types. Agents never see either.
- **Helps with debugging.** Console logs, network requests with bodies, annotated screenshots, and JavaScript dialogs that never block a command.
- **Stays local.** The daemon listens on `127.0.0.1` only, tokens are stored with mode `0600`, and secrets are redacted from output.

Any program running as your user can reach the daemon, so connect only a Chrome profile you are willing to expose to local agents. **Disconnect** and **Unpair** in the popup end access at any time. See [docs/security.md](docs/security.md).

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

Fill a form, run JavaScript, take a screenshot:

```bash
tabsmith fill --tab "$T" "App Name=Tabsmith" "#country=Germany" --submit Save --observe text
tabsmith eval --tab "$T" "document.title"
tabsmith screenshot --tab "$T" --annotate --out shot.png
```

Full command reference: [docs/cli.md](docs/cli.md).

I also work on [Superaligned](https://github.com/superaligned-to/superaligned), one memory for the coding agents you use. It's open source and runs on your own machine.

MIT licensed. See [LICENSE](LICENSE).
