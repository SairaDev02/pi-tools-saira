# pi-nano-gpt-provider

A custom **nanoGPT provider** for the [Pi coding agent](https://pi.dev). Registers the `nano-gpt` provider against nano-gpt.com's OpenAI-compatible endpoint (`https://api.nano-gpt.com/api/v1`) with **lazy, detailed model discovery** — no blocking network call at startup.

## Why this shape

- **Never blocks startup.** Models are discovered via `refreshModels`, which Pi calls lazily with an abort signal. The old approach (a manual `fetch` in the factory) could hang Pi's launch when nano-gpt.com was slow or unreachable.
- **Detailed catalog, no hardcoded tables.** Discovery uses `GET /api/v1/models?detailed=true`, so every model carries real metadata straight from the API: context window (`context_length`), output cap (`max_output_tokens`), vision/reasoning/tool capabilities, and at-cost USD pricing (`pricing.prompt` / `pricing.completion`, plus cache rates when published).
- **Cached and resilient.** Successful snapshots are persisted through Pi's models store and restored on offline init; a fresh snapshot (< 5 min) is reused without a request; a failed refresh keeps the last-known list instead of wiping the catalog.
- **Honest "not configured" state.** With no API key, Pi never treats the provider as usable and no models appear — no phantom "auto-model" that fails on every call.
- **Auth handled by Pi.** The key comes from `~/.pi/agent/auth.json` under provider id `nano-gpt` (via `/login nano-gpt`) with `NANOGPT_API_KEY` as the fallback (`$NANOGPT_API_KEY` is Pi's own env interpolation).

## Install

```bash
# install from npm
pi install npm:pi-nano-gpt-provider

# or copy the single file into your global extensions dir
cp src/nano-gpt-provider.ts ~/.pi/agent/extensions/
```

Then `/reload` (or restart) and authenticate:

```bash
pi
/login nano-gpt          # store your API key
# or set the env var once:
export NANOGPT_API_KEY=...
```

## Usage

Once installed, `nano-gpt` appears alongside your other providers:

- `/provider nano-gpt` — switch to the provider (its first model)
- `/models nano-gpt` — list and pick from the discovered models
- `Ctrl+L` / `/model` — normal Pi model switching
- `/nano-gpt` — inspect and control upstream provider routing (see below)

## Routing control (`/nano-gpt`)

Switch to a `nano-gpt` model first (for example via `/models nano-gpt` or `/provider nano-gpt`). Because upstream providers are model-specific on NanoGPT, `/nano-gpt` only opens the provider picker when your active model belongs to `nano-gpt`; on any other Pi provider (or in non-interactive mode), it prints the routing status report instead.

With a `nano-gpt` model active, `/nano-gpt` with **no arguments** fetches `GET https://api.nano-gpt.com/api/models/<canonicalId>/providers` (with the full canonical model ID URL-encoded as one path segment, so `/` becomes `%2F`) on demand (never at startup and never during catalog refresh) and presents a `ctx.ui.select` menu:

- One row per **available** upstream provider, formatted with provider ID, live pricing (`effectivePricing` nested `effective_price` / `list_price`, else `pricing`; `inputPer1kTokens` / `outputPer1kTokens` scaled to per-1M, `{ prompt, completion, unit }`, or a scalar per-million number), prompt-caching support (`features.promptCaching` or `supportsPromptCaching`), recent throughput (TPS), recent latency (TTFT), quantization, and maximum output limit — the limit is shown only when it is lower than the active model's catalog `maxTokens`. Unavailable rows are excluded.
- `Auto (clear pin)` — removes the current model's provider pin (keeping its sort/caching overrides).
- `Sort…` — nested menu with per-model and global `provider.sort` values (`speed`, `throughput`, `latency`, `price`, `auto`, `none`, `default`) plus clear.
- `Caching…` — nested menu with per-model and global prompt-cache modes (`off`, `on`, `sticky`) plus clear.

Selecting a choice persists it, notifies (including the PAYG and global-caching warnings where applicable), and refreshes the footer badge. Cancelling the dialog leaves everything unchanged. The picker never mutates Pi's cached catalog model costs.

Models that report `supportsProviderSelection: false` run on a fixed upstream route: `/nano-gpt` says so instead of offering provider pins, and still presents `Sort…`, `Caching…`, and `Status`. An absent `available` or `supportsProviderSelection` flag defaults to true; explicit `false` or any malformed non-boolean value counts as false. An absent, `null`, or non-array `providers` field is treated as an empty list, so fixed-route payloads still render that menu; only `null`, primitives, or arrays count as an unexpected payload shape. In non-interactive mode (`hasUI` false, no select dialog) or on a non-`nano-gpt` model, `/nano-gpt` falls back to the status report. Discovery failures (HTTP errors, network throws, timeouts/aborts, malformed JSON, unexpected payload shape) are absorbed with an informative notice and the status report — nothing is thrown into the agent loop.

Direct subcommands work offline, without discovery:

| Command | Effect |
| --- | --- |
| `/nano-gpt use <provider-id>` | Hard-pin the active `nano-gpt` model to one upstream provider (`provider: { only: [id] }`). No network call. |
| `/nano-gpt sort [value\|clear]` | Show, set, or clear the global `provider.sort` (sent verbatim, including `auto`/`none`/`default`; `clear`/unset omits `provider` entirely). |
| `/nano-gpt sort --model [value\|clear]` | Show, set, or clear the active model's `provider.sort` override. |
| `/nano-gpt caching [off\|on\|sticky\|clear]` | Show, set, or clear prompt-cache routing for the active model (`on` sends `caching: true`; `sticky` adds `stickyProvider: true`). |
| `/nano-gpt caching --global [off\|on\|sticky\|clear]` | Show, set, or clear the global prompt-cache routing default. |
| `/nano-gpt status` | Report the active model's effective routing, global defaults, and whether each value comes from a per-model override, persisted config, or an env default. |
| `/nano-gpt clear` | Remove all overrides (pin, per-model sort, per-model caching) for the active model. |
| `/nano-gpt clear all` | Reset all persisted overrides back to environment defaults. |

Precedence: per-model override > persisted global config > env default. A provider pin wins outright — when pinned, `provider.sort` and `caching`/`stickyProvider` are not sent. Argument completion (`getArgumentCompletions`) covers every subcommand, value, and flag.

### Billing, caching, and output-limit caveats

- **PAYG markup**: explicit provider selection (`provider.only`) and active ranking sorts (`speed`, `throughput`, `latency`, `price`) bypass NanoGPT subscription coverage and bill Pay-As-You-Go (PAYG) at the resolved provider's price plus NanoGPT's provider-selection markup (normally 5%). The command notices and this README say so when you enable one.
- **Caching can fail on uncached models**: sending `caching: true` fails requests when a model has no usable cache-capable provider. That is why global caching is opt-in and warns when enabled; soft `provider.sort` is safely ignored by NanoGPT on fixed-route models.
- **Provider output-token limits (`max_completion_tokens`)**: Pi sends the model's catalog `maxTokens` limit on outgoing requests, and some upstream providers enforce a lower `maxOutputTokens` cap than the model's catalog maximum (shown as `max out <N>` in the `/nano-gpt` picker when below the catalog cap). Pinning a provider whose limit is lower than Pi's requested budget can fail with HTTP `400` (`model_parameter_incompatible` on `max_completion_tokens`), and under `provider.sort` NanoGPT skips providers that cannot satisfy the requested output budget. Switch to a provider with a higher limit, clear the pin, or lower the output budget if you encounter this error.

### Footer badge

When non-default routing is active on a `nano-gpt` model, a compact zero-token badge renders in Pi's footer via one status key (`nano-gpt: <provider-id>`, `nano-gpt: sort=price`, `nano-gpt: caching`, `nano-gpt: sticky-cache`, `nano-gpt: sort=price+cache`). It clears when routing is default/unset, when the active provider is not `nano-gpt`, and on `session_shutdown`. No model call is made to render it.

## Behavior notes

- **Model catalog**: fetched from `GET https://api.nano-gpt.com/api/v1/models?detailed=true` on demand. `api.nano-gpt.com` is nanoGPT's canonical API host for key-based integrations (the website lives on `nano-gpt.com`). The detailed shape is what the [models endpoint docs](https://docs.nano-gpt.com/api-reference/endpoint/models) recommend for capabilities and pricing.
- **Ordering**: the request asks for `sort=favorites`, so the account's most-used models come first (the API falls back to normal ordering when the key cannot be personalized). Set `NANOGPT_MODEL_SORT=mostused` for globally popular models, or `NANOGPT_MODEL_SORT=none` to leave the catalog order untouched.
- **Capabilities**: `vision` (or `architecture.input_modalities`) adds `image` input support; `capabilities.reasoning` and id suffixes ending in `:thinking` mark reasoning models.
- **Costs**: at-cost USD per-million-token rates from the API. Cache reads/writes use `pricing.cacheReadInputPer1kTokens` / `cacheWriteInputPer1kTokens` (converted from per-1k) when present; otherwise they fall back to the input rate rather than under-reporting spend.
- **Persistence**: a successful snapshot is written to Pi's models store (`models-store.json` in the agent directory) with a `checkedAt` timestamp. Offline/cache-only init restores it, and snapshots younger than five minutes (matching the API's `cache-control: s-maxage=300`) are reused without another request. `context.force` bypasses the freshness check.
- **Failures never wipe the catalog**: non-OK responses, network errors, unparsable payloads, and empty catalogs all keep the last-known model list.
- **Live provider discovery**: the providers endpoint is called only when you open the interactive `/nano-gpt` picker. The full canonical model ID is encoded as one path segment (`encodeURIComponent`), so slashes become `%2F` (`…/api/models/z-ai%2Fglm-5.3/providers`; live `api.nano-gpt.com` returns 404 for literal slashes). The request sends `Authorization: Bearer <key>` when a key is available: the credential resolved by Pi's model registry for `nano-gpt` is preferred, with `NANOGPT_API_KEY` as the fallback. Parsing is defensive: live `defaultPrice`, `pricing`, and nested `effectivePricing` (`effective_price`, falling back to `list_price`, then the object itself) support `inputPer1kTokens`/`outputPer1kTokens` (scaled once to USD per 1M, never double-scaled when `unit: "per_1k_tokens"` is also present), `{ prompt, completion, unit }`, and scalar numeric prices; prompt caching is `features.promptCaching === true` or top-level `supportsPromptCaching === true`, while absent `available`/`supportsProviderSelection` flags default to true and explicit `false` or malformed values fail closed.
- **Routing persistence**: overrides live in `<agent-dir>/nano-gpt-provider/config.json`, where `<agent-dir>` is `PI_CODING_AGENT_DIR` when set (non-blank) or `~/.pi/agent` otherwise (override the full path with `NANOGPT_PROVIDER_CONFIG`), written atomically (temp sibling + rename) and reloaded on `session_start`. Corrupt or unwritable configs are absorbed without throwing.

## Options

| Variable | Default | Effect |
| --- | --- | --- |
| `NANOGPT_API_KEY` | — | Fallback API key when no `nano-gpt` credential is stored via `/login`. Also used as the fallback auth for provider discovery. |
| `NANOGPT_MODEL_SORT` | `favorites` | Catalog ordering: `favorites`, `mostused`, or `none`/`off`. Unknown values use `favorites`. |
| `NANOGPT_PROVIDER_SORT` | — | Env default for `provider.sort` when no persisted override exists (`speed`, `throughput`, `latency`, `price`, `auto`, `none`, `default`; trimmed case-insensitively, invalid values ignored). |
| `NANOGPT_PROVIDER_CACHING` | — | Env default for prompt-cache routing when no persisted override exists (`off`, `on`, `sticky`; `true`/`false` accepted as aliases for `on`/`off`; trimmed case-insensitively, invalid values ignored). |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Agent directory used for the default config path (`<agent-dir>/nano-gpt-provider/config.json`); blank or unset falls back to `~/.pi/agent`. |
| `NANOGPT_PROVIDER_CONFIG` | `<agent-dir>/nano-gpt-provider/config.json` | Path override for the persisted routing config file. |

## Development / tests

The suite runs offline against a stubbed `fetch`, fake `ctx.ui.select`/`notify`/`setStatus`, a fake `modelRegistry`, and temp config files — no network. Install the pinned development dependencies, then run:

```bash
npm ci
npm test
npm run typecheck
```

`npm run prepublishOnly` runs both. The suite currently has **353 assertions** covering:

- catalog sort selection (`NANOGPT_MODEL_SORT` and URL construction)
- detailed record mapping (capabilities, context/output limits, per-1k→per-million cache pricing, clamping, invalid ids)
- persisted snapshot restore and metadata stripping
- refresh behavior (URL, credential auth, abort signal, mapping, publish, TTL reuse, force, env key/sort fallback) and every refresh failure path
- routing config and the `/nano-gpt` command spine (registration, completions, `use`, guards, `before_provider_request` payload guards and shallow copy, status sources, env aliases, `clear`/`clear all`, reload persistence, corrupt/sanitized/unwritable configs)
- `provider.sort` and prompt-cache routing (all seven sort values verbatim, global vs per-model precedence, caching `off`/`on`/`sticky`, warnings, pin suppression, sort + caching composition, completions)
- the zero-token footer badge (every routing state, model switching, `session_start`/`session_shutdown`, env defaults, refresh after each mutating command, missing-UI/error absorption)
- live provider discovery and the interactive picker (full canonical model-ID `%2F` URL encoding, registry/env/no-key auth, defensive parse of `supportsProviderSelection`/`defaultPrice`/`providers[]`/`features.promptCaching`/top-level `supportsPromptCaching`, live `Per1kTokens` pricing in `defaultPrice`/`pricing`/nested `effectivePricing.effective_price` and `list_price` without double-scaling, `{ prompt, completion, unit }` per-1k pricing, numeric price parsing, absent/null/non-array `providers` as `[]`, malformed availability/selection flags failing closed, row formatting with `maxOutputTokens` only below the catalog cap, picker title and provider-row per-1M price formatting, unavailable-row exclusion, pin/Auto/Sort…/Caching… selection with persistence + badge refresh + PAYG/global-caching notices, fixed-route models including payloads without a providers array, non-UI/non-`nano-gpt`/missing-select fallbacks, HTTP/throw/malformed-JSON/bad-shape/timeout absorption, cached catalog costs untouched, and no discovery fetch at registration, lifecycle handlers, direct subcommands, or `refreshModels`)

## Requirements

- Pi coding agent (extension API)
- An API key for nano-gpt.com

## License

MIT — see [LICENSE](./LICENSE).
