# Contributing to Tabsmith

`src/` holds the local bridge daemon and CLI. `extension/` holds the MV3 Chrome extension (`Tabsmith Browser Bridge`). `test/` holds unit and contract tests; `script/e2e-chrome.mjs` runs real-Chrome acceptance checks.

## Toolchain

| Tool | Pin | Recorded in |
| --- | --- | --- |
| Bun | `1.4.4` | Root `packageManager` |
| Biome | `2.6.4` | Root devDependencies, `biome.json` |
| TypeScript | `5.9.3` | Root devDependencies, `tsconfig.json` |
| ast-grep | `0.51.3` | `.ast-grep/sgconfig.yml` |
| git-cliff | `2.14.2` | `cliff.toml` (release changelogs) |

```bash
bun install --frozen-lockfile
```

## Checks

`bun run check` is the single check command:

```bash
bun run check
```

It runs Biome formatting and lint across TS/JS/MJS/JSON, the `ast-grep` zero-comment scan, strict TypeScript type checking, the structural guards in `scripts/guards.ts`, and the unit test suite. `bun run format` applies Biome formatting; `bun run check:biome` never writes.

Run the real-Chrome acceptance test before shipping browser or extension changes:

```bash
bun run e2e:chrome
```

Set `E2E_PORT=47489` when a local `tabsmith` service is already listening on the default bridge port (`47389`).

## Releases

`bun run release:prepare X.Y.Z` bumps `package.json` and `extension/manifest.json` and commits `chore(release): prepare X.Y.Z`. It does not tag or push. Publish with `bun run publish vX.Y.Z`. See [RELEASING.md](RELEASING.md).

## Changelog

`git-cliff -o CHANGELOG.md` regenerates `CHANGELOG.md` from commit history using `cliff.toml`. Every conventional commit title (`type(scope): summary`) becomes a changelog line.

## Commits

Use `type(scope): summary`, with `!` for a breaking change, and keep one theme per commit. Run `bun run check` before review and report any check you could not run. Add the test that fails without the change. Never commit live configuration, tokens, or browser profiles. Contributions are accepted under the [MIT License](LICENSE).

Enable the in-repo hooks once per clone:

```bash
git config core.hooksPath .githooks
```

`commit-msg` enforces a single conventional title line with no body or trailers. `pre-push` enforces branch names of the form `<type>/<description>` (`feature`, `feat`, `bugfix`, `fix`, `hotfix`, `release`, or `chore`); `main` is exempt.
