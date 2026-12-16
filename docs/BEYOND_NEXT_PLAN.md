# Beyond Next.js: live pages, one cache, typed links, route budgets, proof

Agreed 2026-12-15. Converting a Next app (docs/NEXTJS_MIGRATION_PLAN.md) gets an app to parity.
These five pieces make AbsoluteJS the better place to be, in all four frameworks and
HTML/HTMX alike. Order below; each is its own PR.

## 1. Live pages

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
- *Server.* `cacheTag()` already records a request's tags in the request store. A page answer
  carries them to the browser (a small inline script, beside the page's props) when the app
  turns live pages on (`live: true` in the config, or `live: { path, hub }`). `revalidateTag`
  publishes each tag on a reactive hub (`@absolutejs/sync`'s `createReactiveHub`), and its SSE
  plugin streams events to subscribers. `@absolutejs/sync` is already an optional dependency;
  multi-instance deployments give it a shared bus (sync-adapters' `bus-pg`), as sync does
  today.
- *Browser.* A page that carries tags opens one shared subscription (sync's shared subscriber:
  one connection per browser, not per tab, with reconnect backoff and heartbeat), loaded only
  on such pages. An event for one of its tags runs `invalidateKeepingPage()`, which refreshes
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

## 4. Route budgets

**Goal.** Every route's JavaScript cost is a number you see and a limit you can set.

- A per-route total that follows the route's imports: entry + shared chunks + the islands the
  page renders, raw and compressed (`absolute ls --sizes` today sums by name only).
- `sizeBudgets.routes: { '/': '60kb', '/admin/*': '200kb' }`; `absolute build` prints the table
  and fails over budget.
- The dev toolbar shows the current route's cost.

## 5. Proof

**Goal.** Claims we can show.

- The Next corpus run (scripts/next-corpus/run.ts) checks what the migration plan asks: no
  hydration errors in the console, text compared with `next start`. Results committed per
  Next release.
- Each conversion prints a before/after report: JavaScript per route, time to first byte,
  build time, dev start.
- A public benchmark against Next on the same apps.

## Order

1. Live pages (+ Angular regions). Now.
2. One cache (shares the tags).
3. Route budgets.
4. Typed links and params.
5. Proof, last, because it measures all of the above.
