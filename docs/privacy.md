# Privacy Policy

Tabsmith Browser Bridge connects your browser to the local Tabsmith daemon running on `127.0.0.1` on your own machine.

## Data collected and transmitted

- **No remote servers.** The extension does not send browsing history, page content, cookies, tokens, or telemetry to any external server.
- **Local loopback only.** All extension traffic goes over `ws://127.0.0.1` to the local daemon you explicitly pair with.
- **Local storage.** The extension stores only your local pairing token, browser name, random install ID, pause state, and bridge port in `chrome.storage.local`, plus ephemeral agent tab ownership in `chrome.storage.session`.

## Permissions used

- `tabs` and `tabGroups`: list, open, activate, group, and close tabs requested by your local CLI commands.
- `debugger`: drive pages through Chrome DevTools Protocol (DOM snapshots, screenshots, real mouse/key input, console and network inspection) only while connected and paired.
- `webNavigation`: associate newly opened child tabs with the agent session that triggered them.
- `storage` and `alarms`: persist pairing state locally and reconnect to the local daemon after service worker sleep.

## Revoking access

Open the extension popup and click **Disconnect** to pause access or **Unpair** to delete the local token and disconnect. Uninstalling the extension removes all stored extension data.

## Contact

Report privacy or security issues via [SECURITY.md](../SECURITY.md) or https://github.com/rhighs/tabsmith/issues.
