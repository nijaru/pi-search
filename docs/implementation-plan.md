# Remaining implementation priorities

The shipped architecture is maintained in [DESIGN](DESIGN.md), usage in
[README](../README.md), and provider decisions in
[provider-policy](provider-policy.md). Completed implementation history is in
git rather than a second description of current behavior.

## Credential-gated validation

These checks consume quotas or money and never belong to the default offline
suite. Use [live-smoke](live-smoke.md), one deliberately selected backend at a
time. A skipped credentialed check is not evidence that an external contract
works.

- Audit OpenAI Responses and Codex standalone search against current upstream
  contracts: model/auth selection, resolved endpoint routing, citations, hard
  constraints, incomplete streams, cancellation, usage, and rate-limit errors.
- Exercise representative HTML, Markdown, text, JSON, redirects, oversized
  responses, PDFs, and scanned/encrypted failures. Check extraction fidelity
  and stable snapshot paging without adding a browser or remote converter.
- Verify a configured product and credential in isolation. Test route order,
  unsupported filters and credit refusal fallback offline with fixtures rather than
  spending quota to provoke errors.
- Preserve provider-reported Brave quota windows and the distinction between
  local admission/pacing and account billing. A 1 RPS limiter proves neither
  free capacity nor absence of overage.
- Validate hard date/domain/social/media constraints only on documented
  compatible adapters. Do not substitute broad web results for exact X search.
- Check a clean Pi install can resolve pinned local document-conversion native
  dependencies on supported platforms; offline source tests alone do not
  establish installation compatibility.

## Keyless search and extraction follow-up

- Live-smoke Firecrawl keyless REST search with the documented single-direction domain filter. The offline adapter covers the contract and safe quota rejection; live quota behavior should be observed naturally, not induced by exhausting quota. It sends the query and selected domain filter to the hosted provider, never an account credential.
- Live-smoke the optional Firecrawl Local and Cloud HTML extraction paths. Verify public-only browser isolation, cloud forwarding disabled for Local, real response metadata, cancellation and process cleanup. Neither fallback is enabled by default.

## Outside current ownership

- General authenticated browsing, crawling and provider fan-out. Selected X posts/Articles and opt-in Firecrawl HTML extraction are the bounded exceptions documented in the [fetch guide](fetch.md).
- Video downloads/frames, visual analysis, and OCR: use explicit Bash,
  `yt-dlp`, `ffmpeg`, or a dedicated vision workflow.
- Local filesystem/repository work and implicit GitHub cloning: use `read`,
  Bash, `git`, and `gh`.
- Persistent search history, persistent document caches, hidden answer-writing
  agents, and telemetry. The bounded memory-only snapshot store is for stable
  paging, not an index or an archive.
