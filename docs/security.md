# How it works and security

```mermaid
flowchart LR
  A[Agent or shell] -->|tabsmith CLI /rpc| B[tabsmith daemon]
  B -->|WebSocket + token| C[Tabsmith Browser Bridge]
  C -->|chrome.debugger / CDP| D[Your Chrome profile]
```

The extension runs beside your normal Chrome profile. The tabs it opens join a
grey `Tabsmith` group in the background so you can see what agents are doing
without losing focus. Clicks and typing go through CDP input events, not
`element.click()`.

One local daemon (`tabsmith daemon`) owns the WebSocket bridge on
`127.0.0.1:47389` and writes a mode `0600` owner record with a random control
token. CLI commands send their requests to it over `/rpc`.

The daemon keeps several browsers and Chrome profiles connected at once. Each
paired browser has its own name, token, socket, and pending requests, so
pairing, closing, or unpairing one leaves the others alone.

## Which browser gets a request

- A named browser is used, or the call fails and says why. An unknown name fails
  and lists the paired names.
- With no name and one browser connected, that one is used.
- With no name and more than one connected, the call fails and lists the names.
- With no name and more than one paired, a call that carries a tab id fails, even
  when only one browser is connected. Two browsers can use the same tab id.
- A request stays with the browser it started on. A read that is retried after a
  reconnect waits for that browser and never runs in another one.

A browser is named when it pairs. The approval page has a name field, filled in
with the product name, such as `chrome`, then `chrome-2`. A name is 1 to 32
lowercase letters, digits or hyphens and starts with a letter or digit. A name
that breaks this rule or that another paired browser holds is refused: the page
says why and the request stays open. Pairing the same browser profile again
suggests its current name and replaces its token. The popup shows the name.

The daemon recognizes a profile by a random install id that the extension keeps
in `chrome.storage.local`. Unpairing does not change this id.

A request is sent only to an extension build that says it supports the method.
Otherwise the call fails with a hint to reload the extension, and `status` and
`doctor` report the build as stale. `extension reload` is always sent.

## Security

- The bridge binds `127.0.0.1` only.
- The WebSocket upgrade requires an allow-listed `chrome-extension://<id>` origin (`EXTENSION_ORIGINS`: the unpacked manifest-key ID plus fixed store IDs).
- Each paired browser has its own random token, sent in the first message and
  compared in constant time with `timingSafeEqual`. Tokens are not shown in
  status or logs.
- Unpairing a browser deletes its token, closes its socket, and fails its pending
  requests. The other browsers stay paired.
- The owner record, token store, `eval --out`, and `copy --out` outputs are
  written atomically with mode `0600` on macOS and Linux. On Windows, keep
  `TABSMITH_DATA_DIR` inside your user profile directory so NTFS user-folder
  ACLs restrict access.
- Password inputs are omitted from snapshots and refused by `copy`. Provider
  tokens, JWTs, URL auth parameters, and high-entropy secrets are redacted by
  default across snapshots, page text, eval output, dialogs, console logs, and
  network output unless `--reveal` is passed.
- A tab that a session opened is refused to other sessions and to calls with no
  session: reading, acting, navigating, activating, grouping, and closing. The
  error names the tab id only, not the other session or what is in the tab. See
  [who can use which tab](cli.md#who-can-use-which-tab). The popup and your own
  clicks still reach every tab.
- The `webNavigation` permission tells the extension which tab opened a new tab,
  so the new tab goes to the right session. It is used for nothing else.
- Tab ownership survives a service worker restart. Reloading the extension or
  restarting the browser clears it, and tabs that stay open then belong to no
  session.
- `tabsmith update` downloads from this repository's GitHub releases over HTTPS,
  only when you run it, and installs nothing unless the SHA-256 digest matches.
  The digest comes from the same release, so it catches a damaged download, not a
  compromised GitHub account.
- The compiled binary ignores `.env` and `bunfig.toml` in the folder it runs
  from, so an untrusted folder cannot run code through it or change its settings.
- Local file uploads (`tabsmith upload`) validate every path via `realpath`
  against `TABSMITH_UPLOAD_DIRS` (defaulting to `~/.local/share/tabsmith/uploads`,
  `~/Downloads`, and the current working directory when not `/` or `$HOME`).
- In the popup, **Disconnect** detaches every tab and stays disconnected until
  you click **Connect**. **Close all** closes the agent tabs. **Unpair** asks
  once, then removes this browser from the daemon, clears its token, and detaches
  every tab. If the daemon does not answer within 2 seconds, the extension still
  clears its token and shows the `tabsmith browsers remove <name>` command to run
  later.

Session names are not secrets. They keep cooperating agents out of each other's
tabs, but any local process that can call the daemon can use any session name,
list every tab by leaving the session out, or run `close --all --force`.

Same-user malware can still read the token file. This is not a sandbox. Connect
only the browser profile you are willing to expose to local agents, and
disconnect when you are done.

## Not yet implemented

Per-origin consent prompts, origin allowlists, download inspection controls, and
a published Chrome Web Store listing.
