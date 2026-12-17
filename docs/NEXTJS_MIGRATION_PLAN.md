# Moving a Next.js app to AbsoluteJS: plan

Status: plan, 2026-12-15. Work starts on both routers at once (Alex's call).

## Goal

`absolute migrate --apply` turns a Next.js app, from Next 9 to the current 16.5, into an
AbsoluteJS app that builds and serves the same pages. It changes as little of the app's own code
as it can, and it names everything it couldn't convert, with the file and the reason. Studio's
import runs the same engine (IMPORT_AND_MIGRATION_PLAN.md in PAAS, stage 5).

People coming from Next keep routing by file: the target is the opt-in file router
(FILE_ROUTER_PLAN.md), not hand-written Elysia routes. Its conventions are already Next's:
`[param]`, `[...rest]`, `(group)`, nested `layout`, `error`, `not-found`, `loading`, and a
co-located server module whose `load` runs before the render.

## What Next apps use (measured)

The examples in vercel/next.js at six releases (the `examples/` folder at each tag). The
percentage is the share of examples using the feature at least once. The script is in
`scripts/next-corpus/measure.ts`.

| Feature | 9.5 | 12.3 | 13.5 | 14.2 | 15.5 | 16.5 |
| --- | --- | --- | --- | --- | --- | --- |
| Pages Router | 96% | 96% | 89% | 80% | 62% | 57% |
| App Router | – | – | 9% | 18% | 38% | 45% |
| `next/link` | 49% | 47% | 46% | 46% | 47% | 51% |
| `<Link>` with an `<a>` child (pre-13 style) | 48% | 44% | 9% | 7% | 6% | – |
| `pages/_app` | 47% | 56% | 56% | 49% | 45% | 41% |
| `next/head` | 27% | 37% | 36% | 33% | 32% | 29% |
| `next/router` | 25% | 28% | 26% | 23% | 21% | 23% |
| `pages/api` | 17% | 25% | 24% | 23% | 24% | 23% |
| `getStaticProps` | 22% | 22% | 22% | 20% | 20% | 21% |
| CSS modules | 12% | 21% | 23% | 23% | 23% | 22% |
| `pages/_document` | 24% | 23% | 21% | 18% | 16% | 15% |
| styled-jsx | 22% | 18% | 17% | 13% | 11% | 10% |
| `getStaticPaths` | 13% | 13% | 15% | 14% | 15% | 16% |
| `getServerSideProps` | 7% | 12% | 12% | 8% | 8% | 9% |
| `getInitialProps` | 14% | 10% | 9% | 7% | 5% | 3% |
| `next/image` | – | 15% | 19% | 20% | 24% | 26% |
| `next/font/google` | – | – | 4% | 8% | 11% | 14% |
| App: `metadata` export | – | – | 6% | 12% | 29% | 35% |
| App: `'use client'` | – | – | 5% | 10% | 20% | 25% |
| App: async server component | – | – | 3% | 6% | 10% | 11% |
| App: `route.ts` | – | – | 2% | 4% | 6% | 8% |
| `middleware.ts` / `proxy.ts` | – | 1% | 3% | 4% | 4% | 4% |

What it says: the apps stuck on old releases are Pages Router apps, and so are most of 16.5's
own examples. The Pages Router maps almost one to one onto AbsoluteJS's classic React pages:
server render plus hydration, with props from a function that runs first. Most App Router
apps map onto the same model once an async page's awaits move into `load` (see below).

## Shape of the engine

Same split as the rest of `src/migrate`: pure functions return a plan as data (files to
move, write and delete, edits, and findings), and `apply.ts` is the only part that touches disk.
The CLI previews unless `--apply`; Studio shows the plan or applies it, per its setting. A file
the engine can't fully convert is left as it was and reported, never half rewritten.

```
src/migrate/next/
  discover.ts    which router(s), the route table, _app/_document, api, config, deps
  pagesRouter.ts the Pages Router conversion
  appRouter.ts   the App Router conversion
  config.ts      next.config → absolute.config.ts (images, basePath, redirects, headers…)
  manifest.ts    package.json: next out, @absolutejs/absolute + elysia in, scripts
  jsx.ts         the JSX edits (Link's <a> child, next/head children, _app's Component)
```

Plus a small runtime module, `@absolutejs/absolute/next`, so the converted code keeps its own
functions instead of being rewritten. That's the "fix the package" half: `useRouter`,
`usePathname`, `useSearchParams`, `useParams` and `withRouter` over the framework's navigation,
and adapters that run a Next data function or API handler unchanged:

- `fromGetServerSideProps(fn)` and `fromGetStaticProps(fn)` → a file route's `load`.
  - They take `{ props }`, `{ redirect }` and `{ notFound }`, and build Next's context
    (`params`, `query`, `req` and `res` shims, `resolvedUrl`, `locale`).
- `fromGetStaticPaths(fn)` → `entries()`.
- `nextApiRoute(handler)` → an Elysia handler, with `req`/`res` shims for `status`, `json`,
  `send`, `setHeader`, `redirect`, `query` and `body`.

## The Pages Router conversion

| Next | AbsoluteJS | Kind |
| --- | --- | --- |
| `pages/blog/[slug].tsx` | `<react>/routes/blog/[slug].tsx` | move |
| `pages/docs/[...rest].tsx` | `routes/docs/[...rest].tsx` | move |
| `pages/[[...slug]].tsx` | `routes/[...slug].tsx` + `routes/index.tsx` (the file router has no optional catch-all) | move + report |
| `getServerSideProps` | moved to `[slug].server.ts`, `export const load = fromGetServerSideProps(getServerSideProps)` | mechanical |
| `getStaticProps` / `getStaticPaths` | `load = fromGetStaticProps(…)`, `entries = fromGetStaticPaths(…)`; `revalidate` reported | mechanical + report |
| `getInitialProps` | page: `load` calls it; `_app`'s: reported | partial |
| `pages/_app.tsx` | `routes/layout.tsx`: `<Component {...pageProps} />` → `{children}` | mechanical when that is the only use |
| `pages/_document.tsx` | folded into the root layout's `<html>`/`<head>`/`<body>`; no `_document` → a default shell. Rendered on the server only, as in Next (`nextRootLayout({ document: () => import(…) })`), when `<Main />` opens `<body>`: the page hydrates inside `<div id="__next">` and the Document's imports never reach the browser | mechanical |
| `pages/404.tsx`, `pages/500.tsx`, `_error` | `routes/not-found.tsx`, `routes/error.tsx` | move |
| `pages/api/**` | Elysia routes in `server.ts` through `nextApiRoute` | mechanical |
| `next/link` | framework `Link`; an `<a>` child's props move onto `Link`; `legacyBehavior`/`passHref` dropped; `prefetch` mapped | mechanical |
| `next/head` | `<Head>…</Head>` → a fragment: React 19 hoists `<title>`, `<meta>`, `<link>` into the head | mechanical |
| `next/router` | `@absolutejs/absolute/next` | rename |
| `next/image`, `next/script` | framework components (already) | rename |
| `next/dynamic` | `ssr: false` → island; otherwise `lazy` | partial |
| `next/font/google`, `next/font/local` | `@absolutejs/absolute/next/font` (same `className`/`variable`) | mechanical |
| CSS modules, global CSS | unchanged (bundled per page, checked 2026-12-15) | none |
| styled-jsx | `<style jsx>` → `<style>`; losing the scope is noted | partial |
| `next.config` | see config.ts; `webpack` reported | partial |
| `middleware.ts` | reported, with the matcher and the Elysia hook to write | report |
| an import of a name its module doesn't export (webpack warns) | `undefined` with a build warning, as in webpack, instead of a failed build (checked on cms-tina, cms-datocms, with-next-seo 2026-12-16) | none |

## The App Router conversion

Decided 2026-12-15: an App Router app becomes an ordinary AbsoluteJS app (file routes + `load`).
In the 16.5 corpus, 82 of 88 App Router examples have no async component below the page, so the
page's awaits can move into `load` and every component renders as a plain one. Where that isn't
enough (async components below the page, server-only code in components), the target is islands:
server components become a page that doesn't hydrate, `'use client'` components become islands,
client components wrapping server content become islands with slots, server actions become form
actions. Never React Server Components — see `docs/WHY_NO_RSC.md`.

| Next | AbsoluteJS |
| --- | --- |
| `app/blog/[slug]/page.tsx` | `routes/blog/[slug]/index.tsx` (same depth, so imports read the same) |
| `layout.tsx`, `error.tsx`, `not-found.tsx` | same names in the same folders |
| other components in `app/` | same folder, `_`-prefixed (private to the file router) |
| `(group)`, `[...rest]` | same; `[[...x]]` → `[...x]` + an index re-export |
| async page body | the statements before its `return` become `__nextLoad` in `index.server.ts`, `load = nextAppLoad(__nextLoad, ROUTE)`; the page takes what they declared that its JSX uses (`NextLoadedProps<typeof load>`) |
| `params` / `searchParams` | a promise and a value at once: Next 15+ `await params` and Next 13–14 `params.slug` both work |
| `notFound()`, `redirect()` in the body | 404 / 307-308 from `load`, or from the render on a route that renders on the server only (before its first byte) |
| `export const metadata`, `generateMetadata` | the route's `metadata` through `fromNextMetadata` (a layout's in `layout.server.ts`) |
| `generateStaticParams` | `entries = fromGenerateStaticParams(…)` |
| `route.ts` (`GET(request, { params })` …) | Elysia routes per method through `nextRouteHandler` |
| `next/server`, `next/headers` | `NextRequest`/`NextResponse`; `headers()`/`cookies()` read the request being served |
| `next/font/google`, `next/font/local` | `googleFontFamily(…)`, `localFont(…)` (files copied to `public/next-fonts/`); same `className`/`variable` |
| `loading.tsx` | dropped and noted (a route renders once `load` is done) |
| `revalidate`, `dynamic`, `runtime`, … | dropped; `revalidate` noted |
| async component below a page, async layout, async page that returns early or calls hooks | the route renders on the server only (`client = 'none'`, `load = nextServerOnlyLoad(ROUTE)`), its server components as they were — see "The fallback" |
| layout reading `params` | reported (layouts get only `children`) |
| `'use server'` modules | form actions — see "Server actions" |
| inline `'use server'` functions | moved to a generated `'use server'` module, captures bound and signed — see "Server actions" |
| parallel `@slot`, intercepting `(.)`, `template.tsx`, `global-error` | reported |
| `revalidatePath`/`revalidateTag`/`refresh` | pages render on each request; inside an action called from the browser, the page refreshes in place |
| `'use cache'` | reported (no counterpart yet) |
| `.svg` imports under `@svgr` (next.config) | `./file.svg?component`, a React component (imports rewritten, svgr's `ReactComponent` named form included) |

### The fallback

Built 2026-12-15. A route whose server components cannot all be plain components keeps them:
React renders async components on the server, deep ones included, without React Server
Components. The route's `index.server.ts` gets `export const client = 'none'`, so the page ships no
JavaScript of its own, and the conversion's finding names why.

- **`'use client'` components it renders become islands.** Beside each client module the
  conversion writes `Counter.island.tsx`: each component export as
  `nextIsland<ComponentProps<typeof Client.Counter>>('Counter')` (typed as the original, so its
  callers are checked as before), and the entry the registry imports. The route's server modules
  import the `.island` module instead; client modules, and routes that hydrate, keep importing
  the original. `islandRegistry.ts` registers them all and `absolute.config.ts` names it.
- **JSX passed to a client component becomes slots.** An element-valued prop (`children`, or any
  other) is rendered by the page and placed in the island's `<absolute-slot>` of the same name,
  so a `'use client'` panel wrapping server content keeps both.
- **`notFound()` and `redirect()` thrown while the page renders** answer with a 404 or a
  redirect: `NextNavigationSignal` carries a page signal (`core/pageSignal.ts`) that every
  framework's page handler reads when the render fails before its first byte.

Limits, reported or documented: a context provider made an island does not provide to the
islands inside it (reported when a client module creates or provides context); island props are
JSON (a `Date` arrives as a string); a `notFound()` inside a `<Suspense>` that streams after the
first byte cannot change the status; a `'use client'` layout over such a route renders without
JavaScript (reported); components re-exported with `export *` from a client module are not
islands (reported).

### Server actions

Built 2026-12-15. A `'use server'` module stays where it is and runs only on the server.

- **Routes.** The server entry mounts `nextServerActions({ 'app-actions': nextActions0, … })`
  (`@absolutejs/absolute/next`): for each function the module exports, `POST
  /_next/action/<module>/<name>` is a form action (the `form` option: works without JavaScript,
  Post/Redirect/Get, enhanced in place on pages that don't hydrate), and `…/<name>/call` answers
  the action called as a function (same-origin only). The action gets what it would in Next: the
  FormData, bound arguments first. `redirect()` in it redirects; `notFound()` is a 404.
- **Stand-ins.** Beside the module the conversion writes `actions.action.ts`, each export
  `nextAction<typeof Server.create>('/_next/action/…')` (`@absolutejs/absolute/next/action`),
  and the app's pages, layouts and components import it instead; code the server alone runs
  keeps the module. Called, a stand-in posts its arguments (FormData included) and resolves to
  the action's result; `bind(null, id)` works; passed to an island it travels as
  `{ __nextAction: path }` and is a stand-in again inside it.
- **Forms.** Where React runs in the browser, `<form action={create}>` stays as written: the
  stand-in carries React's `$$FORM_ACTION`, as Next's server references do, so the form renders
  posting to the action's route (it works before hydration and without JavaScript) and React
  calls the stand-in once hydrated, with `useFormStatus`, the form reset and `useOptimistic`
  as in Next. Code only the server renders (a route with nothing to hydrate) gets
  `<form {...nextForm(create)}>` (also for `create.bind(…)`, `actions.create`), and
  `formAction={create}` the route with `formMethod="post"`, which the page's form runtime
  enhances in place.
- **`useActionState` without JavaScript.** The form React renders for it carries the hook's key
  (`$ACTION_KEY`); the route flashes the result back with it, and the page renders and
  hydrates with React's `formState`, so the hook shows the result after the round trip and keeps
  it once hydrated, as in Next.
- **Cookies.** `cookies().set()` and `.delete()` in an action or a route handler become
  `Set-Cookie` on its answer, through a redirect too; reads after them in the same action see
  them. Outside one they throw, as in Next.
- **Values.** Arguments, results, bound arguments and captured values keep what JSON cannot
  hold: `undefined`, `Date`, `Map`, `Set`, `BigInt`, `NaN`/`Infinity`/`-0`, `URL`, `RegExp`,
  typed arrays and `ArrayBuffer`, and `Blob`/`File`/`FormData` as arguments (sent as multipart).
  An action that returns JSX (React Server Components) is not supported.
- **Order.** Called from the browser, a page's actions run one at a time in the order called,
  as Next runs them.
- **`useFormAction`.** React's, Vue's, Svelte's (`formAction`) and Angular's form binding take
  a stand-in as well as a route's path: `useFormAction(create)` posts to the action's route,
  and its `data` is the action's result, typed from the action.
- **Revalidation.** `revalidatePath`, `revalidateTag`, `updateTag` and `refresh` mark the running
  action, and the stand-in refreshes the page in place (`invalidate()`) after it.

- **Inline actions.** A `'use server'` function inside a server component moves to a generated
  `'use server'` module beside its file (`page.actions.ts`), with what it captured from the
  component as its first parameters (typed as they were where the type is global; `any`
  otherwise, named in the finding). Where it was, `const remove = nextCapture(removeAction, id)`
  (`@absolutejs/absolute/next`) binds the captured values, encrypted for that action with a key
  from `ABSOLUTE_SECRET` (AES-GCM), as Next encrypts them: the browser can neither read them,
  change them nor move them to another action (403). The module then converts like any other, and a route with one renders on
  the server only, since only the server can sign. Imports only the action used leave the page,
  and the conversion adds `ABSOLUTE_SECRET` to `.env.example` and a note to the README.
- **What an inline action uses.** The file's functions, classes, types and constants (primitives,
  or literals `as const`) are copied into the module. The file's state (a `new Map()`, a client,
  a plain array, a `let`) moves to `page.shared.ts`, which the page and the actions both import,
  so there is still one instance. A variable the file assigns again moves with a setter beside it
  (`export const setHits = (value) => (hits = value)`), since only the module declaring a binding
  may assign it: reads stay as they were (imports are live), and each write in the page and the
  actions becomes a call (`hits += 1` → `setHits(hits + 1)`; `hits++` read as a value keeps the
  old value). The component's functions and classes are
  copied into the action, and what they capture becomes the action's.

