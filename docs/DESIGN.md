# pi-search design

## Ownership and public boundary

Pi's main model owns query planning, source evaluation, follow-up decisions,
and answer synthesis. The extension retrieves evidence; it does not run a
hidden planner or rewrite the main conversation's provider payload.

Exactly two ordinary Pi tools are registered:

- `web_search`: bounded source results with explicit text provenance.
- `web_fetch`: bounded extraction of a selected URL.

There are no other public tools. Pi owns multi-query orchestration.

Every retrieved text is untrusted. Search results are not proof that the
extension read a page, and a citation is not proof that the cited claim is true.
The search tool explicitly requests evidence only. Provider-generated answers
are not exposed in new tool results; legacy transcripts can still be rendered. It does not promise to
avoid backend-internal synthesis or token charges when a provider requires it.

Usage, arguments, and migration examples live in [README](../README.md).
Routing admission and provider capability decisions live in
[provider-policy](provider-policy.md).

## Module boundaries

| Owner | Responsibility |
| --- | --- |
| `src/index.ts` | Pi registration and resource shutdown |
| `src/provider-registry.ts` | Configured adapter registry, lazy credentials and quotas |
| `src/config.ts`, `src/settings.ts` | User configuration, environment overrides and routing preferences |
| `src/router.ts` | Active-provider preference, ordered eligible search plan, spending admission, execution-context binding |
| `src/search.ts` | Request validation and one sequential plan executor with shared deadline/cancellation and safe fallback |
| Provider adapters | Protocol mapping, auth resolution, transport, provider-specific source/usage interpretation |
| `src/contracts.ts`, `src/search-excerpt.ts`, `src/search-cleanup.ts` | Typed evidence, paired excerpt provenance, normalization/deduplication/citation alignment |
| `src/search-tool.ts`, `src/fetch-tool.ts` | Tool schemas, bounded model text, compact display, reported tool usage |
| `src/fetcher.ts` and extractor modules | Direct retrieval, extraction, extraction bounds, output paging |
| `src/fetch-snapshots.ts` | Immutable bounded session-instance extraction retention |

One configured adapter registry supplies dispatch. The agent sees a static,
task-level schema independent of credentials. There is no provider availability
switchboard or agent-controlled provider/model selection. Native adapter
metadata may be registered without resolving credentials or enumerating models
at startup; a call checks available registry metadata before execution.

## Search execution invariants

- Automatic routing prefers the active provider/API identity and model. It
  matches authentication rather than guessing from model names: API GPT never
  borrows a ChatGPT login merely because one is cached. An automatically
  excluded OpenAI model is not an explicit search-model pin; use an eligible
  same-provider model or approved alternative. A configured primary
  replaces that preference; a configured search model pins only that primary.
- Each plan contains an ordered nonempty list of eligible adapters. User configuration controls backend admission and model selection; agent
  calls cannot override them. Internal explicit selections are strict and
  subject to the same admission policy.
- Model-mediated plan entries bind their execution model explicitly when
  following chat. Off-provider entries select within their own registry
  protocol; they never borrow the active descriptor or primary's model pin.
- Adapters resolve credentials through the supplied Pi model registry. They
  preserve resolved `baseUrl`, headers, and provider environment. Explicit
  authorization values or null deletions win over synthesized bearer headers.
- OpenAI API Responses and ChatGPT/Codex standalone search are separate
  adapters. Subscription access does not imply API credit or known free usage.
- Hard constraints must be supported before dispatch. Coarse capability flags
  handle common constraints; optional pure `validateRequest` hooks reuse
  adapter-owned builders for finer limits such as Parallel date precision and
  DeepSeek composed-query length. Preflight never resolves credentials or
  performs I/O. Explicit primaries fail on unsupported constraints. Empty explicit X scope remains an X request.
- Default automatic web alternatives are keyless Firecrawl, Exa, DeepSeek,
  Brave, and Parallel; dedicated search credentials enable the corresponding
  adapters. X requests instead admit configured official X search after the
  active native path. Unrelated native accounts and Cloudflare require explicit
  selection. A custom ordered list replaces the defaults; explicit metered
  opt-out filters all paid or unknown-cost alternatives, even in that list.
  Unavailable/incompatible alternatives are skipped, so an unused fallback
  cannot block a healthy primary. Execution rechecks changing model
  availability and quota before each attempt.
- One sequential executor advances only after proven-safe failures, with one
  deadline shared across all attempts. The first success ends execution.
  Ambiguous network/timeout, cancellation, malformed, post-dispatch, or billed
  failures cannot advance, even if mislabeled safe. The exception is explicitly
  keyless Firecrawl network errors and retryable HTTP 5xx, which may advance
  only within the same deadline to an already admitted alternative. No fan-out or same-provider
  retries are added.
