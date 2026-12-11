# pi-search

Standalone Pi extension for provider-neutral web search and content fetching.
`src/index.ts` registers `web_search` and `web_fetch`; architecture in
`docs/DESIGN.md`, remaining work in `docs/implementation-plan.md`.
Do not add providers or speculative features merely to fill out the package.

## Scope

- `web_search`: evidence with provenance, not an opaque answer; legacy results
  remain renderable. Pi owns synthesis and multi-query orchestration.
- `web_fetch`: bounded, safe extraction from a selected URL.

Provider/model choice and billing admission are user configuration, never
agent-generated arguments (the public schema is task-level). Normal search stops at one successful backend;
sequential safe fallback is not provider fan-out.

## Architecture invariants

- Preserve registry-resolved routing (`selectModelExecution`; OpenAI's
  `selectSearchExecution`): forward `baseUrl`/`env` from
  `getApiKeyAndHeaders` and apply the resolved base URL in each selector, so
  provider endpoint overrides are not replaced by catalog metadata. An
  explicit `authorization` entry (value or `null` deletion) wins over a
  bearer synthesized from the API key.
- Keep Pi registration in `src/index.ts`; reusable contracts and behavior in
  small modules. Route by `ProviderCapabilities` (`src/contracts.ts`), not a
  universal provider ranking or model-name heuristics.
- Normalize results preserving source URL, provider, dates, excerpts,
  request IDs, latency, and cost metadata where available.
- Never silently drop requested constraints: route around unsupported hard
  filters, post-filter only when semantics remain correct, or warn/error.
- Model-mediated providers take an explicit execution context (model
  selection + credential lookup); never read Pi auth state globally. Adapter
  preflight stays pure and precedes credential use.
- Automatic routing follows active provider/API authentication or configured
  dedicated search keys (metered alternatives admitted by default unless the
  user disables them; unrelated native logins and Cloudflare require explicit
  selection). Internal explicit selections are strict and subject to user
  admission; one ordered plan executor, no public provider/model override or
  automatic source enrichment. Detail: `docs/provider-policy.md`.
- Network paths need timeouts, cancellation, redirect/size limits, and SSRF
  protection; credentials only via env/Pi mechanisms, never commit keys,
  cookies, or search history. Remote content is untrusted: isolate prompt
  injection from instructions. Prefer direct HTTP/lightweight extraction
  before heavyweight browser or crawling dependencies.
- Fetching defaults to direct and local. Firecrawl HTML extraction is
  user-opt-in only (public-only Local with cloud forwarding disabled, or
  explicitly enabled queryless HTTPS hosted extraction after successful
  bounded direct retrieval); never escalate security/access failures.
  X posts/Articles are the reviewed exception: FxTwitter is the disclosed,
  zero-configuration public default (no per-request prompt; `/search-x direct` opts out
  persistently); browser reads only after `/search-x connect`, in an owned
  tab reusing the existing login, never falling back to a public service on
  an authenticated failure, and never enabling browser control, importing
  cookies, or changing shared browser settings. Browser extraction is not
  the DNS-pinned sandbox — keep its limits explicit. Other remote extraction
  needs a separate opt-in, privacy, cost, and SSRF review.
  Detail: `docs/DESIGN.md` (§ Alternate HTML extraction, § Fetch resource
  lifecycle).
- Keep benchmarking/evaluation code out of the runtime extension.

## Development

Use Bun and TypeScript:

```bash
bun install
bun run check
```

Tests are deterministic and offline by default; provider integration tests
are explicit, credential-gated, and rate-limit aware. No telemetry,
automatic provider fan-out, hidden retries across paid providers, or
unrelated Pi commands.
