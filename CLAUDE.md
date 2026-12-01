# pp-dev — Claude Code Instructions

## What this project is

`@metricinsights/pp-dev` is a Vite/Next.js-based **local development framework and build tool** for Metric Insights' Portal Pages. It:

- Proxies API requests to a live MI instance
- Injects a **dev panel** (minimize, template sync) into the served page
- Synchronizes the built template back to MI via WebSocket-triggered `next build` / Vite build

## Essential commands

```bash
npm run build          # Build node + client bundles; also packs a .tgz
npm run test           # Unit + integration (vitest)
npm run test:unit      # Unit tests only
npm run test:integration # Integration tests (forked processes)
npm run audit:all      # npm audit in root AND every tests/* package — always use this, never bare npm audit
```

## After any dependency change

**Exact versions only** (asked by the security team): every `dependencies`, `devDependencies` and
`overrides` entry, in the root and the test fixtures, names one version, never a range (`.npmrc`
has `save-exact=true`; an override of a direct dependency is its `$name` reference). Updates come
through Dependabot (`versioning-strategy: increase`); a security fix it doesn't make is a pinned
bump or override by hand. `peerDependencies` stay ranges: they say what pp-dev works with.

Always verify with the **repo-wide audit**, not just root:

```bash
npm run audit:all
```

This runs `npm audit` in root + `tests/test-commonjs`, `tests/test-nextjs`, `tests/test-nextjs-cjs`. All must exit 0.

If test-fixture lockfiles need patching, add/update `overrides` in their `package.json` and run `npm install` there.

If an advisory has no upstream fix at all (`fixAvailable: false` and no newer version exists), don't
try to force an override that doesn't exist. Mitigate it in application code instead, then add the
GHSA id, the reason and an `until` date to the shared `audit-allowlist.json` in mi-examples-workflows
(`scripts/audit-all.mjs` and the CI audit of every package read it from its main branch) —
that's the only thing that lets `audit:all` pass without silently hiding real, fixable vulnerabilities.
Remove the entry as soon as a real fix ships upstream.

## After changing root package source

```bash
npm run reinstall:all  # builds dist/ + .tgz, then reinstalls in all test fixtures
```

## Architecture overview

```
src/cli.ts          — CLI entry: registers the commands below (cac)
src/cli/commands/   — one file per command: serve (default), next, build, next-build, preview,
                      changelog, migrate, optimize, generate-icon-font
src/cli/            — config-watcher, next-supervisor (pp-dev next runs its server in a child
                      process and restarts it on config changes), vite-config,
                      post-build-changelog, options, profiler
src/index.ts        — withPPDev() Vite config builder; loads pp-dev.config.*
src/plugin.ts       — Vite plugin interface (re-exported)
src/lib/
  dev-server-setup.ts — what the Vite plugin and `pp-dev next` share: MiAPI options, sync + users wiring
  client.service.ts — WebSocket event handler (info-data, template:sync, …)
  dist.service.ts   — Build artifact manager: backups, VERSION, BUILD-MANIFEST, zip
  dev-panel.ts      — EJS panel injection + static asset middleware
  pp-ws-server.ts   — Raw ws server for Next.js (Vite-WS-compatible facade)
  version-manifest.ts — VERSION file + BUILD-MANIFEST generation (shared)
  *.middleware.ts   — Request pipeline: pp-redirect → proxy-cache → load-pp-data → proxy-pass → rewrite-response
                      (+ request-capture, internal)
src/plugins/
  client-injection-plugin.ts — Vite transformIndexHtml: injects panel markup
  version-plugin.ts — Vite build hook: writes VERSION into dist
src/client/
  index.ts          — Browser-side dev panel (sync button, minimize)
  hot-context.ts    — import.meta.hot shim for Next.js WS transport
  variables-editor/, request-inspector/ — the editor and inspector pages (own rollup entries)
src/shared/         — Node- and DOM-free modules both sides import (WS messages, user-name rules)
```

