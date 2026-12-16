# Partial prerendering

Status: Phase 1 implemented (React and Svelte). Phases 2–4 planned.

## What exists today

Two features already exist. Before this work they didn't combine: a page was
either fully pre-rendered or fully dynamic.

**Prerendering and ISR** (`src/core/prerender.ts`)

- With `static: { routes, revalidate }` set, `absolute start` and
  `absolute compile` start the bundled server and fetch each route.
  `routes: 'all'` crawls internal links from `/`.
- Each page is written to `<outdir>/_prerendered/<route>.html`, with
  `<route>.meta` (the render timestamp) and, under `secureHeaders()`,
  `<route>.nonce` (the nonce that render used).
- The `prerendered-pages` plugin in `src/core/prepare.ts` (production only)
  answers `onRequest` from that map, before any route handler runs.
- When `revalidate` is set and a page is older than the interval, the plugin
  serves the stale page. It also calls `rerenderRoute`, which fetches the
  route over loopback with `X-Absolute-Prerender-Bypass: 1` and rewrites the
  file.
- `prerenderNonce.ts` swaps the stored nonce for the request's nonce on
  `<script>`/`<style>` at serve time.

**Streaming slots** (`src/utils/streamingSlots.ts`, `src/core/responseEnhancers.ts`)

- These primitives register a `StreamingSlot` (`{ id, resolve, fallbackHtml,
  errorHtml, timeoutMs }`) through the global registrar
  (`streamingSlotRegistrar.ts`) while the page renders:
  - React `StreamSlot`/`SuspenseSlot`
  - Svelte `StreamSlot`/`AwaitSlot` and `<!-- absolute:stream -->` `{#await}`
    lowering
  - Vue `StreamSlot`/`SuspenseSlot`
  - Angular `StreamSlot`/`DeferSlot` and `@defer` lowering
- The registry is an AsyncLocalStorage (`streamingSlotRegistry.ts`). Page
  handlers turn on collection with `collectStreamingSlots: true`, which runs
  the render inside `withRegisteredStreamingSlots`.
- `appendStreamingSlotPatchesToStream` injects the swap runtime
  (`src/client/streamSwap.ts`) and resolves every slot concurrently with the
  page stream. It writes each result as a
  `<script>__ABS_SLOT_ENQUEUE__(id, payload)</script>` patch before
  `</body></html>`, using the policy's timeouts and size limits. Patches
  carry the request's nonce (`cspNonceRef.ts`).
- The placeholder is `<div id data-absolute-slot>` holding the fallback, so
  slot ids are stable, developer-chosen strings. Svelte's lowered await
  slots use `absolute-svelte-await-N`, numbered per component file.
- HTMX has no streaming slot. Its equivalent is a fragment the page fetches
  after load (`hx-get` with `hx-trigger="load"`).

Before this work, pre-rendering a page with streaming slots resolved every
slot at build time and baked it into the HTML. Rendering on demand resolved
every slot per request, and the server re-rendered the whole page each time.

## Goal

Pre-render a page's static shell at build time (or on revalidate), serve it
from the cache before the route handler runs, and render only its dynamic
holes per request. Stream the holes into the cached shell with the existing
swap runtime and the request's CSP nonce.

## Design

### Marking dynamic holes

- A slot is **dynamic** when it has `dynamic: true`. That's a field on
  `StreamingSlot` and a prop on every slot primitive. In Svelte it's also a
  directive variant, `<!-- absolute:stream dynamic -->`.
- Everything else is static. A static slot on a pre-rendered page resolves
  once, at capture, and its patch is stored in the shell. That's exactly the
  current behaviour, so existing pre-rendered pages don't change.
- A page has no partial-prerender flag. A route listed in `static.routes`
  becomes a partial shell as soon as its render registers a dynamic slot.
- **How the build knows.** It doesn't analyse source. The capture render
  reports the dynamic slots it registered in a response header
  (`X-Absolute-Partial-Holes`, URI-encoded ids). The capture stores them
  next to the shell as `<route>.holes`.
