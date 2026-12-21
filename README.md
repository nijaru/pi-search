# pi-search

Give Pi two tools: `web_search` finds sources, and `web_fetch` reads a URL. By default, search uses only your active provider. [Configure search routes](#configuration) to use other accounts or services.

## Install

```sh
pi install npm:@nijaru/pi-search
```

To upgrade an existing install, reinstall an explicit published version
(`pi install npm:@nijaru/pi-search@<version>`) and restart Pi. Pi leaves an
exact version pin in its extension settings unchanged during `pi update`.

Read [Tool-call migration](#tool-call-migration) before upgrading from older
versions. Direct-provider credentials resolve only on first use.

## Use

Ask Pi to look up a topic, then read a source before answering. For example, “Check the Bun docs for how to cancel a subprocess. Cite the relevant page.”

Pi can restrict `web_search` to the documentation site:

```json
{"query":"Bun subprocess cancellation","domains":{"include":["bun.sh"]}}
```

Then it can read the page with `web_fetch`:

```json
{"url":"https://bun.sh/docs/runtime/child-process","maxLength":8000}
```

Search snippets are not verified page quotations. Results distinguish provider
excerpts, generated summaries, and text of unspecified origin. Fetched content
reports its extraction path. Everything retrieved remains untrusted data.
The search row shows the serving provider and product, batch size when
applicable, latency and any reported dollar cost. Missing cost does not mean
free. Expand the row for source details and fallback warnings.

The search tool returns evidence only, with at most eight sources by default
(up to 20 explicitly) and 1,000 characters per excerpt. Backend-generated answers
are not exposed; Pi owns synthesis.

### Search routing

The default route, `native`, makes a separate search request through your
active Pi provider. It matches the provider and API, not the model name.
For example, a Gemini model behind a proxy does not activate Google Search
grounding. With an unsupported or local provider, add a compatible route
below. A cached login or API key alone never adds a route.

Search uses the first available route that supports the request and stops at
the first success. Filters never upgrade a product or change the order. If
no listed route can satisfy the request, search fails. A safe rejection such
as Parallel or Exa HTTP 402 can advance to the next compatible entry. Ambiguous failures
such as timeouts stop the search. See [failure policy](docs/provider-policy.md#transient-failures).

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

```json
{"query":"recent compiler changes","objective":"Prioritize official release notes over commentary","mode":"fresh"}
{"query":"compiler announcement","x":{"includeHandles":["modular"]}}
```

Use `"x": {}` for an unrestricted X search; it is not a general web query.
Use `native` with active xAI, `xai-x` for Grok X search, or `x` for the
official X API.

Date bounds are inclusive. Use UTC calendar dates (`YYYY-MM-DD`) or timestamps
with a timezone and at most three fractional digits. Results carry a warning
when publication dates cannot be verified locally.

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
| `gemini`, `anthropic`, `meta` | Google [grounding](docs/provider-policy.md#gemini-display-and-reuse-limitation), Claude or Meta via Pi's registry |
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

### Optional HTML extraction fallback

Direct, bounded extraction remains the default and labels detected access walls or incomplete readable HTML. To try Firecrawl Local for
HTML that yields no readable article, raw fallback, or a small JavaScript shell,
install the upstream `firecrawl-local` binary and add:

```json
{"fetch":{"firecrawlLocal":true}}
```

On macOS/Linux, the extension owns the subprocess, uses `--public-only` and
`FIRECRAWL_CLOUD=off`, isolates per-call files and saved-login lookup, and bounds its output and lifetime. Firecrawl Local
controls its own network and browser isolation; it does not use pi-search's
DNS-pinned transport. No existing browser session is shared. If you instead
choose `{"fetch":{"allowRemoteExtraction":true}}`, eligible HTTPS page URLs
without queries or custom ports may be sent to Firecrawl's hosted keyless API.
This discloses the URL and consumes hosted quota. Neither option is enabled by
default; if both are set, local takes precedence without automatic cloud
escalation after local errors. The corresponding environment overrides are
`PI_SEARCH_FIRECRAWL_LOCAL=1` and `PI_SEARCH_ALLOW_REMOTE_EXTRACTION=1`.

Alternate extraction is Markdown-only, after a successful public HTML fetch.
It does not override explicit raw/text/HTML requests, X/YouTube readers,
documents, blocked redirects, transport errors, or detected access walls.
The output identifies the extractor and final URL, with the same snapshot
and output limits as ordinary fetch. Internal browser requests are not
included in the direct transport byte and redirect counts.

### Credentials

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

**Credential lifecycle (`0.0.10`+):** Startup validates the file without
executing commands. Direct-provider registration uses
nonempty env keys or validated command references to determine configuration;
Firecrawl keyless has no credential.
Each command runs on its key's first use, at most once per extension instance;
concurrent calls and providers using the same key share its result. Unused keys,
fetch-only sessions, and `/search-x` commands do not run credential commands.
Each command has a 10-second timeout and a 16 KiB stdout limit. Trimmed stdout
becomes the private adapter credential; stderr is discarded. Keys are not written
to `process.env` or logged. Canceling a search stops its wait, not a shared command;
shutdown or `/reload` cancels and drains pending commands. Ordinary subprocess
cleanup uses a dedicated process group on macOS/Linux and `taskkill /t` on
Windows; commands must not launch detached daemons. Windows tree cleanup after
a shell has already exited is best-effort.

A configured command overrides the corresponding inherited variable. Invalid
JSON, unsupported names, or literal/nonstring values fail extension loading.
Command failure, empty stdout, timeout, or excessive output fails the affected
search with a sanitized error—never an env fallback. Failed command results are
also retained until reload. A missing file or omitted entry preserves env
support, including its existing whitespace handling. Configuration and inherited
environment are captured at load time. Restart Pi or run `/reload` to pick up
changes or refreshed keys; there is no per-request refresh. Native provider auth
still resolves through Pi's model registry at request time.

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

### Cloudflare Web Search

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

### DeepSeek Search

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

### Local and virtual models

Search queries have a 2,000-character limit (including ` | ` separators in a batch). The same small task-level schema
is exposed regardless of installed credentials or chat provider; no endpoint
detection or request rewriting is needed.

## Fetch coverage

Pi shows the query or URL and a short execution summary in both views.
Source evidence and normalized metadata stay in the tool result for the agent.
xAI X search accepts bounded handle, date-range, and opt-in image/video-understanding constraints. Use `web_fetch` to inspect selected result pages; search never automatically fetches pages.
`web_fetch` owns direct HTTPS/HTTP fetching with SSRF protection, redirect
validation, response limits, cancellation, Markdown content negotiation, local
Readability/Turndown extraction, and untrusted-content fencing. It also supports:

- Office, document, and text-based PDF URLs through pinned local
  `@firecrawl/anydoc` conversion to structured Markdown: DOC/DOCX, PPT/PPTX,
  XLS/XLSX, ODT/ODS/ODP, RTF, EPUB, CSV, and PDF. Conversion is local, runs
  outside the event loop, and requires no API key or hosted Firecrawl service.
  Each conversion runs in a disposable subprocess with a 30-second deadline,
  bounded IPC, and a 2 MiB UTF-8 Markdown limit. Cancellation kills and joins the
  process. AnyDoc detects scanned/image-only and encrypted PDFs and fails
  explicitly; OCR is not implicit. Subprocess isolation contains native crashes,
  but is not a hard memory sandbox: AnyDoc materializes its result before the
  output check, so a hostile document can still pressure system memory.
- An explicit `maxPages` request uses bounded local `pdftotext`, because
  AnyDoc does not expose page-range selection.
- YouTube captions through bounded local `yt-dlp` with no playlist, cookie, or
  media download behavior.

Use Bash, `git`, `gh`, `yt-dlp`, `ffmpeg`, or a browser workflow for local
files, repository operations, video downloads/frames, OCR, and JS-only pages.

### Stable fetch paging

A fetch may return `snapshotId` and `nextOffset`. Continue that exact extraction
without another network request:

```json
{"url":"https://example.com/article","snapshotId":"<returned-id>","offset":8000,"maxLength":8000}
```

Repeat the original requested URL, not a redirected URL; equivalent URL
spellings (host casing, default port, fragment) identify the same extraction.
Omit extraction controls to inherit them. If you supply `format`, `readable`,
PDF/caption settings, or X options, they must match the retained extraction.
Only `offset` and `maxLength` change its paging. Missing, expired, evicted, or mismatched
snapshots fail explicitly; they never silently refetch. Omit `snapshotId` to
request a fresh live extraction.

Snapshots are memory-only and scoped to one Pi extension instance: at most
8 entries and 16 MiB of accounted payload, expiring 15 minutes after creation.
Reads do not extend expiry. Oversized extractions are not retained. Reload,
shutdown, or session replacement clears the store. Snapshot paging cannot
extend the fetcher's extraction/paging cap. When a snapshot has another page,
model-visible output includes the exact continuation call with the original URL,
ID, next offset and any explicit page length. X disconnect/direct-only changes stop future
browser reads, not access to content already retained in this local instance;
reload or shutdown clears that evidence along with all other snapshots.

### X posts, threads, and Articles

Pass an X/Twitter post or Article URL to `web_fetch`. Public reads use
[FxTwitter](https://docs.fxembed.com/api/introduction/) without keys, an X account,
or configuration. The post ID is sent to FxTwitter; no paid X API or Grok call is
made.
Results identify the extraction path and remain untrusted.

Long posts retain their full supplied text. Articles preserve headings, links,
lists, and embedded code. **Public post reads include conversation retrieval by
default**, with no browser setup, login, or approval prompt:

```json
{"url":"https://x.com/jack/status/20"}
```

The [FxTwitter conversation API](https://api.fxtwitter.com/2/openapi.json)
is paginated automatically, stopping after 8 pages, 200 replies, or a 20-second
conversation deadline. The existing aggregate response-byte limit still applies
(5 MiB by default). Local assembly is capped at 100 author-thread posts, 1,000
graph candidates, and 3 million characters. Repeated or malformed cursors stop
the crawl rather than looping. A later upstream failure or limit returns already
validated evidence with an explicit partial-result notice; caller cancellation
and SSRF failures still reject the request.

Posts are deduplicated, nested replies are connected across pages, and parents
appear before children. Source and parent-post links are retained. Upstream
pages are ranked by likes; reply branches whose parent chains cannot be verified
are omitted with a warning. An invalid selected post or contradictory first-page
author chain still fails rather than guessing which source data is correct.
`xConversation` metadata reports pages read, author/reply counts, the stop reason,
and whether upstream pagination ended. **Exhausted pagination
does not prove that every X reply was returned**: hidden, deleted, protected,
nested, or upstream-omitted replies may still be missing.

To request fewer replies, use `xMode: "public"` with `xReplies` from 0–200.
Zero selects an author-thread-only read (at most two public API calls). Explicit
reply limits require a publishing post URL, not a bare `/i/article/ARTICLEID`
link; bare Article links can supply the Article body but not its conversation.
Public reads never use the browser. Persistent direct-only policy is still
respected, and a previously authorized browser retains its existing priority in
`auto` mode; browser/direct DOM reads include only the selected post.

Conversation coverage is separate from output truncation. Use `offset`/
`nextOffset` for long extracted output, not to bypass conversation crawl limits.
Use the returned `snapshotId` with the original requested URL for stable paging;
omitted extraction controls inherit the retained values. An offset without a snapshot ID refetches
live content, so changing posts or reply rankings can change later pages.
Offsets and character limits use UTF-16 units; use `maxLength` of at least 2 for
emoji and other astral characters.
No media download or paid API is used.

For authenticated access, use your **existing signed-in browser**:

1. Enable remote debugging in `brave://inspect/#remote-debugging` (Chrome:
   `chrome://inspect/#remote-debugging`). This permits local browser control;
   pi-search never enables it for you or restarts your browser.
2. Run **`/search-x connect`** for Brave, or `/search-x connect chrome` or
   `/search-x connect chromium`.
3. Confirm in Pi and approve the browser's native connection prompt.

Automatic X reads now prefer your existing login. No separate profile or browser
installation is needed, and cookies are never copied. Each new connection may
require browser approval; the connection is reused during the Pi session.
An authenticated failure does **not** send the target to FxTwitter. Sign in to
X normally if your login expires, or explicitly choose public mode. Browser and direct HTML reads return only the selected post or Article:
adjacent posts by the same author do not prove a thread relationship. They do
not fetch comments or crawl threads. If multiple profiles
have X tabs open, close the other profiles' X tabs before reading.

- `/search-x status` reports the mode and authorization state.
- `/search-x public` prefers FxTwitter without using the browser.
- `/search-x direct` persistently disables both extra paths. Tool arguments cannot override this user policy.
- `/search-x auto` restores browser-first, otherwise-public routing.
- `/search-x disconnect` revokes extension access while preserving the selected
  mode. Your browser, X login, and remote-debugging setting remain unchanged.

Only the mode and authorized browser name are stored under Pi's agent directory
at `pi-search/x/preferences.json`. The reader attaches only to its own temporary
background tab; existing tabs are not navigated or instrumented. Cancellation
closes the owned tab; shutdown also disconnects without closing your browser.
If the connection drops before tab creation is acknowledged, a blank temporary
tab may remain.

In that temporary tab, requests are limited to HTTPS X/asset hosts and read
operations. Redirects are checked before following, private DNS answers are
rejected, and service workers are bypassed for that tab. A restrictive page
policy blocks frames, workers, and media; WebSockets and popup controls are
blocked. Extraction has an overall deadline, bounded output, and an observed
response-byte limit (20 MiB by default, including the X application's scripts).
This is **not** the direct fetcher's DNS-pinned transport or a browser-wide
network sandbox: it uses your browser's network configuration,
and in-flight traffic can exceed the observed limit before the tab closes.
No posting, liking, or following controls are used.

`xMode: "auto" | "public" | "browser" | "direct"` selects a path for one fetch;
`browser` requires prior user authorization. FxTwitter returns Markdown even when
another format is requested; `outputFormat` reports the actual format.
`/handle/article/POSTID` links work through FxTwitter. Bare `/i/article/ARTICLEID`
links use the supplied page or the authorized browser; Article IDs are never
mistaken for publishing-post IDs. If X hides that page, supply its publishing
post URL instead.

### Tool-call migration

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

## Development

```bash
bun install
bun run check
```

Credential-gated live provider checks are separate; see
[`docs/live-smoke.md`](docs/live-smoke.md). They never run from `bun test`.

Architecture, provider billing policy, and remaining validation priorities are
in [`docs/DESIGN.md`](docs/DESIGN.md),
[`docs/provider-policy.md`](docs/provider-policy.md), and
[`docs/implementation-plan.md`](docs/implementation-plan.md).

`pi-search` is the sole active web extension. Do not install a second web
extension with overlapping tools; the deferred specialty workflows are
intentionally outside this package until a concrete requirement justifies
owning them.

## License

MIT