- OpenAI streaming requires a terminal completed event, supports LF/CRLF SSE,
  and bounds response bytes. Completion-only or partial responses do not count
  as successful search evidence.

## Evidence identity and rendering

A result retains canonical/source URL, title, optional publication date,
provider/upstream/model identity, query, source ID, score, and usage/request
metadata when supplied. Canonicalization preserves opaque percent encoding.
Text and `excerptKind` travel as one typed unit:

- `provider-excerpt`: provider snippet, highlight, or retrieved text; not a
  locally verified page quote.
- `provider-summary`: a provider-generated per-result summary.
- `provider-text`: text whose extraction-versus-synthesis origin is unspecified.

Adapters assign provenance at the field they actually consume. Shared cleanup
never guesses origin from provider identity. Invalid untrusted excerpt metadata
is omitted with a warning while eligible source URLs are retained. Deduplication
and truncation must preserve the text/kind pairing. Whole-answer text has a
separate `SearchAnswer` contract with citations aligned to retained sources.

Model-visible results are readable, sanitized, and byte-bounded. Structured
details retain normalized evidence; display shortening does not alter model
URLs. Fetched content is separate from provider text and identifies its actual
extraction path, final/original URL, timestamp, bounds, and snapshot when kept.

Provider assembly and credential lifecycle are owned by `src/provider-registry.ts`; Pi tool registration and session shutdown stay in `src/index.ts`.

## Alternate HTML extraction

Direct fetch remains the trust boundary and default. Detected access walls and incomplete readable HTML are labeled even without alternate extraction. A successful bounded public
HTML response can use one explicitly configured Firecrawl fallback for empty,
raw-fallback, or JavaScript-shell extraction. X, YouTube, documents, explicit
non-Markdown formats and known access walls are excluded. Firecrawl Local is an
owned, public-only process with cloud forwarding disabled, disposable per-call state, and bounded output/termination; its browser and
network enforcement are upstream responsibilities. Hosted extraction is separate
opt-in and limited to ordinary queryless HTTPS URLs. Neither mode is a way to
retry SSRF, HTTP or redirect failures. Returned content is still untrusted and
uses the same snapshot and paging implementation.

## Fetch resource lifecycle

General fetching uses direct HTTP with DNS-pinned transport (no shared hostname-based connection pool), SSRF/redirect
validation, streamed byte limits, one deadline, and cancellation. HTML
extraction is local. Document conversion runs in a disposable cancellable
subprocess; PDF page limits use `pdftotext`, and YouTube reads captions through
bounded `yt-dlp`. No browser, OCR, crawler, or remote converter is implicit.

X posts/Articles are the reviewed exception: disclosed public FxTwitter reads
are the zero-configuration default; an existing browser login is reused only
after explicit connection consent, in an owned temporary tab. Authenticated
failures never fall back to public extraction. Persistent direct-only policy
wins over tool arguments. Browser controls are target-local, not the direct
transport's DNS-pinned network sandbox. Full limits are in README.

The fetcher extracts once, retains only the existing reachable extraction
range, and slices output afterward. The extension instance owns a memory-only snapshot store for fetch alone.
IDs bind immutable content to the canonical original requested URL and
normalized extraction controls. Omitted paging controls inherit the retained
values; explicit controls must match. Paging changes only offset and page
length and performs no network/browser/DNS work. Invalid, mismatched, expired, or evicted IDs fail
explicitly rather than silently refetching. Live offsets without an ID remain
available and are labeled as such.

Retention has count/byte limits and non-sliding TTL, with lazy expiration and
no background timers. Oversized results are not retained. Search never fetches selected pages on the agent's behalf. Model-visible fetch output includes a usable continuation call for retained pages. Shutdown closes the
store before draining other resources; late completions cannot repopulate it.
Snapshots are not persisted or reconstructed after session replacement/reload.
X access-mode changes govern new external reads, not retained local evidence.
They do not bypass extraction caps or imply complete upstream X coverage.

## Verification

Offline checks cover active-provider/authentication matching, explicit override
precedence, billing admission, strict preflight, ordered safe fallback,
registry-resolved routing/auth, provenance through real adapter normalization,
citation alignment, output bounds, cancellation, and
snapshot identity/expiry/eviction/shutdown. Registration tests exercise the
real index → router → adapter → tool path.
Credential-gated live checks remain separate; they verify external contracts,
not provider quality or latency. See [live-smoke](live-smoke.md).
