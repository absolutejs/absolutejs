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
server render plus hydration, with props from a function that runs first. The App Router
needs React Server Components in file routes, which the framework has separately (RSC Phase
1–2 and the file router) but not together yet.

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
| `pages/_document.tsx` | folded into the root layout's `<html>`/`<head>`/`<body>`; no `_document` → a default shell | mechanical |
| `pages/404.tsx`, `pages/500.tsx`, `_error` | `routes/not-found.tsx`, `routes/error.tsx` | move |
| `pages/api/**` | Elysia routes in `server.ts` through `nextApiRoute` | mechanical |
| `next/link` | framework `Link`; an `<a>` child's props move onto `Link`; `legacyBehavior`/`passHref` dropped; `prefetch` mapped | mechanical |
| `next/head` | `<Head>…</Head>` → a fragment: React 19 hoists `<title>`, `<meta>`, `<link>` into the head | mechanical |
| `next/router` | `@absolutejs/absolute/next` | rename |
| `next/image`, `next/script` | framework components (already) | rename |
| `next/dynamic` | `ssr: false` → island; otherwise `lazy` | partial |
| `next/font/google` | `fonts` in absolute.config.ts; `font.className` → the family name | partial |
| CSS modules, global CSS | unchanged (bundled per page, checked 2026-12-15) | none |
| styled-jsx | `<style jsx global>` → `<style>`; scoped `<style jsx>` reported | partial |
| `next.config` | see config.ts; `webpack` reported | partial |
| `middleware.ts` | reported, with the matcher and the Elysia hook to write | report |

## The App Router conversion

Framework first: React Server Components in file routes.
- A route folder of RSC pages is served with `handleReactServerPageRequest`.
- Its server and client components keep their `'use client'` / `'use server'` split.
- Layouts are composed on the server.

Then the converter:

| Next | AbsoluteJS |
| --- | --- |
| `app/blog/[slug]/page.tsx` | `<rsc>/routes/blog/[slug].tsx` (same component, async allowed) |
| `layout.tsx`, `error.tsx`, `not-found.tsx`, `loading.tsx` | same names in the same folders |
| `(group)`, `[...rest]` | same |
| `params` / `searchParams` props (Promises in 15+) | passed in the same shape |
| `export const metadata`, `generateMetadata` | the route's head (route head support) |
| `generateStaticParams` | `entries()` |
| `route.ts` (`GET(request)` …) | Elysia routes calling the same functions |
| `next/navigation` | `@absolutejs/absolute/next` |
| `'use server'` actions | framework server actions (RSC Phase 2) |
| parallel `@slot`, intercepting `(.)`, `template.tsx` | reported |
| `revalidatePath`/`revalidateTag`, `'use cache'` | reported (no counterpart yet) |

Known gaps it inherits from RSC Phase 1:
- CSS imported from server or client components isn't linked.
- There's no client navigation, so `Link` loads the whole document.

These stay listed in the report until RSC Phases 3 and 5 close them.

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

## Order

1. Plan, corpus script, `discover` (both routers). ← now
2. Pages Router: routes, `_app`/`_document`, data functions, api, JSX edits, config, manifest.
   Measured on 16.5 then the older releases.
3. Framework: RSC in file routes (parallel with 2).
4. App Router conversion on top of 3.
5. Studio: run it on import and show the plan.
