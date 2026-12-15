# React Server Components and Server Actions — plan

Status: Phase 1 implemented (2026-11-12). Phases 2–6 are the plan.

## Goal

Opt-in React Server Components (RSC) for React pages served from ordinary
Elysia routes, plus Server Actions, without changing classic React pages or
any other framework. Classic `handleReactPageRequest` pages keep their
current pipeline byte for byte.

## Where the React pipeline is today (verified against the code)

- **Server render.** `handleReactPageRequest` (src/react/pageHandler.ts)
  `createElement(Page, props)` → `react-dom/server.renderToReadableStream`
  with `bootstrapModules: [index]`, a `bootstrapScriptContent` carrying
  `window.__INITIAL_PROPS__` (+ the dev `$RefreshReg$` buffer), and
  `nonce: readCspNonce()`. The stream goes through
  `injectIslandPageContextStream`, optional `withRegisteredStreamingSlots`
  (`collectStreamingSlots`), and `withPageCacheHeaders`.
- **Hydration indexes.** `generateReactIndexFiles`
  (src/build/generateReactIndexes.ts) writes one index per page in
  `<reactDirectory>/pages` that imports the page and calls `hydrateRoot`
  with `__INITIAL_PROPS__` (`createRoot` on HMR remounts).
- **Bundling.** build() (src/core/build.ts) runs parallel Bun.build passes:
  server (`target: 'bun'`), React client (`target: 'browser'`, `splitting`,
  React externalised to `/react/vendor/*` built by `buildReactVendor`,
  `reactFastRefresh` + dev JSX when HMR is on), non-React client, islands,
  and CSS. `generateManifest` turns outputs into PascalCase keys
  (`<Page>Index`, …); server pages (Svelte/Vue/Angular) are rewritten to
  absolute disk paths.
- **Dev.** `prepareDev` patches `<Page>Index` manifest entries to
  `/@src/…` URLs served by the unbundled module server
  (src/dev/moduleServer.ts); Fast Refresh runs through the patched-Bun
  transpiler (`reactFastRefresh`). Client assets are served from an
  in-memory asset store (`populateAssetStore`) filled from manifest web
  paths plus every `chunk-*` file; `cleanStaleAssets` deletes hashed files
  the manifest no longer names.
- **Production static root.** The build directory is the static root;
  `productionStaticIgnorePatterns` hides `/(react|svelte|…)/server/**`,
  `.map` files and runtime JSON.
- **Nothing RSC-related existed.** No `"use client"`/`"use server"`
  handling, no `react-server` condition anywhere, and no
  `react-server-dom-*` package in node_modules or the Bun cache.

## Key decisions

1. **Flight implementation: `react-server-dom-webpack`, installed by the
   app, not vendored by the framework.** Checked options:
   - `react-server-dom-esm` is a 0.0.1 placeholder on npm.
   - `react-server-dom-parcel`/`-turbopack` are tied to those bundlers'
     runtimes.
   - `react-server-dom-webpack` only needs three globals
     (`__webpack_require__`, `__webpack_chunk_load__`, and in dev
     `__webpack_get_script_filename__`), which generated entries provide on
     top of Bun.build. Its `server.edge`/`client.edge`/`client.browser`
     builds have no webpack runtime dependency (its `dependencies` only serve
     `plugin.js`/`node-register`).

   The Flight server and client reach into React internals, so the package
   must match the app's `react` version. Vendoring one copy into
   `@absolutejs/absolute` would pin every app to it, so it is a peer the app
   installs (`bun add react-server-dom-webpack@<react version>`); the build
   resolves it from the project and fails with that instruction when it is
   missing. **Security:** 19.0.0–19.2.0 have the Flight RCE
   (CVE-2025-55182) and 19.2.1–19.2.2 the follow-up DoS/source-exposure
   fixes; require ≥ 19.2.3 (or the patched 19.0.x/19.1.x lines). The
   build-time check is in ✅: `assertFlightPackage` reads the installed
   `react-server-dom-webpack` version, refuses anything below
   `FLIGHT_MINIMUM_VERSION` with the CVE named, and refuses a version that
   does not equal `react`'s, since the two ship together. Narrower than
   this decision in one way, deliberately: the patched 19.0.x/19.1.x patch
   numbers are not recorded anywhere, so only ≥ 19.2.3 is recognised and
   the error says as much. A version that cannot be read (a workspace
   link) warns rather than failing a build the installed code is fine
   for.
