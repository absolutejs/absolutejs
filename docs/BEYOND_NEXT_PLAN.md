# Beyond Next.js: live pages, one cache, typed links, route budgets, proof

Agreed 2026-12-15. Converting a Next app (docs/NEXTJS_MIGRATION_PLAN.md) gets an app to parity.
These five pieces make AbsoluteJS the better place to be, in all four frameworks and
HTML/HTMX alike. Order below; each is its own PR.

## 1. Live pages

**Status 2026-12-16: built** (core/livePages.ts, client/livePages.ts; docs/REVALIDATION.md "Live
pages"). Angular regions built too: the build wraps each `@defer (hydrate never)` block in the
region element (`HydrateRegionComponent`), and the Angular handler renders the regions for a
refresh, so the block's markup is replaced as in every other framework.

**Goal.** A change on the server shows up on every open page that shows that data, in every
tab and for every user, without the app writing any client code, polling, or a third-party
service. RSC cannot do this: its pages only pull.

**The model is the one we already have: cache tags.** The code that reads data calls
`cacheTag('posts')`; the code that changes it calls `revalidateTag('posts')`
(src/core/cacheTags.ts, src/core/revalidate.ts). Today that refreshes pre-rendered pages only.
With live pages the same call also tells every open page that read `posts` to refresh, so
there is no second concept to learn, and Next's `revalidateTag`/`updateTag` in converted apps
(src/next/cache.ts) get it for free.

**How.**
- *Server.* `cacheTag()` already records a request's tags in the request store. With
  `live: true`, a page answer carries them (and its path) to the browser in a JSON script
  written at the end of the document, before the ETag and compression
  (`withPageCacheHeaders`), so tags a streamed render declares late are included.
  `revalidateTag`/`revalidatePath` publish on a hub; `/__absolute/updates` streams events (SSE).
  The hub is in-process; `setLiveHub(liveHubOver(bus))` shares it between instances over a
  Postgres or Redis channel bus from sync-adapters.
- *Browser.* A page that carries topics loads `startLivePages` (built as the
  `AbsoluteLivePages` entry). One tab per browser holds a Web Lock and the one EventSource,
  for every open tab's topics, and passes events on a BroadcastChannel. An event for one of its tags runs `invalidateKeepingPage()`, which refreshes
  in place: new props for the mounted page, `<Hydrate never>` regions re-rendered on the
  server, island props updated, HTML/HTMX pages morphed. Events within a short window
  coalesce into one refresh; a hidden tab refreshes when it is shown again; a navigation
  resubscribes to the new page's tags.
- *Who may listen.* An event carries a tag name and nothing else: the refresh is an ordinary
  request with the visitor's own credentials, so no data reaches anyone who could not already
  load the page. Tag lists are signed with `ABSOLUTE_SECRET` when it is set, so a browser can
  only subscribe to tags a page it was served actually read (no enumerating `user:123`).
- *Granularity.* A tag per record (`post:42`) refreshes only the pages showing that record.

**Proof.** Integration test: two browsers on a page; a POST elsewhere calls
`revalidateTag('todos')`; both show the new item without reloading (React, Vue, Svelte,
Angular, HTML pages and islands). A tag the page did not read does nothing.

**Also.** Angular gets `<Hydrate never>` regions (the one framework without them).

## 2. One cache, visible

**Status 2026-12-16: built** (core/dataCache.ts, core/workerBus.ts, dev/cacheInspector.ts;
docs/REVALIDATION.md "Cached data"). `cached()` in memory, with an optional `@absolutejs/blob` store (S3, R2, disk) shared by
instances, and `connectInstanceBus(bus)` over sync-adapters' channel buses (Postgres LISTEN/NOTIFY)
carrying revalidations between machines; `revalidateTag` clears it; a page reading a cached value carries its tags; `absolute start` relays revalidations
between cluster workers (which also fixed live pages on clustered servers); `next/cache`'s
`unstable_cache`/`cacheLife`/`cacheTag` are real; the dev toolbar has a Cache tab. Not done: "partial"
rendering in the panel.

**Goal.** One caching model with one invalidation call, and a dev panel that shows it.
Next's caching is its most complained-about part: defaults that changed between versions,
four layers that interact.

- A data cache across requests: `cached(fn, { tags, revalidate })` keyed on the arguments,
  in memory per process with an optional shared store (the page stores' S3/Redis interface).
  `revalidateTag` clears it too, so one call clears data, pre-rendered pages and open pages.
- `next/cache`'s `unstable_cache`, `cacheTag` and `cacheLife` become real (today no-ops).
- Dev toolbar panel "Cache": for the current page, the tags it read, whether it was served
  pre-rendered/partial/dynamic and why, its data-cache hits and misses, and what clears each.

## 3. Typed links and params

**Goal.** A broken link or a wrong param is a type error, not a 404 in production.

- `href` on React's and Vue's `Link`, Svelte's `Link` and Angular's link directive is typed
  against the route map (`AbsoluteRouteMap`), with `route()` for params. Literal hrefs to
  unknown paths fail `absolute typecheck`.
- The route map includes Elysia page routes registered by hand (the dead-link audit already
  finds them: `scanRouteRegistrations`), not only file routes.
- Search params: a file route may declare a `query` schema; `route(path, params, { query })`
  and the route's `query` are typed from it.

**Status.** Built: the route map is taken from the app's own Elysia type (`AbsoluteRegister`,
written into `routes.d.ts` from the server entry's exported app or `type App = typeof app`), so
plugin prefixes and groups are exact, not scanned. `RouteHref` types React's and Vue's `Link`
`href`, Svelte's `to` and Angular's `absLink`; `route()` returns one and takes `{ query, hash }`,
`query` typed from the route's Elysia `query` schema (not a new file-route schema). Proven per
framework through `absolute typecheck` (tests/integration/cli/typecheck-typed-links.test.ts).

## 4. Route budgets

**Goal.** Every route's JavaScript cost is a number you see and a limit you can set.

- A per-route total that follows the route's imports: entry + shared chunks + the islands the
  page renders, raw and compressed (`absolute ls --sizes` today sums by name only).
- `sizeBudgets.routes: { '/': '60kb', '/admin/*': '200kb' }`; `absolute build` prints the table
  and fails over budget.
- The dev toolbar shows the current route's cost.

**Status.** Built: `src/build/pageCosts.ts` follows each page's static imports (up front) and
`import()` (later) through the built files, raw and gzipped, for all six page kinds;
`sizeBudgets.pages` (by page name, `*` patterns) fails `absolute build` and
`absolute analyze --check`; `absolute analyze --pages` lists them all; the toolbar's Page panel
reads the last build's report. Keyed by page rather than URL: the build knows pages, and only the
server knows which path renders which page.

## 5. Proof

**Goal.** Claims we can show.

- The Next corpus run (scripts/next-corpus/run.ts) checks what the migration plan asks: no
  hydration errors in the console, text compared with `next start`. Results committed per
  Next release.
- Each conversion prints a before/after report: JavaScript per route, time to first byte,
  build time, dev start.
- A public benchmark against Next on the same apps.

**Status.** Run on Next.js 16.5.2's 193 examples (105 Pages Router, 88 App Router); the report is
[docs/benchmarks/next-corpus-16.5.md](benchmarks/next-corpus-16.5.md), regenerated with
`scripts/next-corpus/report.ts`. 88% build, 61% hydrate with no error, and 93% of the 96 that
both sides served match `next start`'s text. Against `next start` on those 96, medians: 81 KB of
JavaScript per page against 135 KB (less on 94 of them), 0.5 s builds against 3.4 s, dev start
1.0 s against 2.1 s, time to first byte 1 ms against 2 ms. The per-conversion before/after is the
runner's per-example row rather than output of `absolute migrate` itself. The run's misses became
framework fixes (next-connect routes that hung, `<Script>` breaking hydration, island markup,
imported images, `.js` JSX in dev, scan globs, and more); what is still open is listed at the
end of the report.

## Order

1. Live pages (+ Angular regions). Now.
2. One cache (shares the tags).
3. Route budgets.
4. Typed links and params.
5. Proof, last, because it measures all of the above.
