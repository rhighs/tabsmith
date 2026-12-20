# Security policy

## Reporting a vulnerability

Please do not open a public issue for a suspected vulnerability.

Use GitHub's private vulnerability reporting form:

<https://github.com/rhighs/tabsmith/security/advisories/new>

Include the affected version or commit, reproduction steps, impact, and any suggested mitigation. Please allow time for investigation before publishing details.

## Supported versions

Tabsmith is pre-1.0. Security fixes are applied to the latest code on `main`.

## Local access

The bridge (`127.0.0.1:47389`) binds loopback only. The WebSocket upgrade requires the exact pinned `chrome-extension://moobnapcoklddmjmhbgpmpibpmjfimdd` origin, and pairing compares the stored random token in constant time with `timingSafeEqual`.

Any process running as your OS user can read `~/.local/share/tabsmith` and talk to the local bridge daemon. Connect only a Chrome profile you are willing to expose to local agents, and use **Disconnect** or **Forget** in the extension popup to revoke access immediately.

## Secret handling

Owner records, pairing tokens, `eval --out`, and `copy --out` output files are written atomically with mode `0600`. Password inputs are omitted from snapshots and refused by `copy`. Provider tokens, JWTs, PEM keys, URL auth parameters, and high-entropy secrets are redacted by default in snapshots, page text, eval output, dialogs, console logs, and network output unless the caller passes `--reveal`. File uploads (`tabsmith upload`) validate every path via `realpath` against `TABSMITH_UPLOAD_DIRS` (defaulting to `~/.local/share/tabsmith/uploads`, `~/Downloads`, and the current working directory when not `/` or `$HOME`).
