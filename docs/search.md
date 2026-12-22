# Search

## Search routing

The default route, `native`, makes a separate search request through your
active Pi provider. It matches the provider and API, not the model name.
For example, a Gemini model behind a proxy does not activate Google Search
grounding. With an unsupported or local provider, add a compatible route
below. A cached login or API key alone never adds a route.

Search uses the first available route that supports the request and stops at
the first success. Filters never upgrade a product or change the order. If
no listed route can satisfy the request, search fails. A safe rejection such
as Parallel or Exa HTTP 402 can advance to the next compatible entry. Ambiguous failures
such as timeouts stop the search. See [failure policy](provider-policy.md#transient-failures).

## Configuration

Set `search.providers` in `~/.pi/agent/pi-search/config.json` (under
`getAgentDir()`). Omit it for `["native"]`. A nonempty ordered list replaces
the default. Include only services you trust with your query and are willing
to pay for. For example, try native search first, then a work Exa account,
then keyless Firecrawl:

```json
{
  "search": {
    "providers": [
      "native",
      {"provider": "exa/lite", "credential": "EXA_WORK_API_KEY"},
      "firecrawl"
    ]
  }
}
```

| Route strings | Search service |
| --- | --- |
| `native` | Active provider only |
| `openai-codex`, `openai` | ChatGPT/Codex standalone search or separately billed OpenAI Responses |
| `gemini`, `anthropic`, `meta` | Google [grounding](provider-policy.md#gemini-display-and-reuse-limitation), Claude or Meta via Pi's registry |
| `xai`, `xai-x` | Grok web or X search via Pi's registry |
| `parallel/turbo`, `parallel/fast`, `parallel/basic`, `parallel/advanced` | Parallel Search product |
| `exa/lite`, `exa/auto` | Exa Search product |
| `deepseek`, `brave`, `x` | DeepSeek Search, Brave Search or official X recent search |
| `firecrawl` | Hosted keyless search, quota-limited; sends the query and optional domain filter |
| `cloudflare` | [Cloudflare Web Search](#cloudflare-web-search) gateway |

Use a product ID, not bare `exa` or `parallel`. Only Exa, Parallel, DeepSeek,
Brave and official X accept the object form. `credential` names an environment
variable or a command in [credentials.json](#credentials), never a secret.
Insert an uppercase account label between the provider and its usual suffix
(`EXA_WORK_API_KEY`, `X_TEAM_API_BEARER_TOKEN`). The example uses only
`EXA_WORK_API_KEY`, never `EXA_API_KEY` or another
account implicitly. Duplicate effective routes are invalid, including a
string and an object naming its default credential. Reload Pi after changes.

Routing is JSON-only. [Remove legacy settings](#tool-call-migration) before
upgrading. Fetch extraction settings are independent of search routes.

## Search options

For example, restrict results to one documentation site:

```json
{"query":"Bun subprocess cancellation","domains":{"include":["bun.sh"]}}
```

The search tool returns evidence only, with at most eight sources by default
(up to 20 explicitly) and 1,000 characters per excerpt. Backend-generated answers
are not exposed; Pi owns synthesis.

The tool advertises query arrays only when a configured route supports batching.
Queries are limited to 2,000 characters, including ` | ` separators in a batch.

Most calls need only a query. Add an optional `objective` when it helps
distinguish the evidence you want from the search terms. Parallel and Exa
receive it as a separate ranking goal; other routes use the query and warn.
Keep private context out of both fields. A ranking goal is not a filter.

For different phrasings of the same question, Parallel can run up to three
related queries in **one request**, with one objective, one set of filters
and one total result limit:

```json
{"query":["rust async drop","rust future cancellation"],"objective":"Find official docs on cancellation when dropping a future"}
```

A one-item array behaves like a string. Two or three distinct terms require
a batch-capable route. Single-query routes are skipped, never called once
per term. If none can handle the whole request, retry with one query.
Results belong to the batch, not to individual terms. Use separate calls for
unrelated questions.

Use `mode: "fresh"` for a recency preference (not a live page refresh),
`domains` or `dateRange` only for required restrictions, and `x` to search X posts:

```jsonl
{"query":"recent compiler changes","objective":"Prioritize official release notes over commentary","mode":"fresh"}
{"query":"compiler announcement","x":{"includeHandles":["modular"]}}
```

Use `"x": {}` for an unrestricted X search; it is not a general web query.
Use `native` with active xAI, `xai-x` for Grok X search, or `x` for the
official X API.

Date bounds are inclusive. Use UTC calendar dates (`YYYY-MM-DD`) or timestamps
with a timezone and at most three fractional digits. Results carry a warning
when publication dates cannot be verified locally.

## Credentials

Direct-provider keys can come from environment variables or from shell
commands in the optional user-only file
`~/.pi/agent/pi-search/credentials.json` (under `getAgentDir()` when
`PI_CODING_AGENT_DIR` is set). For example, with Fnox installed:

```json
{
  "EXA_WORK_API_KEY": "!fnox --config \"$HOME/.config/fnox/config.toml\" --profile pi --no-defaults --if-missing error --non-interactive get EXA_WORK_API_KEY",
  "BRAVE_API_KEY": "!fnox --config \"$HOME/.config/fnox/config.toml\" --profile pi --no-defaults --if-missing error --non-interactive get BRAVE_API_KEY"
}
```

Any shell command that prints a key can be used; Fnox is not a dependency.
The file is a flat object keyed by default credential names (listed below,
including `CLOUDFLARE_API_TOKEN`) or names referenced by route objects.
Values must be nonempty `!<shell command>` references,
not plaintext keys. Do not embed secrets in the commands either.
`CLOUDFLARE_ACCOUNT_ID` and gateway settings remain environment variables;
credentials alone do not enable spending or opt-in providers.

**Treat this file as executable code.** Keep it writable only by your user and
review its commands. No project credentials file is loaded. Commands run with
Pi's permissions and inherited environment, from the agent directory, using
`/bin/sh` on macOS/Linux or `cmd.exe` on Windows—not your interactive Fish
configuration. Use installed executables on Pi's `PATH` or absolute paths;
commands must not require terminal input.

Pi validates the file at startup without running commands. Invalid entries prevent loading. A command overrides its environment variable and runs on first use, with a 10-second timeout and 16 KiB stdout limit. Pi uses trimmed stdout as the key and discards stderr. Commands must not start detached daemons.

Concurrent requests share one lookup per key. Both successes and failures are cached until reload; failures never fall back to the environment. Use `/reload` after editing the file or rotating keys. Restart Pi for changes to its inherited environment. Native provider authentication still uses Pi's registry at request time.

Default credential names for direct search:

```bash
export EXA_API_KEY=...
export DEEPSEEK_API_KEY=...
export BRAVE_API_KEY=...
export PARALLEL_API_KEY=...
export X_API_BEARER_TOKEN=...
```

Brave starts at most one request per second; pacing does not guarantee free capacity.

Native-provider credentials come from Pi's model-registry authentication
context. Anthropic supports API keys, registry-owned bearer headers, and
workload identity federation. It uses Claude's basic `web_search_20250305`
tool, not dynamic filtering. Anthropic Pro/Max subscription search is not
supported; its tokens are rejected before dispatch. Pi's `/login xai`
subscription flow is supported for Grok web/X search.

## Cloudflare Web Search

List `cloudflare` in `search.providers` and configure its upstream gateway:

```bash
export CLOUDFLARE_ACCOUNT_ID=...
export CLOUDFLARE_API_TOKEN=...
export PI_SEARCH_CLOUDFLARE_PROVIDER=exa  # required: exa, linkup, or ceramic
# export PI_SEARCH_CLOUDFLARE_GATEWAY_ID=default
# export PI_SEARCH_CLOUDFLARE_BYOK_ALIAS=default
```

The API token needs **Workers AI Read** and **AI Gateway Read** permissions. Queries are
limited to 1,024 characters and results to 10. Domain/date/social filters and
native-model controls are rejected, not silently dropped. Results identify
both Cloudflare and the configured upstream.

An explicit BYOK alias fails if its stored key is missing. Without an alias,
Cloudflare uses the upstream's stored `default` key when present, otherwise
prepaid gateway credits. See [Cloudflare's API and billing instructions](https://developers.cloudflare.com/web-search/how-to-use/).

[Ceramic's terms §7(n)–(p)](https://www.ceramic.ai/terms-of-service)
restrict result retention and extractability in ways that appear incompatible
with saved/exportable Pi transcripts unless contractually permitted. Clarify
those rights before using Ceramic. Zero Data Retention describes provider
handling, not permission to retain results yourself.

## DeepSeek Search

DeepSeek Search is a direct metered provider. The
adapter composes domain and inclusive publication-date filters into DeepSeek's
documented `site:`, `-site:`, `after:`, and `before:` query operators, and
requests the model-oriented summary rather than full page content; readable
pages remain `web_fetch`'s job. DeepSeek caps queries at 128 characters
including those operators, so a long filtered query is rejected before
dispatch instead of being truncated. Requests that need social, media,
location, context-size, token-budget, or live-access controls are rejected
rather than degraded. Date operators have day granularity, so the provider
window is widened to whole days and a warning is reported; time-of-day bounds
are then enforced locally on results that report a date. Results with a known
publication date are filtered to the requested inclusive range; undated
results remain visible with an explicit warning.

By default the adapter reads `DEEPSEEK_API_KEY` from the environment or the user
credentials command file, like the other direct providers. A DeepSeek login
stored only in Pi's model registry does not register it.

## Tool-call migration

Replace `search.primary` and `search.fallbacks` with one ordered
`search.providers` list. Remove `search.executionModel`, `search.allowMetered`,
`search.preferFree` and `search.braveFreeOnly`. Legacy routing settings are
rejected, including the environment variables `PI_SEARCH_PROVIDER`,
`PI_SEARCH_MODEL`, `PI_SEARCH_FALLBACK_PROVIDERS` and `PI_SEARCH_ALLOW_METERED`.
There is no search model pin. To use only keyless search, set
`{"search":{"providers":["firecrawl"]}}`.

The current search schema accepts only `query`, `objective`, `maxResults`, `domains`,
`dateRange`, `mode`, and `x`. Move `advanced.mode` to `mode` and
`advanced.social` to `x`. Routes belong in user configuration.
Legacy `advanced`, `fetch`, native answer/image/location/
token-budget controls and old flat provider fields are rejected before dispatch.
Use separate `web_fetch` calls rather than source enrichment. Backend answers
are not exposed. `web_research`, Brave Answers, and Parallel Responses have
been removed. Pi owns multi-query orchestration.
