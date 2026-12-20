# pi-tools-saira

![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)
![For: Pi coding agent](https://img.shields.io/badge/For-Pi%20coding%20agent-8A2BE2)
![Repo: SairaDev02/pi-tools-saira](https://img.shields.io/badge/Repo-SairaDev02%2Fpi--tools--saira-181717?logo=github&logoColor=white)

A collection of MIT-licensed extensions for the [Pi coding agent](https://pi.dev). Each extension is self-contained — manifest, single-file source, docs, tests, and license — with no build step, so you can read the whole implementation before you trust it.

## Overview

The five tools cover three everyday jobs in Pi:

- **Choosing a model.** [`pi-nano-gpt-provider`](./pi-nano-gpt-provider) adds an extra provider (nanoGPT) without slowing Pi's startup.
- **Closing the review loop.** [`pi-review-debt`](./pi-review-debt) records code-review findings as durable per-repo debt and flags them when the code changes; [`pi-verify-gate`](./pi-verify-gate) runs the project's own check on the working tree, so you know it passes before claiming the fix works; [`pi-ci-status`](./pi-ci-status) is what the agent checks before claiming a fix is done.
- **Staying aware, at zero token cost.** [`pi-ci-status`](./pi-ci-status), [`pi-deepseek-hours`](./pi-deepseek-hours), and the routing badge in [`pi-nano-gpt-provider`](./pi-nano-gpt-provider) render footer indicators directly in the UI and make no LLM calls.

Everything is deliberately small and auditable. Pick one package and read on — each ships its own README with full usage, behavior notes, and env-var reference.

## Packages

| Package | What it does | Requires |
|---------|--------------|----------|
| [`pi-nano-gpt-provider`](./pi-nano-gpt-provider) | Registers the **nanoGPT** provider — lazy discovery of the detailed model catalog (`?detailed=true`: context windows, output caps, vision/reasoning flags, at-cost pricing), persisted snapshot usable offline, no startup blocking. Auth via `/login` or `NANOGPT_API_KEY`. Adds `/nano-gpt` for per-model upstream provider pins, `provider.sort`, and prompt-cache routing (on-demand live provider discovery in an interactive picker, offline `use`/`sort`/`caching`/`status`/`clear` subcommands, zero-token footer badge). | API key for nano-gpt.com |
| [`pi-review-debt`](./pi-review-debt) | **Review-debt tracker** — records review findings as durable per-repo debt, auto-flags likely-fixed findings via git blob change detection, surfaces open debt to the model and user. | `git` |
| [`pi-verify-gate`](./pi-verify-gate) | **Local verify gate** — runs the project's own check (`package.json` script, `cargo test`, `go test`, `pytest`, `make check`) on `agent_settled`, but only when the working tree actually changed; zero-token footer badge, `verify_status` tool, edge-triggered one-liner. Zero LLM calls. | `git` |
| [`pi-ci-status`](./pi-ci-status) | **CI status** — zero-token footer badge, on-demand `ci_status` tool, edge-triggered one-line context injection on CI state changes. Zero LLM calls. | `gh` (authenticated), `git` |
| [`pi-deepseek-hours`](./pi-deepseek-hours) | **DeepSeek peak/off-peak hours** — colored footer badge showing the current billing window with a live countdown to the next transition, per DeepSeek's official pricing schedule. | — |

## Install

### From npm (recommended)

The five extensions are published as separate npm packages. Install any tool you want with Pi:

```bash
pi install npm:pi-nano-gpt-provider
pi install npm:pi-review-debt
pi install npm:pi-verify-gate
pi install npm:pi-ci-status
pi install npm:pi-deepseek-hours
```

Each package carries a `pi` manifest (`package.json` → `pi.extensions`). After installing, run `/reload` (or restart Pi).

### From this repository

For source-based installation, review or development, clone the repository and copy the extension(s) you want into Pi's global extensions directory — `~/.pi/agent/extensions/` (on Windows: `%USERPROFILE%/.pi/agent/extensions/`) is auto-discovered by Pi:

```bash
git clone https://github.com/SairaDev02/pi-tools-saira
cd pi-tools-saira

# copy only the packages you want — each line is independent
cp pi-nano-gpt-provider/src/nano-gpt-provider.ts ~/.pi/agent/extensions/
cp pi-review-debt/src/review-debt.ts               ~/.pi/agent/extensions/
cp pi-verify-gate/src/verify-gate.ts               ~/.pi/agent/extensions/
cp pi-ci-status/src/ci-status.ts                   ~/.pi/agent/extensions/
cp pi-deepseek-hours/src/deepseek-hours.ts         ~/.pi/agent/extensions/
```

Extensions in that directory hot-reload, and source installs can be updated with `git pull` plus re-copying the file.

## Post-install setup

```bash
# nano-gpt: authenticate once
/login nano-gpt                    # or: export NANOGPT_API_KEY=...
# nano-gpt: optionally pick an upstream provider / sort / caching
/nano-gpt                          # interactive picker (on-demand provider discovery)

# ci-status: GitHub CLI, once
gh auth login
```

## Requirements

- **Pi coding agent** with extension support (current stable release).
- **`git` on PATH** — required by `pi-review-debt` and `pi-ci-status` (blob/HEAD checks); the install flow uses it too.
- **GitHub CLI (`gh`), installed and authenticated** — `pi-ci-status` only.
- **An API key for nano-gpt.com** — `pi-nano-gpt-provider` only.
- Everything else is optional: each package's env vars are documented in its own README, and state files are created under `~/.pi/agent/` on first use.

## Development

Each package's `src/` file is the entire extension — no build step. The package pins development dependencies, provides `npm test` and `npm run typecheck`, and runs both from `prepublishOnly`. The tests use plain Node (`--experimental-strip-types`, Node ≥22.19) with local shims/temp repos and no network calls — see each package README for details:

- `pi-nano-gpt-provider`: **339 assertions** — detailed catalog mapping (vision/reasoning, chat discriminator, context/output limits, per-1k→per-million cache pricing), snapshot persistence/restore, sort selection, every refresh failure path, `/nano-gpt` routing config and command spine, `provider.sort` and prompt-cache routing, the zero-token footer badge, and live provider discovery with the interactive picker (slashed model-ID URL encoding, registry/env/no-key auth, defensive payload parsing, row formatting, unavailable-row exclusion, pin/Auto/Sort…/Caching… selections with persistence + badge refresh + PAYG/caching notices, fixed-route models, non-UI/non-`nano-gpt` fallbacks, HTTP/throw/malformed-JSON/timeout absorption, cached catalog costs untouched, and no discovery fetch at registration, lifecycle handlers, or `refreshModels`) — all against a stubbed `fetch`, no network. Env vars: `NANOGPT_API_KEY`, `NANOGPT_MODEL_SORT`, `NANOGPT_PROVIDER_SORT`, `NANOGPT_PROVIDER_CACHING`, `NANOGPT_PROVIDER_CONFIG`. Explicit provider selection and ranking sorts bill PAYG plus NanoGPT's provider-selection markup (normally 5%); `caching: true` fails on models with no cache-capable provider.
- `pi-ci-status`: **78 assertions across 5 runs** — main behavior, `gh`-missing, unauthenticated, gate-recovery, and extension-registration wiring, all against a fake `gh` shim with no network.
- `pi-deepseek-hours`: **114 assertions across 2 runs** — schedule parsing, weekday/weekend/offset transitions, formatting, Flash rate card, mode persistence, and extension-registration wiring (including the deprecated `full` alias and its persisted-load path).
- `pi-review-debt`: **41 assertions across 2 runs** — the record → detect → resolve loop on a real temp git repo, plus extension-registration wiring.
- `pi-verify-gate`: **142 assertions across 2 runs** — detection order + package-manager choice, placeholder `npm init` scripts rejected, project-config trust-gating from the git root, `/verify cmd` isolation between repos, tree-key sensitivity, pass/fail/timeout/unavailable outcomes, failure-hint extraction, tail truncation, badge/run modes, config roundtrip, force vs throttled runs, pass↔fail transitions firing once, post-run key recording (a check that rewrites the tree must not re-run), inert cases, and extension wiring (the auto-run is detached and one-line injection happens exactly once).

## Contributing & support

- **Bugs and feature requests**: open a [GitHub issue](https://github.com/SairaDev02/pi-tools-saira/issues). Please include your Pi version and, for bugs, the extension and reproduction steps.
- **Publishing**: see [PUBLISHING.md](./PUBLISHING.md) for published versions and the trusted-publishing release flow.
- **Pull requests are welcome.** Before submitting:
  - Keep each extension a single file in `src/` (the `pi.extensions` manifest entry points at it — keep names in sync).
  - No build step: the `.ts` file is what ships.
  - Run `npm ci` and `npm run prepublishOnly` in each package before submitting. The verify-gate test runner sets `VERIFY_GATE_TTL_MS=0` so its tree gate — not the TTL — is what the tests exercise.
  - Preserve the design constraints — all I/O is error-swallowed so an extension can never break the agent loop, and UI indicators make zero LLM calls.
- **Security**: Pi extensions execute with your full system access, so review source before installing — this codebase is small and readable by design. To report a vulnerability privately, use GitHub's private vulnerability reporting on the repository (Security → *Report a vulnerability*).

## Notes on third-party data

DeepSeek pricing windows and rates, nano-gpt.com's model catalog, and GitHub Actions state are all published by their respective providers and may change. This project is not affiliated with DeepSeek or nano-gpt.com.

## License

MIT — see each package's [LICENSE](./pi-ci-status/LICENSE).