- **Slots that read the request.** Phase 1 relies on the explicit flag. The
  developer has to mark anything that reads cookies, headers or the session.
  Most code reads the request in the route handler and passes it to the slot
  through props or a closure, and nothing can detect that at runtime. Phase 2
  adds detection for the case that can be detected: during capture, a static
  slot's resolver runs inside a tracking scope. If it calls a request-scoped
  accessor (`getCurrentAbsoluteRequest`, the Elysia context getters
  AbsoluteJS wraps, `cookies()`-style helpers), the build:
  - treats the slot as dynamic,
  - drops its patch from the shell, and
  - logs a warning that names the slot, so the developer adds the flag.

  CSP nonce reads are excluded, because every patch reads one.
- **What about hydration?** The shell's hydration props
  (`__INITIAL_PROPS__`, Svelte/Vue state) are captured with it. Per-user data
  must reach the page through dynamic holes, never through page props. This
  is documented as the contract for partial pages.

### Shell capture

- `prerenderRoute` and `rerenderRoute` send `X-Absolute-Partial-Shell: 1`.
  `withRegisteredStreamingSlots` sees that header on the current request
  (`requestContext`) and does three things:
  - Static slots stream and patch into the page as usual.
  - Dynamic slots are left out of resolution, so their placeholders keep the
    fallback. Their resolvers never run at build time, so a slow or
    request-dependent hole costs the build nothing.
  - The swap runtime is injected even when every slot is dynamic, so the
    request-time patches have a runtime to land in.
- The captured file is stored with the same layout as before, plus
  `<route>.holes` (one encoded id per line). A page with no dynamic slot
  gets no `.holes` file and is served exactly as before.
- **Per locale.** With `static.locales`, under `prefix` each locale has its
  own address and so its own shell. Under `negotiate` and `domain` the shell
  key is `(route, locale)`: each non-default locale's shell is captured into
  `_prerendered/_locale/<locale>/<route>.html` with its own sidecars, and the
  serving plugin picks the copy the way the i18n router does (a matching
  host, then the cookie, then Accept-Language), with `Vary: Accept-Language,
  Cookie`. Locale stays part of the cache key, never a hole, because nearly
  all of a localized shell differs between locales. See docs/I18N_PLAN.md,
  "Pre-rendering per locale".
- **ETag and 304.** The composite document is per-request, because its holes
  are, so it can't be revalidated as a whole. Phase 1 sends
  `Cache-Control: private, no-cache`, no `ETag`, and never answers 304.
  Shared caches must not store it. Phase 3's edge mode serves the shell by
  itself, with a strong content-hash `ETag` (the hash is computed once at
  capture and stored in `<route>.etag`). It gets a 304 on `If-None-Match`
  and `Cache-Control: public, no-cache` (or `s-maxage` set to the revalidate
  interval). The holes then come from a separate request that is never
  cached.

### Request time

In the `prerendered-pages` plugin, for a GET whose route has holes:

1. Read the shell. Under `secureHeaders()`, `servePrerenderedPage` restamps
   it with this request's nonce, so the CSP behaviour of fully pre-rendered
   pages carries over unchanged. Split the shell before its closing
   `</body></html>`.
2. Respond at once with a stream that starts with the shell head. Its
   headers are the security headers, `text/html`, `private, no-cache` and
   `x-absolute-partial-prerender: shell`. Time to first byte is the cost of
   a file read, independent of the route handler and of every slot.
