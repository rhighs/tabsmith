# How it works and security

```mermaid
flowchart LR
  A[Agent or shell] -->|tabsmith CLI /rpc| B[tabsmith daemon]
  B -->|WebSocket + token| C[Tabsmith Browser Bridge]
  C -->|chrome.debugger / CDP| D[Your Chrome profile]
```

The extension runs beside your normal Chrome profile. The tabs it opens join a
yellow `Tabsmith` group in the background so you can see what agents are doing
without losing focus. Clicks and typing go through CDP input events, not
`element.click()`.

One lightweight local daemon (`tabsmith daemon`) owns the WebSocket bridge on
`127.0.0.1:47389` and writes a mode `0600` owner record with a random control
token. CLI invocations proxy directly to the daemon over `/rpc` without fighting
over the port or stealing ownership.

## Security

- The bridge binds `127.0.0.1` only.
- The WebSocket upgrade requires the exact `chrome-extension://<id>` origin.
- Pairing uses a random token in the first message, compared in constant time
  with `timingSafeEqual`.
- The owner record, token store, `eval --out`, and `copy --out` outputs are
  written atomically with mode `0600`.
- Password inputs are omitted from snapshots and refused by `copy`. Provider
  tokens, JWTs, URL auth parameters, and high-entropy secrets are redacted by
  default across snapshots, page text, eval output, dialogs, console logs, and
  network output unless `--reveal` is passed.
- Local file uploads (`tabsmith upload`) validate every path via `realpath`
  against `TABSMITH_UPLOAD_DIRS` (defaulting to `~/.local/share/tabsmith/uploads`,
  `~/Downloads`, and the current working directory when not `/` or `$HOME`).
- The extension popup has **Disconnect** (pauses reconnect and detaches all
  debugger sessions), per-tab and **Close all** controls for agent tabs, and
  **Unpair** (with inline confirmation; clears pairing credential and detaches
  all tabs).

Same-user malware can still read the token file. This is not a sandbox. Connect
only the browser profile you are willing to expose to local agents, and
disconnect when you are done.

## Not yet implemented

Per-origin consent prompts, origin allowlists, download inspection controls, and
a published Chrome Web Store listing.
