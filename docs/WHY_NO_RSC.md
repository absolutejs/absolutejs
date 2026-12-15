# Why AbsoluteJS has no React Server Components

AbsoluteJS does not support React Server Components (RSC), and won't. This was decided by
Alex Kahn and Eugene Graves on 2026-11-28 and confirmed on 2026-12-15, when the RSC code was removed.
Read this before proposing, building or reviving anything RSC-shaped: server components,
`'use client'` / `'use server'` boundaries, Flight payloads, `react-server-dom-*`, or a
`react-server` build pass.

## What RSC offers, honestly

RSC solves real problems. The case for it, as Eugene put it while building it:

- **Code that never ships.** With classic SSR the server renders the HTML, but the browser still
  downloads every component's JavaScript and runs the whole tree again to hydrate it, even the
  parts that never change. A server component's code is never sent; the browser gets its output
  and never hydrates it.
- **Data fetched inside the component** that shows it, instead of in a route handler.
- **Interactive pieces holding server content.** A tabs component, or a "show more" panel,
  needs JavaScript; the long article or big table inside each tab needs none. RSC lets the
  client component take that content as children, already rendered on the server, so only the
  tabs' logic ships.
- **Server actions:** a form calls a server function directly.

## Why we don't want it

- **The boundary is the hard part.** Every file lives in one of two module graphs, and you have
  to know which side each one is on. `'use client'` spreads through imports, and what may cross
  the boundary has rules: serializable props only, no hooks in server components. "This is a
  component, it's frontend, and the backend is a separate folder" is much simpler.
- **Server actions are endpoints outside Elysia.** They're a second, parallel way to define
  server routes, skipping Elysia's validation, hooks and Eden's types.
- **It is React only.** There are no Svelte, Vue or Angular server components. AbsoluteJS is
  multi-framework, and a pattern that gives the same result in every framework is worth more than one that
  works in one.
- **It costs the build.** It needs its own resolve condition, three bundler passes, a Flight
  runtime that reaches into React internals, and CSS, HMR and client navigation reimplemented for
  that pipeline.

## What we do instead

Each RSC benefit comes from something AbsoluteJS already has, and it works in every framework
(`docs/ISLAND_SLOTS_PLAN.md`):

| RSC | AbsoluteJS |
| --- | --- |
| Server components ship no JavaScript | Pages with `client: 'none'`: server-rendered, no page JavaScript; only islands hydrate |
| A client component wrapping server content | Islands with slots: the island is the interactive piece; the page renders the content inside it on the server, in any framework |
| Server actions | Form actions, typed through Eden, schema-validated, working without JavaScript |
| Re-render on the server after a mutation | A form action, then the page refreshes in place, reaching slot content |
| Data fetched where it's shown, streamed | Streaming slots (`StreamSlot`, `SuspenseSlot`) and route `load` |

There's still one boundary: an island's props must serialize. But it is explicit, named, in one
place, and the same in every framework.

## History

- **November 2026.** Eugene built RSC Phases 1–2: pages, server actions, forms without
  JavaScript. In the 2026-11-28 conversation Alex said he fundamentally disagreed with RSC's
  complexity and believed our existing pieces could replace it. Eugene agreed to try islands that
  take server-rendered children plus in-place refresh, and to take RSC out if that worked.
- **Late November.** It worked: island slots and refresh shipped (beta.464–476), and
  `ISLAND_SLOTS_PLAN.md` parked RSC Phases 3–6.
- **December 2026.** RSC file routes and RSC CSS linking were built anyway, by an agent working
  on the Next.js migration that hadn't read that plan. On 2026-12-15 everything RSC was removed,
  and this document was written so it doesn't happen again.

## For the Next.js migration

App Router apps convert to the classic model: file routes, an async page's awaits moved into
`load`, `'use client'` dropped. Where that isn't enough, because of async components below the
page or server-only code in components, the target is islands: the server components become a
page that doesn't hydrate, `'use client'` components become islands, client components wrapping
server content become islands with slots, and server actions become form actions. Never RSC.