3. In the same process, render the route through the app (`app.handle`,
   captured in the plugin's `onStart`):
   - The request is a copy of the visitor's, with their cookies and headers
     and the bypass header.
   - It runs inside `collectPartialHoles`, an AsyncLocalStorage sink shared
     across bundles via `Symbol.for`.
   - `withRegisteredStreamingSlots` sees the sink. It hands over the dynamic
     slots the page registered, cancels the page body and returns 204.
4. Keep the slots whose ids are in `<route>.holes` and resolve them with
   `appendStreamingSlotPatchesToStream`, which applies the same policy,
   timeouts, size limits, error HTML and metrics as normal streaming:
   - It runs under the visitor's request context, so a resolver that reads
     the request sees the visitor's.
   - Each patch is written with the request's nonce, the same nonce the
     shell was restamped with.
   - A hole that doesn't resolve keeps its fallback.
   - A slot registered at request time but missing from the shell has no
     placeholder and is ignored.
5. Append the shell's closing tags.

Failure modes:

- If the holes render throws or redirects, the shell is already sent and
  keeps its fallbacks, and the error is logged.
- A page can't redirect or set a status once the shell is sent, so a
  route's guards run BEFORE it is sent (see "Guards", below).
- If the plugin has no app handle (the app was never started, as with
  `app.handle()` in tests), the route renders fully.

Phase 1 cost: the holes render runs the route handler and the page render to
obtain the slot closures. That work is off the first-byte path but still CPU:
measured on a React page with one dynamic slot, about 60% of rendering the
page from scratch (1.5 ms against 2.3 ms at 500 rows, 8.5 ms against 13 ms at
3000), plus whatever the handler loads for the static parts.

**Route-level holes** remove it (see "Route-level holes" below): a hole
declared beside the route is filled without running the route at all. The
same measurement gives 0.005 ms per request, whatever the size of the page.

Aborting the render once every hole has registered was the other idea and
was not built. Its saving depends on where the slot sits in the page, it
cannot skip the handler, and cutting a render short is a different fragile
thing in each framework.

### Invalidation

- **Revalidate interval.** This reuses ISR. A stale shell is still served
  (holes per request as usual) and triggers `rerenderRoute`, which recaptures
  the shell and rewrites `.html`, `.nonce`, `.holes` and `.meta` together.
  Holes are never cached, so `revalidate` only controls how fresh the
  **static** parts are.
- **On-demand revalidation** (Phase 2). AbsoluteJS has no API for this
  today. Add `revalidatePath(route)` (and `revalidateAll()`), exported from
  `@absolutejs/absolute`, that call `rerenderRoute` for pre-rendered routes
  and dedupe through the same `rerendering` set. Writes go to a temp file
  plus a rename, so a request never reads a half-written shell. Phase 2 also
  exposes an optional authenticated `POST /_absolute/revalidate` endpoint
  (`static.revalidateToken`) for CMS webhooks.
- **Deploys.** A new build re-captures every shell. Shells reference hashed
  assets, so a stale shell never outlives its deploy.
- **Dev.** Dev has no pre-render cache. Dynamic slots stream like any slot,
  so the page renders fully on every request, as before.

### Frameworks

| Framework | Hole primitive | Phase |
| --- | --- | --- |
| React | `StreamSlot`/`SuspenseSlot` `dynamic` | 1 (done) |
| Svelte | `StreamSlot`/`AwaitSlot` `dynamic`, `<!-- absolute:stream dynamic -->` | 1 (done) |
| Vue | `StreamSlot`/`SuspenseSlot` `dynamic` | 2 ✅ |
| Angular | `StreamSlot`/`DeferSlot` `dynamic`, `<!-- absolute:stream dynamic -->` before a native `@defer` | 2 ✅ |
| HTML | `<absolute-island dynamic id>` (see "Dynamic islands") | 4 ✅ |
| HTMX | deferred fragment fetch (below), or `<absolute-island dynamic id>` | 3, 4 ✅ |

Vue and Angular go through the same `withRegisteredStreamingSlots`. For them,
Phase 2 is mostly about passing the prop through and adding tests:

- Vue's `SuspenseSlot` patch payload (`kind: 'vue-suspense'`) is applied by
  its own consumer after hydration.
- Angular's `@defer` lowering has to carry the flag into the generated
  `DeferSlot`.

**HTMX.** HTMX pages don't use streaming slots. A hole there is an element
with `hx-get="/fragment" hx-trigger="load" hx-swap="outerHTML"` around its
fallback, which is already how HTMX defers content. The shell is pre-rendered
with that element in it. The fragment route is an ordinary dynamic route,
never pre-rendered. Phase 3 adds:

- a small helper that renders that element with a stable id, so authors
  don't hand-write it;
- documentation that HTMX partial pages need nothing from the server-side
  hole machinery;
- `X-Absolute-Partial-Shell` handling, so the fragment's fallback is used
  during capture.

The cost is a second round trip in place of an in-document stream, which is
the HTMX model.

## Phases and exit criteria

**Phase 1: React and Svelte, in-process holes (done)**

- `dynamic` on `StreamingSlot`, React `StreamSlot`/`SuspenseSlot`, Svelte
  `StreamSlot`/`AwaitSlot` and `<!-- absolute:stream dynamic -->`.
- Shell capture in `withRegisteredStreamingSlots`; `<route>.holes` written by
  `prerenderRoute`/`rerenderRoute`.
- Shell serving with in-process hole streaming in the `prerendered-pages`
  plugin, with the nonce carried through.
- Exit criteria, all met:
  - Unit tests: capture leaves dynamic slots as fallbacks, resolves static
    ones and lists the holes. Serving sends the shell before a slow hole.
    Each request gets its own holes. Static resolvers don't re-run. Patches
    and shell carry the request nonce. Svelte await and StreamSlot holes
    stream.
  - Integration test under `absolute start` with `secureHeaders()`: TTFB of a
    partial route under 250 ms (measured 3 ms) while the full SSR of the same
    route takes 800 ms or more to first byte. Holes are per-cookie. ISR
    recapture keeps the holes.
  - E2E against a packed tarball in a scaffolded app.

**Phase 2: Vue and Angular, on-demand revalidation, cheaper holes**

- `dynamic` for Vue `StreamSlot`/`SuspenseSlot` and Angular
  `StreamSlot`/`DeferSlot` plus `@defer` lowering.
- `revalidatePath`/`revalidateAll`, atomic shell writes and an optional
  webhook endpoint.
- Request-read detection during capture, with a build warning.
- Cheaper holes: done as route-level holes, not as a render abort.
- Exit criteria:
  - Vue and Angular integration tests matching Phase 1's.
  - A `revalidatePath` test showing the next request gets the new static
    content while holes are unaffected.
  - A capture warning test.
  - A benchmark showing hole-mode CPU per request below a full render: met
    by route-level holes (0.005 ms against 2.3 ms at 500 rows).

**Phase 3: Edge or CDN mode and HTMX**

- `static.partial: { edge: true }` (done, see "Edge mode"): the shell is
  served by itself with a strong `ETag`, a 304 and a public cache policy.
  Holes come from `GET <route>?__absolute_holes` (never cached), as lines of
  JSON read by a tiny loader in the shell — data and not patch scripts, so
  the nonce question below does not arise.
- An HTMX hole helper, and capture handling for it: not built, and not
  needed (see "HTMX pages"). The pattern is documented and tested instead.
- Exit criteria:
  - A shell request returns 304 on a matching `If-None-Match`.
  - The holes endpoint returns only patches, and they carry a nonce valid
    for the shell's policy. That needs a `strict-dynamic` loader, or a hole
    response with its own policy.
  - An HTMX partial page e2e test.

**Phase 4: Per-locale shells and islands**

- When i18n lands, shells are keyed by locale (see Shell capture).
- A dynamic island on an HTML or HTMX page is rendered as a hole: an
  `Island` with `dynamic` server-renders per request into the shell.
- Exit criteria: per-locale capture and serving tests, and a dynamic island
  test on an HTML page.

## Phase 1 API

```tsx
// React
<StreamSlot dynamic id="greeting" fallbackHtml="<p>…</p>" resolve={() => greet(user)} />
<SuspenseSlot dynamic id="cart" fallback={<Skeleton />} resolve={() => loadCart(user)}>
	{(cart) => <Cart cart={cart} />}
</SuspenseSlot>
```

```svelte
<StreamSlot dynamic id="greeting" fallbackHtml="<p>…</p>" resolve={greet} />

<!-- absolute:stream dynamic -->
{#await loadCart(user)}
	<p>Loading…</p>
{:then cart}
	<p>{cart.items.length} items</p>
{/await}
```

```ts
// Angular: the component form, or a comment before a native @defer.
// `<abs-defer-slot dynamic [id]="'cart'" [resolve]="loadCart">…</abs-defer-slot>`
//
// <!-- absolute:stream dynamic -->
// @defer (on timer(0ms)) {
//   <p>{{ cart.items.length }} items</p>
// } @placeholder {
//   <p>Loading…</p>
// }
```

The Angular marker is a comment, not a word inside `@defer ( … )`, because
Angular's template parser rejects any trigger it does not know
("Unrecognized trigger"): a `dynamic` trigger would be an error in every
editor running the Angular Language Service and in Angular's own type check.
A `@defer (hydrate …)` block cannot be a hole, since Angular renders and
hydrates it itself; marking one is a build error. Lowered `@defer` slot ids
now carry a hash of their file (`absolute-angular-defer-<hash>-<n>`), as
Svelte's `{#await}` ids do, so two components on one page cannot share a
hole.

```ts
// absolute.config.ts — unchanged; a listed route with a dynamic slot is partial.
export default defineConfig({ static: { routes: ['/dashboard'], revalidate: 60 } });
// The page must collect slots:
handleReactPageRequest({ collectStreamingSlots: true, Page, index, props });
```

## Route-level holes

A hole can be declared beside its route instead of inside its page. The page
keeps the slot as a placeholder, without a `resolve`:

```tsx
<StreamSlot dynamic id="cart" fallbackHtml="<p>…</p>" />
```

and the route says what fills it, as a function of the visitor's request:

```ts
// A route written by hand: where the routes are defined.
import { defineHoles } from '@absolutejs/absolute';

defineHoles('/dashboard', {
	cart: async ({ request }) => `<p>${await cartCount(request)} items</p>`
});

// A file route: an export of its server module, typed by the route's params.
// routes/blog/[slug].server.ts
export const holes = {
	views: async ({ params }) => `<p>${await viewsOf(params.slug)} views</p>`
};
```

When every dynamic slot of a pre-rendered page has a hole declared this way,
a request for the page is answered from the shell and the resolvers alone.
The route's handler, its `load` and the page render do not run.

A resolver returns HTML, or a component to render to it, of any framework:

```ts
import { holeComponent } from '@absolutejs/absolute';

defineHoles('/dashboard', {
	cart: async ({ request }) =>
		holeComponent.react(CartSummary, { cart: await loadCart(request) })
});
```

`holeComponent.react`, `.svelte`, `.vue` and `.angular` render the component
on its own, the way an island is rendered on the server, so a React page can
have a Svelte hole. The markup arrives as HTML and is not hydrated.

What to know:

- **Guards run before the shell, not before each hole.** A guarded page's
  guards run first (see "Guards"); a resolver is not given the route's
  context, so a hole that shows something private still checks the
  request itself.
- **All or nothing per page.** One dynamic slot the route did not declare
  means the page is rendered to reach it, as before, and every slot is then
  filled in that render. The server says so once per route in its log.
- **One definition.** Where the page is rendered anyway (development, a
  route that is not pre-rendered), a slot is filled by the route's hole and
  not by its own `resolve`, so it shows the same thing everywhere. A slot
  with neither is reported in the log.
- **The request helpers work.** `cookies()` and `headers()` inside a
  resolver read the visitor's request.
- A resolver is given `{ request, params }`. It is not given what plugins
  derive onto a route's context (a session, for instance), because no route
  context exists.
- Slots whose content is rendered by the page's own markup (`SuspenseSlot`'s
  children, a Svelte `{#await}` block, an Angular `DeferSlot`) can be
  declared too, but the resolver's HTML replaces that markup: move it into a
  component and return it with `holeComponent`.