2. **Separate opt-in directory, separate pass.** `reactServerComponentsDirectory`
   (pages directly in `<dir>/pages`). Keeping RSC pages out of
   `reactDirectory` means `generateReactIndexFiles`, the React vendor
   build, Fast Refresh and the module server never see them, so classic
   pages are unchanged. `"use client"` components may import anything,
   including components under `reactDirectory`.
3. **Three Bun.build passes, sequential after the existing parallel
   passes** (src/build/buildReactServerComponents.ts):
   - **react-server** (`target: 'bun'`, `conditions: ['react-server']`,
     splitting): one entry per page. A plugin replaces each `"use client"`
     module with `registerClientReference` proxies (export names from
     `Bun.Transpiler.scan`) and fills a virtual client manifest module. React,
     `react-server-dom-webpack/server.edge` and server components are
     bundled, so the server copy of React never meets the app's runtime copy.
   - **ssr** (`target: 'bun'`): every discovered client module +
     `client.edge` + `react-dom/server`, exporting `renderHtml(flight, opts)`.
     Rendering Flight → HTML inside this bundle keeps client components,
     hooks and react-dom on one React instance regardless of how the app's
     server.ts was bundled.
   - **client** (`target: 'browser'`, splitting): one hydration entry for all
     RSC pages; each client module is a lazy `import()` chunk keyed by module
     id, so a page only downloads the client components its payload names.

   Sequential because passes 2–3 need the client modules pass 1 discovers;
   the cost is only paid when the directory is configured.
4. **Module ids** are a 16-hex sha256 of the project-relative path: stable
   across builds, no file-system layout in the page.
5. **Manifest/asset() model.** `asset(manifest, '<Page>RSC')` → absolute
   path of the page's react-server bundle (server-only, under
   `react/server/rsc/`). A page file whose name already ends in `RSC` is not
   suffixed twice (`pages/HomeRSC.tsx` → `HomeRSC`); its old doubled key
   (`HomeRSCRSC`) stays as a deprecated alias that warns in dev, and when
   `pages/Home.tsx` also exists, `Home.tsx` keeps `HomeRSC`. Shared keys: `ReactServerClient` (web path of the
   hydration entry, so the dev asset store loads it) and
   `ReactServerRenderer` (disk path of the SSR bundle, listed so dev cleanup
   keeps it). A `react-server-runtime.json` next to the page bundles ties a
   page to the renderer/client of the same build. All outputs are content
   hashed and passed to `cleanStaleOutputs`.
6. **Payload inlining.** The Flight stream is tee'd: one branch feeds
   `renderHtml`, the other becomes
   `<script nonce>(self.__absoluteReactServerPayload??=[]).push("…")</script>`
   tags written after each HTML chunk once `<body>` has opened, the rest
   before `</body>` (src/react/serverComponents/flightPayload.ts). Chunks are
   JSON-escaped with `<`, U+2028/2029 also escaped. The hydration entry
   drains the array into a `ReadableStream`, closes it at
   `DOMContentLoaded`, and `hydrateRoot(document, <Root/>)` where
   `Root = () => use(createFromReadableStream(stream))`. No
   `__INITIAL_PROPS__`: page props go to the server component only.
7. **Streaming.** Async server components + `<Suspense>` stream natively
   (Flight rows and React's `$RC` segments interleave with payload
   scripts). The handler keeps the same response wrappers as classic pages
   (`runWithStreamingSlotWarningScope`, `withRegisteredStreamingSlots` when
   `collectStreamingSlots: true`, `withPageCacheHeaders`, ETag buffering).
   `StreamSlot`/`SuspenseSlot` *inside* the RSC tree are Phase 3 (see
   Interop).

## API

```ts
// absolute.config.ts
export default defineConfig({ reactServerComponentsDirectory: './src/rsc' });

// src/rsc/pages/Dashboard.tsx — a server component (async allowed)
export const Dashboard = async ({ userId }: { userId: string }) => { … };

// src/rsc/components/Counter.tsx
'use client';
export const Counter = () => { const [n, set] = useState(0); … };

// server.ts
import { handleReactServerPageRequest } from '@absolutejs/absolute/react';
app.get('/dashboard', () =>
  handleReactServerPageRequest({
    page: asset(manifest, 'DashboardRSC'),
    props: { userId: '42' }
  }));
```

The page component is the export named after the file (the React-page
convention) or the default export.

## Routing

- **Per route:** an RSC page is chosen by calling
  `handleReactServerPageRequest` in an ordinary Elysia handler, exactly like
  the other `handle*PageRequest` functions. Nothing changes for routes that
  use `handleReactPageRequest`.