**WebSocket transport:** Vite dev server uses Vite HMR WS. Next.js uses `PPDevHotServer` (raw `ws`, path `/@pp-dev-hmr`). The client picks whichever is available: `import.meta.hot ?? createPPDevHotContext()`.

## Test structure

| Suite                                    | Config                         | Pool                                                                                          | Timeout | Location                         |
| ---------------------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------- | ------- | -------------------------------- |
| Unit                                     | `vitest.config.ts`             | threads, not isolated (specs that `vi.mock` modules run isolated)                             | 10 s    | `tests/unit/**/*.spec.ts`        |
| Integration                              | `vitest.integration.config.ts` | forks                                                                                         | 30 s    | `tests/integration/**/*.spec.ts` |
| Server E2E (`npm run test:e2e`)          | `vitest.e2e.config.ts`         | forks, one file at a time (the files patch the same fixture configs and share mock-mi's port) | 60 s    | `tests/e2e/**/*.spec.ts`         |
| Browser E2E (`npm run test:e2e:browser`) | `playwright.config.ts`         | browser                                                                                       | —       | `e2e/`                           |

Test fixtures (real apps installed with the local .tgz):

- `tests/test-nextjs/` — ESM Next.js app
- `tests/test-nextjs-cjs/` — CJS Next.js app
- `tests/test-commonjs/` — CommonJS Vite app

## Key conventions

- **Dual ESM/CJS output** — Rollup builds `dist/esm/` from 4 entry points (`index`, `plugin`, `helpers`, `cli`), `dist/cjs/` from the first three (the CLI runs as ESM from `bin/pp-dev.js`), and `dist/types/`.
- **Config caching** — `src/config.ts` caches loaded config (30 s) and `package.json` (60 s).
- **Lazy heavy imports** — `esbuild`, `jsdom`, `file-type`, `svgtofont` and the Vite plugins are imported lazily to keep startup fast (`sharp` and `svgo` only through `vite-plugin-image-optimizer`).
- **`svgtofont` is an optional peer dependency** — only `generate-icon-font` uses it (`loadSvgToFont()` in `src/lib/icon-font-generator.ts` says what to install when it is missing). Keep it in `peerDependencies` (optional) + `devDependencies`, never in `dependencies`: root `overrides` do not reach the projects that install pp-dev, so as a dependency it gave each of them `glob`/`minimatch` versions that `npm audit` reports. For any new dependency, check `npm audit` in a project that installs pp-dev, not only `audit:all`.
- **Axios instance cache** — one Axios instance per base URL; `keepAlive: false` avoids max-listeners warnings.
- **No bare `npm audit`** — always `npm run audit:all` so test fixtures are included.

## Commits and changes

- Commit messages follow Conventional Commits, `<type>(<scope>): <subject>`: imperative mood, lower-case start, no period. Types, scopes and examples are in `CONTRIBUTING.md` ("Commit Message Convention"). Which types produce a release (`feat`, `fix`, `perf`, `revert`, breaking changes) is under "Release Process" there.
- Change only the code the task needs. Don't rework working patterns unless asked, and check what else uses the code you change.

## PR message format

See `.cursor/rules/pr-message-format.mdc`. Use emojis: 🚀 features, 🔧 fixes, 🔐 security, 🧪 tests, 🧹 chore.

## Releases

Releases use the shared release flow from [mi-examples-workflows](https://github.com/mi-examples/mi-examples-workflows) (see "Release Process" in `CONTRIBUTING.md`): betas from `develop`, and production through a release PR `release/vX.Y.Z → main`. There is no semantic-release and no `.releaserc.json`; versions come from the commit messages.

- **`main` ahead of `develop`.** After each production release the back-merge PR `main → develop` opens automatically. Until it is merged, the "Main ahead check" fails PRs into `develop`; it re-runs them once `develop` contains `main` again. Nothing needs to be checked by hand.
- **Callers.** `.github/workflows/{ci,release,secret-scan,dependency-audit,main-ahead-check}.yml` are generated. Change CI settings in `.github/mi-examples-workflows.json` and re-run `npx github:mi-examples/mi-examples-workflows`.
