# Deferred server islands

Status: PR 1 (beta.570): React host pages (`<Island defer fallback>`) and
HTML pages (`<absolute-island defer>`), streaming in the same response on
pages rendered per request, fetching while the page parses on pages
rendered for everybody, and the endpoint with its hardening. PR 2
(beta.571): Svelte, Vue and Angular host pages, which always fetch. PR 5
(beta.574): soft navigation, verified on every host page. PR 6
(beta.575): a Vue island's `useServerData` results travel with it. PR 7
(beta.577): slots in a deferred island on React and HTML pages. PR 8
(beta.578): the same on Svelte, Vue and Angular pages. Later PR: riding
on edge mode's holes request.

Parity plan row 3.28.

## Why

Astro's `server:defer` and Next's Partial Prerendering both answer one
problem: a page that is the same for everybody except for one part, such as
the account menu, a cart, or a slow recommendation. Without a way to leave
that part out, either the whole page is rendered per visitor (no caching,
the slowest part holds up the first byte), or the part is fetched by
client code the author writes and wires up by hand.

AbsoluteJS already has islands in every framework, pre-rendering, ISR and
partial-prerender shells. A deferred island is an island whose server
render is left out of the page's first response, with a fallback in its
place, and arrives after.

## Using it

React page:

```tsx
<Island
	component="Cart"
	defer
	fallback={<p>Loading your cart…</p>}
	framework="react"
	props={{ currency: 'EUR' }}
/>
```

HTML page:

```html
<absolute-island defer framework="react" component="Cart" props='{"currency":"EUR"}'>
	<p>Loading your cart…</p>
</absolute-island>
```

