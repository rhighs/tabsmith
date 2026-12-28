# Quickstart

## Install

Install the latest release on macOS or Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/rhighs/tabsmith/main/install.sh | sh
```

Install the latest release on Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/rhighs/tabsmith/main/install.ps1 | iex
```

The installers download the platform archive and `checksums.txt`, verify the SHA-256 digest, install the binary to `~/.local/bin/tabsmith` (`%USERPROFILE%\.local\bin\tabsmith.exe` on Windows), and copy the unpacked extension to `~/.local/share/tabsmith/extension`. Set `TABSMITH_VERSION=vX.Y.Z` to pin a specific tag, or `TABSMITH_INSTALL_DIR` and `TABSMITH_DATA_DIR` to override the destinations.

From source:

```bash
git clone https://github.com/rhighs/tabsmith.git && cd tabsmith
./scripts/install.sh
```

This compiles the binary, symlinks `~/.local/bin/tabsmith` to `dist/tabsmith`, and links `extension/` into `~/.local/share/tabsmith/extension`. Run `bun run src/cli.ts --help` to invoke the source checkout directly.

## Update

```bash
tabsmith update --check
tabsmith update
```

`update` downloads the latest release, verifies its SHA-256 digest, checks that the new binary starts and reports the expected version, and only then replaces the binary (renaming the running `.exe` aside first on Windows) and the extension folder. It then restarts the managed service and reloads the extension in every connected browser, so run it when no agent is working, or pass `--no-restart` and do both later. If the daemon is running outside `tabsmith service`, it prints the pid to stop.

The command arrived in 0.5.0. On an older version, run the install command again.

A source checkout updates with `git pull && ./scripts/install.sh`. `tabsmith update --force` replaces its links with the release and leaves the checkout alone.

## Keep the bridge running

Install and manage the local bridge daemon on macOS (launchd), Linux (systemd user service), or Windows (headless Task Scheduler logon task):

```bash
tabsmith service install
tabsmith service status
tabsmith service restart
tabsmith service stop
tabsmith service uninstall
```

Any `TABSMITH_*` environment variables set at install time are saved with the service. On macOS, logs go to `~/Library/Logs/tabsmith.{stdout,stderr}.log`. On Linux, view logs with `journalctl --user -u tabsmith.service`.

## Load the extension

Until the Chrome Web Store listing is published:

1. Open `chrome://extensions` in Chrome.
2. Enable **Developer mode**.
3. Click **Load unpacked**.
4. Select the directory printed by `tabsmith extension-path`.

The extension ID is pinned by the manifest key: `moobnapcoklddmjmhbgpmpibpmjfimdd`.

## Pair and verify

Open the Tabsmith popup in Chrome and click **Connect**. A page opens on `127.0.0.1`. Name the browser there and click **Allow**.

To pair with a code instead, run this and type the code into the popup under **Use a pairing code**:

```bash
tabsmith pair
```

Verify the full setup:

```bash
tabsmith doctor
```

## Pair a second browser or profile

Load the extension in the second Chrome profile or browser as above. Then ask for a code with a name, and paste it into the popup there:

```bash
tabsmith pair --name personal
tabsmith browsers
```

The first browser stays paired. Pick one with `--browser personal`, or set `TABSMITH_BROWSER=personal` for a whole shell. With several browsers paired, a call with a tab id needs one of the two:

```bash
T=$(tabsmith open https://example.com --browser personal --id)
tabsmith snapshot --tab "$T" --browser personal
```

`tabsmith browsers remove personal` unpairs it again.

Next, see [CLI reference](cli.md).