## Edge mode

```ts
export default defineConfig({
	static: { routes: ['/dashboard'], partial: { edge: true } }
});
```

Ordinarily a partial page is one response, the shell and then its holes, and
because the holes are the visitor's the whole response is `private`: no CDN
may keep any of it, and every view reaches the server. In edge mode they are
two responses:

- **The shell**, alone. The same bytes for every visitor, with a strong
  `ETag`, a `304` for a copy that is current, `Cache-Control: public,
  no-cache` and `Vary: Accept`. A CDN keeps it.
- **The holes**, from the same address with `?__absolute_holes`. Each slot's
  content is a line of JSON, sent as it resolves, `private, no-store`. A
  small loader in the shell asks for them and hands each to the slot runtime
  the shell already carries.

It is off by default, because it costs a round trip: the holes start
arriving one request later than they do in the same response. That is a good
trade when a CDN serves the shell from near the visitor, and a loss when
nothing does. It pairs with route-level holes (above), which make the holes
request cost only what the resolvers cost.

Caching:

- `edge: true` has the shell checked on every use. The CDN asks the server
  whether its copy is current and is usually answered with a `304`, so a page
  revalidated on the server is current everywhere at once.
- `edge: { maxAge: 300 }` lets the CDN answer on its own for that many
  seconds (`s-maxage`), which is faster and means a revalidated page can be
  that stale. Browsers still check every time.

