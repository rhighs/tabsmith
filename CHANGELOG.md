# Changelog

All notable changes to Tabsmith. Generated from conventional commits with `git cliff -o CHANGELOG.md`.

## [0.7.0] - 2026-12-28

### Features

- Add desktop OS support, cross-platform services, and mainstream Chromium browsers

### Documentation

- **readme:** Mention superaligned (#1)
- Document Windows install, cross-platform services, Chromium browsers, and privacy policy

### Chores

- **brand:** Simplify logo and icons to a blocky monochrome pixel mark
- **release:** Prepare 0.7.0
## [0.6.1] - 2026-12-25

### Fixes

- **install:** Name the popup button as it is

### Documentation

- **release:** Update changelog for 0.6.1

### Chores

- **release:** Prepare 0.6.1
## [0.6.0] - 2026-12-25

### Features

- Black design, tail-less agent pointer and a quieter popup

### Performance

- **extension:** Send input at once and wait for real page reactions
- **cli:** Start from bytecode
- **extension:** Check wait conditions every 20 ms

### Documentation

- Say what Tabsmith does in plain words
- **release:** Update changelog for 0.6.0

### Tests

- **e2e:** Cover what a click can set off

### Chores

- **release:** Prepare 0.6.0
## [0.5.0] - 2026-12-25

### Features

- **ui:** Align popup, pair page, and cursor overlay with superaligned design system
- Drop MCP for CLI-only daemon and harden extension, bridge, and agent ergonomics
- **ui:** Overhaul state representation across popup, badge, pair page, and cli
- **bridge:** Keep several paired browsers connected
- **cli:** Pick a browser with --browser
- **extension:** Name each browser when pairing and unpair only that one
- **extension:** Show the agent's pointer and glow in the tab it works in
- **cli:** Update tabsmith from the command line

### Fixes

- **extension:** Cap background-tab settle wait from service worker
- **bridge:** Rotate token on re-pair and stop replaced profile reconnect loops
- **extension:** Persist paused state across mv3 service worker restarts
- **extension:** Keep a session out of another session's tabs
- **extension:** Give a new tab to the session whose page opened it
- **cli:** Say when an older build of the same version is loaded
- **build:** Ignore .env and bunfig.toml in the folder tabsmith runs from
- **cli:** Notice an extension reload that reconnects quickly

### Documentation

- **brand:** Simplify logo and use centered logo instead of README banner
- **release:** Update changelog for 0.5.0

### Tests

- **e2e:** Choose the browser binary, flags and port from the environment
- **e2e:** Bring the popup back to the front after the pointer checks
- **e2e:** Prove two agents in two browsers stay apart

### Build and CI

- Remove GitHub Actions workflows
- **release:** Publish from Linux as well as macOS

### Chores

- **repo:** Update repository URLs to rhighs/tabsmith
- **ui:** Remove verbose helper copy from popup and pair page
- **release:** Prepare 0.5.0
## [0.4.2] - 2026-12-10

### Fixes

- **extension:** Serialize idle debugger detach with ensureAttached

### Documentation

- **release:** Update changelog for 0.4.2

### Chores

- **release:** Prepare 0.4.2
## [0.4.1] - 2026-12-10

### Fixes

- **ci:** Use macos-15 runner for darwin release artifacts

### Documentation

- **release:** Update changelog for 0.4.1

### Chores

- **release:** Prepare 0.4.1
## [0.4.0] - 2026-12-10

### Features

- Settle pages on DOM/network quiet, add waitFor and cursor:false fast path
- Add observe option and click target/url feedback to pointer and navigate
- Redact secrets from snapshot/text, skip password values, add browser\_copy
- Add browser\_key, browser\_upload, pointer replace-text and clickCount
- Expand snapshot coverage (roles, state, shadow DOM, iframes, scope/filter, annotated shot)
- Add browser\_batch and browser\_fill for multi-step actions
- Add per-tab queue, session-scoped tabs, multi-tab reads, focus emulation, idle detach
- Add browser\_close, auto-close session tabs, background open, and group lock
- Add native JS dialog handling and browser\_dialog tool
- Add browser\_console and browser\_network DevTools telemetry
- Add browser\_scroll, native select support, history navigation, and scoped text

### Fixes

- Make cursor overlay best-effort, drop innerHTML, add extension reload
- Recover from dropped bridge connections, fast reconnect, version status
- Strip Biome ASI semicolons before evaluating injected extension scripts
- **release:** Format release manifests with Biome in release-prepare

### Documentation

- Rewrite README in Superaligned OSS style with client logo strip
- **release:** Update changelog for 0.4.0

### Build and CI

- Adopt Superaligned versioning, release workflow, and OSS repo docs

### Chores

- Release from a local machine and drop the GitHub workflows
- **repo:** Update repository references to rhighs-lab/tabsmith
- Enforce strict Superaligned guidelines, zero comments, and Biome rules
- **release:** Prepare 0.4.0
## [0.4.0-rc.1] - 2026-11-14

### Features

- Standalone tabsmith browser MCP server
- Add click-to-pair approval and branding
- Use Effect for the channel surface
- Serve MCP over streamable HTTP with one session per client
- **cli:** Drive every browser tool from the command line
- Keep the HTTP server alive under launchd
- Package the extension for the Chrome Web Store
- Dithered logo and icons, bfm-style README, semver releases with rcs

### Refactors

- Route ignored cleanup failures through one bestEffort helper

### Documentation

- Center the logo and reshape the README
- Assess Effect and enforce comment rules
- Add a dithered banner to the README

### Build and CI

- Allow manual gate runs

### Chores

- Enforce repository guidelines
- **guards:** Require a CLI command for every MCP tool
- **release:** V0.4.0-rc.1
