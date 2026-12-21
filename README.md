# pi-search

A [Pi](https://github.com/earendil-works/pi) extension with two tools: `web_search` finds sources and `web_fetch` reads a URL. Search uses your active Pi provider by default. Fetch works independently, without a search account.

## Install

```sh
pi install npm:@nijaru/pi-search
```

Run `/reload` in an existing session. To update an unpinned install, run `pi update --extension npm:@nijaru/pi-search` and reload again.

## Usage

Ask Pi:

> Check the Bun docs for how to cancel a subprocess. Read the relevant page and cite it.

Pi shows the query or URL and a short summary:

```text
web_search Bun subprocess cancellation
  Searched · 4 results · parallel/fast · 622ms

web_fetch https://bun.sh/docs/runtime/child-process
  200 OK · 384ms
```

Search shows cost only when the provider reports it. Pi receives the source links, excerpts and fetched text without printing them in the transcript. Search snippets aren't verified quotations. Pi can read the original page and request more of a long document as needed.

## Configuration

If your active provider doesn't support search, or you want a fallback, set `search.providers` in `~/.pi/agent/pi-search/config.json` and run `/reload`:

```json
{
  "search": {
    "providers": ["native", "parallel/fast"]
  }
}
```

This example tries your active provider first, then Parallel using `PARALLEL_API_KEY`. The list replaces the default. Search stops at the first success. Only list services you trust with your queries and are willing to pay for. For keyless, quota-limited search, use `["firecrawl"]` instead.

- [Search](docs/search.md): providers, credentials, filters, query batches and migration from older settings.
- [Fetch](docs/fetch.md): web pages, documents, YouTube captions, X posts and pagination.

**X links:** By default, `web_fetch` sends public X post and Article requests to FxTwitter. Run `/search-x direct` to disable third-party and browser reads. [X access and privacy](docs/fetch.md#x-posts-threads-and-articles)

## Development

```sh
bun install --frozen-lockfile
bun run check
```

Tests run offline. See [live checks](docs/live-smoke.md) for opt-in provider tests, [design](docs/DESIGN.md) for the architecture and [provider policy](docs/provider-policy.md) for routing and billing constraints.

## License

[MIT](LICENSE)