What to know:

- **Not with per-request CSP nonces.** A stored page cannot carry a fresh
  nonce, and the shell's inline scripts would need one. An app using
  `secureHeaders()` is served the ordinary way, in one uncached response,
  and says so once in its log.
- **`Vary: Accept` matters.** The page's address also answers requests for
  the page's data (`<Link>` prefetch, `invalidate()`, in-place navigation).
  A CDN that ignores `Vary` will answer those with the shell; the browser
  then falls back to loading the page as a document, which is correct but
  slower.
- The holes are data, not `<script>` patches, so they need no nonce. A slot
  that fails keeps its fallback, as it does in the single response.
- A resolver sees the visitor's address without the loader's marker.

## Dynamic islands

An HTML or HTMX page has no component to put a slot in, so its hole is an
island marked `dynamic`:

```html
<absolute-island dynamic id="cart" framework="react" component="Cart"
	props='{"items":0}'>
	<p>Loading your cart…</p>
</absolute-island>
```

The element's content is the fallback. The pre-rendered shell keeps it, and
each request renders the island server-side and hydrates it, with its props
coming from the route's hole of that `id`:

```ts
defineHoles('/shop', {
	cart: async ({ request }) => ({ items: await cartCount(request) })
});
```

- A hole that fills a dynamic island resolves to the island's props. It may
  still return HTML or a `holeComponent` instead.
