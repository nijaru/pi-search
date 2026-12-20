# Provider and spending policy

## Route order and spending

The user's `search.providers` list is both the order of preference and the
limit on which services may receive a query. See [configuration and route
IDs](../README.md#configuration). The default `["native"]` authorizes only
the active provider/API. It does not imply free usage. Neither credentials,
quota information nor benchmark results add or reorder entries.

- Explicit native IDs select their own Pi registry backend. In particular,
  OpenAI API credit and ChatGPT/Codex subscription access are separate.
  Anthropic subscription identity is unsupported and rejected before dispatch.
- Dedicated products are exact. Check capabilities for the selected product;
  if a filter rules it out, consider only later listed routes. Never infer
  `exa/auto` from `exa/lite` or `parallel/advanced` from `parallel/fast`.
- For single-key services the effective route includes the product and the
  credential name. Resolve the default name for string entries before checking
  duplicates. A named credential never falls back to another key.
- Firecrawl Keyless uses a hosted endpoint without account credentials. It
  accepts included or excluded domains, not both, and no hard dates or X
  scope. Quota refusals temporarily cool down this route. Brave's local
  pacing likewise does not establish account quota or cost.


## Cloudflare gateway posture (2026-10-07)

The [Web Search API](https://developers.cloudflare.com/web-search/how-to-use/)
is a billing/auth gateway, not a new Cloudflare search index. Its published
limits are 1,024-character queries and 10 results, with no domain/date/social
filters. The adapter rejects unsupported controls, requires an explicit
upstream, and preserves upstream provenance in results and tool output.

[Advertised list prices](https://developers.cloudflare.com/web-search/providers/)
per 1,000 requests are Ceramic $0.25, Exa $7, and Linkup $5. Gateway credits
have no advertised markup; BYOK billing follows the upstream agreement.
Actual billed cost is not inferred.
An explicit BYOK alias prevents missing-key fallback to credits.

[Ceramic's terms §7(n)–(p)](https://www.ceramic.ai/terms-of-service)
restrict retaining and independently extracting results. Saved/exportable Pi
transcripts appear to need contractual permission. This is an unresolved
contractual concern, not a legal determination. Provider-side ZDR does not
grant user retention rights; Cloudflare's launch announcement and provider
table also disagree on Exa's ZDR status.

## DeepSeek Search

DeepSeek exposes two distinct web capabilities. The standalone Search API
(`POST https://api.deepseek.com/v1/tools/search`) returns structured ranked
results with `title`, `url`, `snippet`, a 600–800 character `summary`, an
optional publication `date`, `authority`, and a 0–3 `rerank_score`. It accepts
`count` 1–50, `need_content`, `ori_question`, `localization`, and documented
operators: `site:`, `-site:`, `lang:`, `after:`, `before:`, quoted phrases, and
term exclusions. Queries are capped at 128 characters, including operators.
[Published pricing](https://api-docs.deepseek.com/quick_start/pricing/#web-tools-pricing)
is $0.75 per 1K successful standalone searches. Model-side search and fetch
do not have a separate tool fee; their results still incur model token costs.
Pi uses its own local `web_fetch`, not DeepSeek's metered Fetch API.

DeepSeek also offers [server-side web tools](https://api-docs.deepseek.com/guides/web_tools/),
but this extension implements only standalone Search. Pi 1.8's DeepSeek
catalog uses `openai-completions`; selecting a DeepSeek chat model does not
automatically use native grounding or supply the standalone search credential.

The adapter uses the direct-provider credential path (`DEEPSEEK_API_KEY`),
from the environment or the user credential-command file described in
[Configuration](../README.md#configuration). A DeepSeek login stored only in
Pi's model registry does not register it.

## Search constraints

Unsupported hard constraints are rejected or surfaced:

- OpenAI Responses and Codex `alpha/search` accept allowed and blocked domain
  filters; the shared cleanup boundary still enforces returned evidence.
  Their native context size, location, live-access, and content-type controls
  are exposed only when the selected adapter supports them.
- Gemini uses [GenerateContent grounding](https://ai.google.dev/gemini-api/docs/google-search?generate-content=true),
  which has no hard domain-filter contract. The grounding query list is
  attribution metadata, not a billed-search count. See the Gemini display and
  reuse limitation below.
- [xAI web search](https://docs.x.ai/developers/tools/web-search) accepts up to
  five allowed or excluded domains, not both. [xAI X search](https://docs.x.ai/developers/tools/x-search)
  accepts handle filters, whole UTC days, and opt-in image/video understanding.
  The adapter translates an inclusive end date to xAI's exclusive end date
  and rejects timestamp bounds rather than rounding them.
- Anthropic web search supports allowed or blocked domains (not both) and
  user location. Its server-side limit is ten searches per turn, independent of
  `maxResults`. If a later search fails, usable sources are returned with a
  warning and no provider summary.
- [Meta web search](https://dev.meta.ai/docs/search-grounding) returns raw
  search hits as well as citations and accepts context size and approximate
  location. The adapter does not expose domain, date, social, token-budget,
  live-access, or content-type controls.
- [Parallel Search](https://docs.parallel.ai/api-reference/search/web) supports
  combined domain lists and an inclusive publication start day through
  `advanced_settings.source_policy`. Upper bounds and timestamp starts
  require another route.
- [Exa Lite and Auto](https://exa.ai/docs/reference/search) support domain
  filters and both publication bounds, including timestamps.
- Both adapters send the optional ranking objective separately from the query.
  Fresh and keyword preferences add ranking guidance, not a date cutoff,
  exact-match guarantee, live fetch, or product upgrade. Exa Lite is index-only.
- Brave applies domain filters and returns normalized evidence.
- DeepSeek accepts domain and publication-date constraints only as documented
  query operators (`site:`, `-site:`, `after:`, `before:`). The adapter widens
  day-granularity bounds by one day so the requested inclusive range is
  contained, warns when a time-of-day bound is present, and post-filters
  results with a known date to the exact inclusive range; results without a
  date are returned with a partial-results warning. Social, media, location,
  context-size, token-budget, and live-access controls are rejected, and a
  composed query over 128 characters is rejected before dispatch.
- Official X recent search maps bounded date ranges and handle operators; it
  does not provide provider-side image/video understanding.

Freshness and keyword modes are retrieval hints for model-mediated or semantic
providers. They produce an explicit warning when the provider cannot guarantee
the requested ranking semantics.

## Gemini display and reuse limitation

[Google's Gemini API terms](https://ai.google.dev/gemini-api/docs/terms#grounding-with-google-search)
require displaying grounded results with their associated Search Suggestions
and restrict reuse of the results and links. Pi currently returns text and
source URLs, not Google's Search Suggestions widget. No approved text-only
alternative has been verified for this integration. Native routing remains
available, but this is an unresolved display and reuse limitation, not a
claim of compliance. Do not use Gemini grounding responses in the provider
comparison corpus.

## Transient failures

Skip unavailable or incompatible entries before dispatch. After dispatch,
advance only on a known-safe rejection. Treat HTTP 402 as an insufficient-credit
refusal for [Parallel](https://docs.parallel.ai/resources/warnings-and-errors),
[Exa](https://exa.ai/docs/admin/billing),
[DeepSeek](https://api-docs.deepseek.com/quick_start/error_codes) and the
[official X API](https://docs.x.com/x-api/fundamentals/response-codes-and-errors).
Do not generalize that rule to gateways or model-mediated endpoints. Honor
explicit Retry-After windows across products using the same direct credential.
Without a delay, do not guess the reset time: Parallel may only have reserved
funds for concurrent requests.

An authentication error after billable work is not safe. Keyless
Firecrawl may also advance on retryable network or HTTP 5xx failures.
Every attempt shares one deadline and must use a listed route.

Stop on success, cancellation, timeout, malformed responses, reported usage
or uncertain billing. Never fan out or retry a route automatically. Preserve
provider, status, request ID, retry timing and retryability when available.


## Extension ownership

The extension owns:

- provider-neutral search routing and evidence normalization;
- model-registry authentication boundaries;
- direct provider HTTP, bounded responses, cancellation, and error metadata;
- safe direct HTML/text fetching and local AnyDoc document/PDF conversion;
- free FxTwitter retrieval for public X URLs, with a persistent direct-only
  opt-out, and explicitly authorized X reads in the user's existing browser;
- explicit page-bounded PDF extraction through local `pdftotext` when the
  caller requests `maxPages`;
- remote YouTube caption extraction through bounded local `yt-dlp`.

It does not own:

- local repository/filesystem operations (`read`, Bash, `git`, `gh`);
- general browser automation or arbitrary JS-only page execution (the bounded,
  explicitly authorized X reader is the sole browser exception);
- video downloads, frames, OCR, or visual analysis (`yt-dlp`, `ffmpeg`, vision
  workflows); or
- implicit cloning, persistent search storage, or opaque answer synthesis.