Svelte page (no import: the page's `<Island>` is lowered at compile time):

```svelte
<Island framework="react" component="Cart" props={{ currency: 'EUR' }} defer>
	{#snippet fallback()}<p>Loading your cart…</p>{/snippet}
</Island>
```

Vue page:

```vue
<Island framework="react" component="Cart" :props="{ currency: 'EUR' }" defer>
	<template #fallback><p>Loading your cart…</p></template>
</Island>
```

Angular page (the content is the fallback):

```html
<absolute-island defer framework="react" component="Cart" [props]="{ currency: 'EUR' }">
	<p>Loading your cart…</p>
</absolute-island>
```

The island renders on the server for the visitor, inside their request:
`cookies()` and `headers()` read theirs.

## How it arrives

Picked by how the page is rendered (`isDeferredIslandCapture`,
`core/deferredIslands.ts`):

- **A page rendered for this visitor** (a React page without `static`)
  streams the island in the same response, behind a Suspense boundary.
  There is no second request. If the island resolves before the shell is
  written, React sends it in place of the fallback.
- **A page rendered once for everybody** (the pre-render process, an ISR
  re-render or `revalidatePath`, a partial-prerender shell, and every HTML
  page, whose islands the build writes) cannot hold one visitor's island.
  Its placeholder holds the fallback, a signed token and a small inline
  script. The first placeholder's script starts a batch and the request
  goes out on the next task, while the rest of the page is still parsing;
  later placeholders join the batch or start the next one. The answer
  streams one line per island, and each is put in place as it arrives. The
  islands runtime hydrates it from there like any island added to the
  page (its `MutationObserver`).

The placeholder is a `<div data-absolute-defer>`. On a React page its value
is the component's `useId()`, so the browser render finds the same element
and keeps whatever it holds (streamed island, fallback, or fetched island)
as opaque markup, the way a hydrating `Island` keeps its server markup.
Rendered with no server markup to find (a client-side render), it is an
ordinary island marker, which the runtime renders in the browser.

Svelte, Vue and Angular pages always write the placeholder and fetch, even
when rendered per visitor: only React's renderer can stream a boundary in
the same response. Each keeps the placeholder through hydration its own way:

- **Svelte**: the lowering writes the placeholder around the `fallback`
  snippet on the server; the browser template is the same empty slot as
  any island's, which hydration leaves alone. The slot action fills an
  empty slot (a mounting render) with an ordinary marker.
- **Vue**: the placeholder carries Vue's `useId()`, and the browser
  `Island` claims it by that id, as React's does.
- **Angular**: the server `Island` marks its element (`data-abs-defer`),
  and the page's lowering writes the placeholder around the projected
  content, with the request's nonce on the loader. Angular client-renders
  the browser `Island`'s container, so the component adopts its
  placeholder: the first unclaimed one for its component, in document
  order, captured before Angular discards it
  (`captureServerIslandElements`).

A page that never rendered the island never linked its stylesheet, so the
endpoint's answer names it (`style`) and the loader links it, with the
page's nonce, before placing the markup.

The island runtime and the island's stylesheet are injected for a page that
holds only deferred islands too: `islandPageContext.ts` counts
placeholders as islands, and reads their `data-framework` and
`data-component` for the stylesheet link.

## Tokens

A token is the island's component, framework, hydrate mode, persist key
and props, as base64url JSON, signed with HMAC-SHA256 (`signValue` in
`utils/signingSecret.ts`, purpose `deferred-island`) and compared in
constant time. The endpoint renders only what a token names. The props are
readable in the token, as they are in any island's `data-props`; nothing
secret belongs in them.

The key has to be one that the renderer and the checker share, and they are
not always one process: an HTML page's tokens are written by the build, a
pre-rendered page's by the pre-render process
(`core/deferredIslandKey.ts`):

- A build made without `ABSOLUTE_SECRET` writes a random key to
  `<build>/island-signing-key`, kept across builds and never served
  (`serverOnlyStaticFiles.ts`). A deploy of one build needs nothing set.
- A build made with `ABSOLUTE_SECRET` writes none, and the secret signs.
  This is the setting for instances built separately.
- The file wins over the secret when both exist, so a page is always
  checked with the key it was signed with.
- In development the build writes the file as well. A process with neither
  signs with a key of its own, and says so once in production.

A token signed with another key (the key changed under a deployed page) is
answered `stale`; the page reloads once to get fresh tokens, guarded per
path in `sessionStorage`, and a second `stale` leaves the fallbacks.

## The endpoint

`POST /__absolute/islands`, mounted by `prepare()` in dev and production
(`core/deferredIslandEndpoint.ts`). Body `{ "tokens": [...] }`; the answer
is NDJSON, one line per distinct token as its render finishes:

```
{"i":[0],"html":"<div data-island=…>…</div>"}
{"i":[1,3],"stale":true}
{"i":[2],"error":true}
```

`i` lists the placeholders a line is for: a token sent twice is rendered
once.

Hardening:

- Only signed tokens are rendered.
- Cross-site requests are refused: the body must be `application/json`
  (a cross-site form cannot send it, and a cross-site `fetch` needs a
  preflight this route never answers), and a browser that says where the
  request came from (`Sec-Fetch-Site`, else `Origin` against the host)
  must say this site.
- At most 32 tokens; a declared body length of at most 256 KiB; a request
  without a length is refused.
- Each render is bounded by `rendering.timeout`; one that runs out or
  throws answers `error`, and the page keeps that fallback.
- The rate limiter has a default rule for the path, 120 requests a minute
  per client, which an app's own rule for it replaces.
- `cache-control: private, no-store` and `nosniff`.

## Slots

A deferred island takes slots on every host page: React (`slots={{ … }}`),
Svelte (snippets other than `fallback`), Vue (slots other than
`#fallback`), and HTML and Angular (`<absolute-slot name>` children; the
rest of the element is the fallback). Slot content is the page's,
rendered by the page's framework, so its context reaches it, as for any
island (docs/ISLAND_SLOTS_PLAN.md):

- Streamed into a React page: the content follows the island inside the
  Suspense content, with the script that moves it into the island's
  slots as the browser parses it.
- Fetched: the content waits inside the placeholder after the fallback,
  one wrapper per slot, and the placeholder carries
  `data-absolute-slot-key`. The loader hides it while the island loads;
  once the island is in place it gives the island's marker that key and
  moves the content into its slots, before the runtime hydrates it.
  Without JavaScript the content is shown where it was written. On
  Svelte and Vue pages the content sits where the browser's render keeps
  the placeholder as the server wrote it (the empty slot element, the
  claimed placeholder), so hydration leaves it alone; Angular's browser
  `Island` moves the placeholder whole, content included.

## Vue islands that load data

A deferred island renders after the page's head was sent, so a Vue
island's `useServerData` results cannot ride in the page's payload. Each
deferred render gets its own collector instead, and the results travel
with the island:

- Fetched: the endpoint's line carries them as `data`, and the loader
  merges them into `window.__ABSOLUTE_SERVER_DATA__` before it places the
  markup.
- Streamed into a React page: a script just before the island, inside the
  Suspense content, which runs as the browser parses the streamed segment.

Every payload script merges into the global rather than assigning it, so
a page's own payload never replaces one that arrived first. The island
hydrates with the server's value and the browser never calls the fetcher.

## Soft navigation

With `navigation: true`, a soft navigation to a page holding deferred
islands brings them the same way a full load does. The navigation layer
recreates the incoming page's scripts in order, so the inline loader runs
and asks the endpoint for fetched placeholders, and a streamed React page's
Suspense reveal scripts run as they would on a full load. React batches
those reveals, so the island can hydrate in the hidden segment a moment
before the fallback goes. The integration test navigates from a React page
to a streamed React page, a prerendered one, and HTML, Svelte and Vue pages,
in start and dev modes.

## Limits

- An HTML island cannot be both `defer` and `dynamic`. A deferred island
  inside another island's slot content is not lowered yet (HTML and
  Angular pages).
- The same Vue island deferred twice on one page with one token shares
  its `useServerData` results; the first copy to hydrate takes them and
  the second loads in the browser, as a repeated key does on a Vue page.
- A page exported with `absolute export` has no server to ask, and keeps
  its fallbacks.
- On edge mode's partial shells the island is fetched separately rather
  than riding on the holes request. Later PR.
