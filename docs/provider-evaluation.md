# Provider evaluation

`pi-search` chooses providers by capability rather than a permanent vendor
ranking. `scripts/provider-eval.ts` measures normalized observations without
making network calls or judging semantic relevance.

## What to compare

Separate **retrieval quality** (did the results contain the right evidence?)
from **agent quality** (did the agent find, read, and cite it?).
[BrowseComp-Plus](https://texttron.github.io/BrowseComp-Plus/) uses a fixed corpus
with annotated evidence to separate the two. The [Vals Web Search Index](https://www.vals.ai/benchmarks/web_search)
compares model/tool pairings on finance and legal tasks; compare within a model
and count page fetches as well as searches. Neither selects a default for Pi.
Live-web results also risk retrieving published benchmark answers, as
[Brave's vendor study](https://brave.com/blog/search-api-benchmarks/) illustrates.

For routing or tool-surface changes, compare these paths on the same tasks:

- **Native grounding**: convenient with matching credentials, but model tokens,
  search actions, and raw source visibility vary by API.
- **Dedicated search plus selected page reads**: exposes ranked evidence and
  lets Pi choose the next query after seeing the result. Return compact
  source records and read deeper on demand, following the
  [context-engineering guidance](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents).
- **Planned batches or hosted research**: useful comparisons for independent
  queries or long synthesis tasks, not substitutes for a single lookup. Pi
  owns multi-query orchestration with separate `web_search` calls, adapting
  after each result; there is no local batch/research tool.

Hold the main model, task set, wall-time limit, and evidence budget fixed.
Use held-out tasks from the workflows that matter, including fresh releases,
exact filters, primary-source lookups, and questions that need follow-up.
Grade claim support and coverage separately from answer correctness. Track
end-to-end latency, context bytes, tool calls, and reported cost; leave unknown
cost unknown. No live provider ranking was established by the code review.

## Metrics

The evaluator reports, per case and provider:

- result count and unique URL count;
- inspectable HTTP URL rate and provenance coverage;
- title, excerpt, and publication-date coverage;
- hard include/exclude-domain compliance;
- social-result rate for X/Twitter hosts;
- reported usage and latency (token summaries prefer each call's reported total,
  otherwise they sum the available input and output counts); and
- whether the case's explicit requirements passed.

These are contract and evidence metrics, not a universal quality score. Human
or task-specific relevance judgments belong in a separate corpus and should
not be inferred from result counts.

## Workflow

Use the small, repeatable corpus in [`provider-corpus.md`](./provider-corpus.md)
for the Brave/Exa/Parallel comparison. It is deliberately
small and must not become runtime fan-out.

1. Define or select a small task corpus by role: native general search,
   keyword/fresh search, semantic retrieval, objective/context retrieval, hard
   filters, and social/X retrieval.
2. Run one explicit provider smoke at a time with dedicated credentials using
   `docs/live-smoke.md`. Save the structured observation outside the runtime
   package; never add automatic provider fan-out to collect comparisons.
3. Evaluate saved observations:

   ```bash
   bun scripts/provider-eval.ts observations.json
   ```

   The input is an array of `{ "case": ..., "response": ... }` records using
   the normalized `SearchResponse` shape.
4. Compare providers within the same role using evidence quality, freshness,
   hard constraints, context efficiency, latency, cost, quota behavior, and
   failure behavior. Add an adapter only when a required gap is demonstrated.

The evaluator intentionally does not select a default provider, synthesize an
answer, or treat paid and free providers as directly interchangeable. Keep
browser, remote extraction, media, and repository evaluations separate from
this search corpus.
