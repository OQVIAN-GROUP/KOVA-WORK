# Provider catalog & pricing verification (#312, #313)

Verified on 2026-12-27 on Linux (local parser/auth/unit tests plus unauthenticated
live probes). Authorized-account verification for private provider keys remains
with the platform verification owner; no API keys were stored or logged here.

## Contract

`providers_fetch_catalog` (new) returns:

```json
{
  "models": [{ "providerId": "...", "providerLabel": "...", "id": "...", "name": "...", "free": false }],
  "statuses": [{ "providerId": "...", "providerLabel": "...", "ok": true, "modelCount": 42, "error": null, "truncated": false }],
  "incomplete": false
}
```

- `providers_fetch_models` remains as a compatibility wrapper returning only `models`.
- Per-provider network, auth, malformed-response, or truncation failures are reported in `statuses`; `incomplete` is true whenever any status failed or was capped, or when the global cap dropped models.
- Error messages identify the provider and HTTP status and are actionable (check key, retry, or enter model ID manually). They never contain the secret; transport errors redact it.
- The selector shows returned models from healthy providers and displays a "partial catalog" notice with each failing/capped provider instead of silently claiming the catalog is complete.

## Caps and pagination

| Limit | Value | Behaviour |
| --- | --- | --- |
| Per-provider cap | 1,000 models | Sorted free-first then name; truncation sets `truncated: true` and `incomplete: true`. |
| Global cap | 4,000 models | Remaining models dropped and `incomplete: true`. |
| Anthropic request | `?limit=1000` | Single page; no follow-up pagination. |
| Gemini request | `?pageSize=1000` | Single page; non-`generateContent` entries filtered out; no `nextPageToken` follow-up yet. |
| Other OpenAI-compatible providers | `/models` | Single request; providers that paginate must expose all entries in one response or be treated as capped/unsupported. |

## Provider results

| Provider | Models URL | Auth header | Live probe (no key unless noted) | Parser / free badge | Notes |
| --- | --- | --- | --- | --- | --- |
| Chutes AI | `https://llm.chutes.ai/v1/models` | `Authorization: Bearer` | `200`, 41 models, `{"object":"list","data":[...]}` with `pricing.prompt`/`completion` in USD per 1M plus `price.*.usd` | OpenAI-compatible; zero pricing marks free | Catalog is publicly readable without a key; inference still needs a key. Pricing is cached per 1M. |
| Groq | `https://api.groq.com/openai/v1/models` | `Authorization: Bearer` | `401` invalid key without credentials | OpenAI-compatible | Requires key. |
| DeepSeek | `https://api.deepseek.com/models` | `Authorization: Bearer` | `401` authentication error without credentials | OpenAI-compatible | Requires key. |
| Mistral AI | `https://api.mistral.ai/v1/models` | `Authorization: Bearer` | `401` missing credentials | OpenAI-compatible | Requires key. |
| Together AI | `https://api.together.xyz/v1/models` | `Authorization: Bearer` | `401 Missing API key` | OpenAI-compatible | Requires key. |
| Fireworks AI | `https://api.fireworks.ai/inference/v1/models` | `Authorization: Bearer` | `401` unauthorized without credentials | OpenAI-compatible | Requires key. |
| Perplexity AI | `https://api.perplexity.ai/models` | `Authorization: Bearer` | `404` | Any OpenAI-shaped fixture parses | **Upstream limitation:** no public `/models` endpoint observed. UI reports "does not expose a /models endpoint ... Enter a model ID manually." |
| xAI (Grok) | `https://api.x.ai/v1/models` | `Authorization: Bearer` | `401 unauthenticated:no-credentials` | OpenAI-compatible | Requires key; xAI/Grok is separate from Groq. |
| TokenHarbor | `https://tokenharbor.ai/v1/models` | `Authorization: Bearer` | `401` no Authorization header | OpenAI-compatible | Requires key. |
| Google Gemini API | `https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000` | `x-goog-api-key` | `403` permission denied without credentials | `models[]` + `supportedGenerationMethods` filtering; strips `models/` prefix | Requires key. |
| OpenRouter API | `https://openrouter.ai/api/v1/models` | Public catalog; Bearer if configured | `200`, ~496 models, `pricing.prompt`/`completion` as USD per token | OpenAI-compatible; `:free` / zero pricing badges | Public fetch also feeds pricing cache. |
| Kilo Code Gateway | `https://ai-gateway.kilo.ai/api/v1/models` | Public catalog; Bearer if configured | `200`, ~486 models, per-token `pricing` | OpenAI-compatible; `-1` pricing sentinel ignored | Public fetch feeds pricing cache. Negative/unknown pricing falls back. |

Anthropic and OpenAI remain keyed providers with `x-api-key` + `anthropic-version` and Bearer auth respectively; their `/models` URLs are covered by unit tests.

## Per-model pricing (#313)

`agent_engine` budget checks now call `providers::estimate_model_cost_usd(provider, model, input, output)` instead of flat `$0.003/1K` input and `$0.015/1K` output constants. Resolution order:

1. Free/local rules: Ollama/LM Studio, `kilo-auto/free`, `big-pickle`, `:free`, `/free`, `-free` → `$0`.
2. On-disk catalog cache (`hive/model_pricing.json`), populated from `/models` pricing for OpenRouter/Kilo (per-token converted to per-1M) and Chutes (already per-1M).
3. Static fallback table for OpenAI, Anthropic, and Gemini model families.
4. Conservative default `$3/$15` per 1M tokens for unknown models.

Unit tests cover free models, catalog-priced override over static fallback, invalid/negative catalog values, Chutes per-1M units, OpenAI/Anthropic/Gemini fallbacks, and unknown defaults. Live authorized-account smoke checks for private provider catalogs are still required before closing platform verification for #312/#315.