- Without a hole of that id, the island renders with the props written on
  the element.
- A page that isn't pre-rendered streams the island in the same way, so it
  shows the same thing either way.
- The shell's `.holes` file records which island each hole renders, so a
  declared hole is filled without rendering the page (the route never runs).
- `id`, `framework` and `component` are required.
- A dynamic island's content is its fallback, so it takes no
  `<absolute-slot>` children.
- Only a top-level island can be dynamic, not one inside another island's
  slot.
- HTML and HTMX pages now go through the same slot registry as framework
  pages (`withRegisteredStreamingSlots`). Their explicit `streamingSlots`
  marked `dynamic` become holes too, and route holes fill them.

Internal: `extractDynamicIslands` (build/staticIslandPages.ts),
`renderIslandHole` (core/dynamicIslands.ts), `encodePartialHoleSlots` and
`readPartialHoleIslands` (core/partialPrerender.ts).

## HTMX pages

An HTMX page needs none of the above. It is an HTML file, and HTMX already
has a way to leave part of a page for later:

```html
<div hx-get="/fragments/cart" hx-trigger="load" hx-swap="outerHTML">
	<p>Loading cart…</p>
</div>
```

That element is a hole. The page is pre-rendered as written, fallback
included (nothing runs HTMX while a page is captured), and `/fragments/cart`
is an ordinary route, answered for each visitor and never pre-rendered. The
cost is the fragment's own request in place of a stream into the document,
which is the HTMX model.

The plan called for a helper to write that element and for capture handling
of it. Neither was built: an HTML file has no step in which a helper could
run, and capture already stores the fallback.

To let a CDN keep such a page, which for an HTMX page is the whole of edge
mode, turn on `static.cache` (below).