- **Default exports.** A module's default export is the action named `default`, as it is keyed
  on the module: routed at `/_next/action/<module>/default`, its stand-in the stand-in module's
  default export, and `import save from './actions'` counts as an action in forms.

Limits: an action cannot return JSX (that needs React Server Components, which AbsoluteJS does
not have).

## How we know it works

The corpus is the test. For every example at 9.5, 12.3, 13.5, 14.2, 15.5 and 16.5:

1. Run the conversion and record what it converted and what it reported.
2. Install, then `absolute build`.
3. Start the app and request every static route and one URL per `getStaticPaths` entry.
   - Each page must answer 200, render without a server error, and hydrate without a console
     error.
4. For a sample, compare each page's visible text with `next build && next start` of the
   original.

The numbers to track: share converted with no report, share that build, share whose pages all
render, share matching Next's text.

At 16.5.2 (all 193 examples, both routers): 67% converted with nothing left by hand, 88% build,
59% render every page, 93% of those compared match Next's text. Many of the rest need a CMS,
database or key the example does not ship. Every example, and what is still open:
[docs/benchmarks/next-corpus-16.5.md](benchmarks/next-corpus-16.5.md).

## Order

1. Plan, corpus script, `discover` (both routers).
2. Pages Router: routes, `_app`/`_document`, data functions, api, JSX edits, config, manifest.
   Measured on 16.5 then the older releases.
3. Framework: file routes that don't hydrate, with islands — the fallback for routes that need it.
4. App Router conversion to file routes + `load`.
5. Older releases (9.5–15.5) through the corpus. ← now
6. Studio: run it on import and show the plan.