- **File routes (built).** With `fileRoutes` on, files under
  `<reactServerComponentsDirectory>/routes/` are file routes whose pages
  are server components: `blog/[slug].tsx` serves `/blog/:slug`, nested
  `layout.tsx` files are composed around the page on the server (the root
  one renders `<html>`), and a co-located `[slug].server.ts` supplies
  `load`/`beforeHandle`/`entries` as for any file route. Each route is its
  own react-server entry (`<RouteName>RSC`), served by
  `reactServerFileRoute` through `handleReactServerPageRequest`. Pages get
  `params` and `searchParams` shaped as Next 15 passes them (a promise that
  is also the value). A folder's `error` and `not-found` are react-server
  entries too, rendered with status 500 and 404. A shell error in any RSC
  page now falls back to the route's `error` (or the app's `error.html`)
  before the built-in error page. Details: docs/FILE_ROUTER_PLAN.md, 2.7.
- **Client navigation (Phase 3):** the same handler answers
  `Accept: text/x-component` (or `?__rsc=1` for caches that ignore `Vary`)
  with the raw Flight stream, `Vary: Accept`. The client router
  (`@absolutejs/absolute/react/router` Link interop) fetches the payload,
  `createFromFetch`, and `startTransition`s the root. No separate endpoint
  per page; the URL stays the page URL so auth/cookies/guards on the route
  apply unchanged. Cross-framework navigation (another agent's feature) hands
  off by full document navigation unless both sides are RSC.

## Server Actions (Phase 2)

Built: file-level `'use server'`, called from client components and passed
down as props (2a), and `<form action={serverFn}>` with or without
JavaScript, including `useActionState` (2b). Inline `'use server'` closures
are Phase 4.

- **Every exported action is a public endpoint.** Anyone can call it with
  any arguments, so it checks who is asking and what it was sent, the way a
  route handler would. Only a module's exports are registered; a helper it
  does not export cannot be reached.
- **Where they live.** Action modules must be under
  `reactServerComponentsDirectory`. The build scans that directory for them
  first, so every one is in the react-server build the pages are in; a
  second copy would have module state of its own, and an action would
  change a value the pages never read. A `'use server'` module found
  anywhere else stops the build with an error naming the file. Its helpers
  can be imported from anywhere.
- **Compile.** In the react-server pass the module keeps its code and each
  exported function is registered with `registerServerReference` (the
  module imports itself, which covers default and renamed exports). In the
  ssr and client passes it becomes `createServerReference` stubs; the
  browser's stubs call the endpoint, and React's edge client makes calling one
  during the server render throw. A generated `ReactServerActions` entry
  (in the manifest) maps id → function for the endpoint.
- **Ids.** A hash of the module's path within the project and the export's
  name, truncated to 128 bits. No secret by default, so every server built
  from the same code agrees on every id, with or without a shared build
  directory. When `ABSOLUTE_ACTION_SECRET` is set the hash is an HMAC keyed
  by it, which keeps ids from being worked out from the source; it is not
  access control, since a page that uses an action hands its id to every
  visitor. An unknown id gets a 404 with `x-absolute-action-missing: 1`, and
  the browser's error says the action no longer exists and to reload, the
  usual cause being a deploy while the page was open.
- **Endpoint.** `POST /__absolute/action`, mounted by `prepare()` when the
  directory is set or the manifest has `ReactServerActions` (so it works
  under `absolute start`, whose runtime config does not carry the
  directory). It decodes the arguments with `decodeReply`, calls the action,
  and answers with a Flight stream of the result (`text/x-component`,
  `cache-control: no-store`). A throw rejects the caller's promise and is
  reported through `onServerError` with kind `action`.
- **Same-origin only.** An `Origin` header must be this site's; without
  one, `Sec-Fetch-Site` must be `same-origin`; a request with neither is
  refused, and the 403 names the missing headers. Browsers send one or both
  on every POST, so only scripts are affected, and server code calls an
  action by importing it. The body must be `text/plain` or
  `multipart/form-data` (what React sends): 415 otherwise.
- **Forms without JavaScript.** React's server render gives a form whose
  action is a server action `method="POST"`, an empty `action` (the page's
  own address) and a hidden `$ACTION_ID_<id>` field, or `$ACTION_REF_…`
  fields when arguments are bound to it (`action.bind(null, 10)`, and every
  `useActionState` form, which binds the previous state). `prepare()` reads
  a multipart POST that is a page navigation through a copy of its body; if
  it has one of those fields it runs the action under the endpoint's rules
  (same origin, a known id) and renders the page by sending the request
  through the server again as a GET, so a page registered with `.get` needs
  nothing more. Any other POST reaches its route as it came. The action's
  form state (result, the form's key, the action's id, the bound count) is
  handed to that render under a random per-submission key
  (`formStateRef.ts`), goes into the Flight root beside the page, and is
  given to both React's server render and `hydrateRoot`, so
  `useActionState` shows the result and the page hydrates without a
  mismatch. One generated helper reads the root's two shapes for both. The
  answer is `cache-control: no-store`; an action that throws gets the error
  page (500) and is reported. Refreshing the result page re-submits, as
  with any form post. This path decodes the fields itself, following
  React's `decodeAction`/`decodeFormState`, because those find actions
  through a global module loader that the server render already uses for
  client components.
- **Arguments.** Plain values, as React encodes them. Passing one action to
  another as an argument is refused for now with a 400 saying so.
- **Still to do.** `redirect()` from an action; re-rendering the tree after
  an action called with JavaScript; argument schemas; body-size limits;
  running the action inside the request context (cookies, auth guards); a
  basePath-aware endpoint; encrypted bound closures (Phase 4).

## Interop

- **Islands.** Other frameworks' islands inside an RSC page: the
  `<Island>` server component already renders markup + markers; the RSC
  handler gets `injectIslandPageContextStream` and the islands bootstrap
  like classic pages (Phase 4). A React island inside an RSC page is just a
  `"use client"` component.
- **StreamSlot/SuspenseSlot.** Today they register in the framework's
  module-level registry, which the self-contained SSR bundle would
  duplicate. Phase 3 marks `@absolutejs/absolute/*` external in the ssr
  pass (resolved at runtime from the project) and makes those components
  React-instance-agnostic, then reuses `collectStreamingSlots`.
- **Eden.** Client components call Eden treaty clients as usual (they are
  browser code). Server components call the Elysia app in-process through
  `treaty(app)` — no HTTP hop; documented, not new code.
- **HMR (Phase 3).** Phase 1 already routes an edit under the RSC
  directory (`queueFileChange` → src/dev/reactServerComponentsRebuild.ts)
  to a rebuild of just the RSC pass and swaps the manifest entries, so the
  next request renders the edit; open pages are not pushed (no HMR client
  on RSC pages yet), and a `"use client"` file *outside* the directory still
  takes the classic React path and needs a restart. Planned: inject the HMR
  client from the hydration entry; for a server-component edit it
  refetches the Flight payload and swaps the root in a transition;
  for a `"use client"` edit the client pass is rebuilt with
  `reactFastRefresh` + dev JSX and the module swaps through the existing
  Fast Refresh runtime (`$RefreshReg$` buffer in `bootstrapScriptContent`).
- **Typecheck.** No new types for users beyond the handler input; async
  components need `@types/react` ≥ 19. `absolute typecheck` already covers
  the directory if it is in the app's tsconfig.
- **Prerender/ISR (Phase 5).** The handler's response is plain HTML, so
  `prerender` works once the route is listed; the Flight payload is inside
  the HTML. ISR keeps the payload alongside (`<route>.rsc`) for client
  navigation.
- **CSS (Phase 5, built).** Stylesheets imported by server components,
  layouts, pages and `"use client"` components are linked in `<head>`.
  Every RSC pass loads stylesheets through the app's style plugin
  (`createStylePreprocessorPlugin` with `stylePreprocessors`, `postcss`,
  `browsers`/`autoprefixer`, the same as classic pages), so a CSS module
  gets the same class names in the server render, the HTML and the
  browser. The react-server and SSR passes write a metafile; per page or
  route entry, src/build/reactServerStyles.ts walks the react-server
  import graph depth first in source order, follows each `"use client"`
  module into the SSR graph (where its real source is), and collects the
  stylesheets in first-import order (a route's layouts are imported before
  its page, so the root layout's globals come first). Each stylesheet
  found anywhere is built once, from a generated module that imports it,
  into its own hashed asset under `react/rsc/css/` (Bun's own per-entry
  CSS bundles, which repeat a shared stylesheet in every page, are
  discarded). `react-server-runtime.json` maps each page bundle to its
  stylesheet URLs, and the page handler puts them in the Flight root
  beside the page as `<link rel="stylesheet" precedence="default">`
  elements: React hoists them into `<head>` ahead of the content, holds
  streamed content until they load, and the browser renders the same
  links from the payload, so hydration matches. Each asset also has a
  `ReactServerCSS:<source>` manifest key so the dev asset store serves it.
  In dev a stylesheet edit re-runs the pass (also for a stylesheet outside
  the directory that a page links), and the next request links the new
  asset; pushing it to an open page is Phase 3.
- **absolute compile (Phase 5).** Server bundles are imported by absolute
  path from the manifest like Svelte/Vue SSR bundles; `compile` must embed
  `react/server/{rsc,ssr}` and the runtime JSON. Not verified yet.

## Security summary

- Server component code, data and the react-server bundles never reach the
  browser: bundles live under `react/server/` (hidden by
  `productionStaticIgnorePatterns`; the Phase 1 test asserts a 404), the
  client bundle contains only client modules (test asserts server code is
  absent).
- Every inline script the handler emits carries the CSP nonce
  (`nonceAttr(readCspNonce())`); React gets `nonce` for its own scripts.
  The Phase 1 test runs under `secureHeaders()` and checks every inline
  script tag.
- No Flight payload sent to the browser carries React's debug info, in dev
  or production. React's development Flight server (the
  `process.env.NODE_ENV` the RSC pass defines for `absolute dev`) produces
  it per server component:
  - `name`, `env`, `owner` and timing (`D` rows);
  - `stack`: server stack frames as `[function, file, line, column]`,
    where `file` is an absolute, source-mapped path;
  - `props`: the props the component was called with, where a function
    prop (a `resolve` callback, a render-prop `children`) is serialized as
    `$E` plus the function's source text;
  - replayed server `console` calls (`W` rows).
  In dev, `handleReactServerPageRequest` gives the Flight server a
  `debugChannel` (React 19.2). React then writes all of the above to that
  second stream and leaves only `$<id>` references to it in the payload;
  the browser's Flight client has no debug channel, so it skips them. The
  debug stream goes to the SSR renderer (`renderHtml`'s third argument),
  which reads it on the server and discards it. The page bundle exports
  `developmentFlight` (true when built with the development Flight server)
  so the handler knows to open the channel; production bundles do not.
  Error rows (`E`) stay in the payload, so dev also passes
  `filterStackFrame: () => false`: a server error reaches the browser with
  its name, message and digest and an empty stack, and the full error is
  logged in the terminal by `onError`.
  Trade-off in the browser under `absolute dev`: server components do not
  appear in React DevTools or in owner stacks, and server `console` calls
  print only in the terminal. Client components keep their own dev
  warnings and owner stacks. The Phase 1 test asserts that neither the dev
  nor the production payload contains the project path (raw or realpath),
  `stack`, `props`, `$E` or server code. `absolute dev` is still for local
  development only; do not expose a dev server publicly.
- Action ids, the same-origin check, closures, argument validation: Phase 2 above.
- Known Flight CVEs: version floor in decision 1.

## Phases and exit criteria

1. **Phase 1 — RSC pages (done).** Async server components, `"use client"`
   components, Suspense streaming, inline payload, hydration, CSP nonce, dev
   (`absolute dev`) and production (`absolute build` / `start`).
   *Exit:* tests/integration/server/react-server-components.test.ts green in
   dev and production (Playwright click on the client counter), unit tests
   for payload escaping/injection, packed-tarball e2e in a scaffolded app.
2. **Phase 2 — Server Actions + package hygiene.** Done: the
   `react-server-dom-webpack` optional peer and dev dependency, and file-level
   `'use server'` with the endpoint, same-origin check and ids (2a), and
   forms with and without JavaScript, with `useActionState` (2b).
   *Exit:* Playwright: action mutates server state and re-renders with and
   without JS; forged/unknown id → 404; cross-origin POST → 403.
3. **Phase 3 — Navigation + HMR + slots.** `Accept: text/x-component`
   payload responses, router integration, server/client component HMR,
   StreamSlot/SuspenseSlot inside RSC trees.
   *Exit:* HMR tests edit a server and a client component without a full
   reload and keep client state; navigation test swaps pages without a
   document load.
4. **Phase 4 — Islands + inline closures.** Cross-framework islands in RSC
   pages, inline `"use server"` closures with encrypted bound args.
5. **Phase 5 — Prerender/ISR, compile, CSS.** CSS imported by client and
   server components linked in `<head>` (done, see "CSS" above), prerender,
   `absolute compile`, external server packages (today the react-server
   pass bundles all dependencies, which breaks native addons).
6. **Phase 6 — Docs + scaffold.** create-absolutejs option, README section.

## Phase 1 limitations (known)

- ~~CSS imported from server or client components is not linked.~~
  Linked since Phase 5's CSS work. A stylesheet change still needs a
  reload (no push HMR).
- Binary Flight rows (typed arrays as props) are decoded as UTF-8 text.
- `export *` in a `"use client"` module is not expanded (only direct
  exports become references).
- The react-server pass bundles every dependency; packages with native
  addons need Phase 5's externals.
- No client navigation, no push HMR (edits show on reload), no actions.