## Guards

A pre-rendered page is answered from disk before any route runs, so before
this, a route's guards never saw the visitor — and a guard that redirects an
anonymous visitor refused the pre-renderer too, so the page was never stored
and rendered on every request instead.

Now a guard lets the capture through, and runs for every visitor:

```ts
import { isPrerendering } from '@absolutejs/absolute';

app.get(
	'/account',
	{
		beforeHandle: ({ cookie, redirect }) =>
			isPrerendering() || cookie.session.value ? undefined : redirect('/login')
	},
	() => handleReactPageRequest({ … })
);
```

A file route's `layout.server.ts` guards and its own `beforeHandle` do this
without being asked.

- **How the page is marked.** `isPrerendering()` asked while a page is
  captured (in the temporary pre-render server, or by the running server's
  own signed re-capture) marks it: it is stored with `<route>.guarded`
  beside it. The capture is the server's own request; a visitor cannot make
  `isPrerendering()` true.
- **What a visitor's request does.** For a marked page, the request first
  runs through the app — every hook: `beforeHandle`, `.guard()`, a `derive`
  that refuses, folder guards — and stops at the first page handler it
  reaches (React, Svelte, Vue, Angular, HTML, HTMX), or before a file
  route's `load`. Reaching it means the guards let the visitor through, and
  the stored page (or partial shell) is sent. Anything a guard answers on
  the way — a redirect, a 401 — is the response. A route that answers
  without a page handler runs in full; a 2xx from it counts as through.
- **Cost.** The hooks, plus whatever the handler does before it calls the
  page handler; not the render. Pages that are not marked are served from
  disk exactly as before.
- **Caching.** A marked page is sent `private, no-cache` and never through
  `static.cache` or `partial.edge`: a shared cache keeping it would hand it
  to the next visitor without the guards.
- **A guard that does not ask** still refuses the pre-renderer, so its page
  is rendered per request, as before. The build log names the route and the
  fix when a capture is answered with a redirect, a 401 or a 403.
- The stored page is the one rendered for the pre-renderer. What differs
  per visitor belongs in dynamic slots, as on any partial page.

Internal: `probeGuards`, `guardProbeAnswer`, `PRERENDER_GUARDED_HEADER`
(`src/core/guardProbe.ts`).

## Caching pre-rendered pages: `static.cache`

```ts
export default defineConfig({ static: { routes: ['/about'], cache: true } });
```

Without it a pre-rendered page is sent whole on every request, with a
content type and no cache headers. With it the page carries a strong `ETag`,
is answered with a `304` when the browser's or the CDN's copy is current,
and is marked `Cache-Control: public, no-cache` and `Vary: Accept`.

- `cache: true` has the page checked on every use, so a page revalidated on
  the server is current everywhere at once.
- `cache: { maxAge: 300 }` lets a shared cache answer on its own for that
  many seconds (`s-maxage`). Browsers still check every time.

It applies to every fully pre-rendered page, of any framework. A page with
`dynamic` slots is governed by `partial.edge` instead. Under per-request CSP
nonces (`secureHeaders()`) pages are rewritten for each request and are
served without cache headers, as before; the server says so once in its log.

Internal: `PARTIAL_SHELL_HEADER`, `PARTIAL_HOLES_HEADER`,
`collectPartialHoles`, `readPartialHoles`, `writePartialHoles`
(`src/core/partialPrerender.ts`) and `servePartialPrerender`
(`src/core/partialPrerenderServe.ts`).

## Known limits (Phase 1)

- Unless the route declares its holes (above), the holes render runs the
  route handler and page render each request (off the first-byte path).
- No status or redirect after the shell is sent; guards run before it.
- The shell's hydration props are captured at build time.
- Svelte lowered await-slot ids are numbered per component file. Two
  components that each stream an `{#await}` on one page share an id. This
  predates this work and matters more now, because ids key the holes.
- `<link rel="modulepreload" nonce>` isn't restamped by `prerenderNonce.ts`
  (only `<script>` and `<style>`). This predates this work and affects fully
  pre-rendered pages too.
