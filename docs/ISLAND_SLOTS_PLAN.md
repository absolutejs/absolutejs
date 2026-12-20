# Server pages, islands with server children, and refresh

Status: slots for React host pages and all four island frameworks
(beta.464); pages that do not hydrate on every framework, with the refresh
reaching slot content (beta.465), and their client bundles left out of the
build (beta.466); slots from HTML pages and from Angular pages using the
plain `<absolute-island>` element (beta.467), and from Angular pages that
import `Island`, with the island-adoption race underneath fixed (beta.468);
React slot content rendered in the page's own tree, with its context
(beta.469); slots from Vue pages, the same way (beta.470), and from Svelte
pages (beta.471): step 3 is complete. Refresh on pages that hydrate
(beta.474) and forms on `client: 'none'` pages (beta.476).
Prototypes for the rest: branches
`proto/island-server-children` and `proto/region-refresh` (28 November
2026). This plan replaced React Server Components, which have since been
removed (see "What happens to RSC" below).

## Why

React Server Components solve real problems, but only for React, with a
mental model most developers find hard: two module graphs, a
`'use client'` boundary, rules about what may cross it, and server actions
that are public endpoints outside Elysia's validation and hooks.

AbsoluteJS already has most of the answer in a form that works in every
framework. This plan fills the two gaps that remained, so the same result
comes from one simple model:

- **The page is rendered on the server** with whichever framework it is
  written in, and can ship no JavaScript at all.
- **Islands are where interactivity lives**, in any framework.
- **Form actions change data** (typed through Eden, schema-validated,
  working without JavaScript), and the page **refreshes in place**.

| RSC | AbsoluteJS |
|---|---|
| Server components ship no JavaScript | `client: 'none'` pages |
| Client component wrapping server content | Islands with slots (this plan) |
| Server actions | Form actions |
| Server re-renders after a mutation | Form action → in-place refresh, reaching slot content (this plan) |
| Streaming server data | Streaming slots |

## The three pieces

### 1. Pages that do not hydrate: `client: 'none'`

The page is rendered on the server and ships no page JavaScript; only its
islands hydrate (the islands bootstrap is injected into any page with
island markers). Vue pages already have this (`client: 'none'`, and the
build skips the page's client bundle by scanning the handler source).

Done for React, Svelte and Angular too (beta.465): `client: 'none'`, with
the page's entry (`index` / `indexPath`) optional, as on Vue. Nothing the
client app reads is sent: no entry, no props (so they need not
serialize), no streamed-slot hold (`__ABS_SLOT_HYDRATION_PENDING__`,
which only hydration would release), and on Angular no request context
or base href. Setting it with `ssr: false` is an error.

The build leaves their client entries out too (beta.466):
`build/scanServerOnlyPages.ts`, Vue's scanner generalised, finds every
page handler call that says `client: 'none'` and the page it names (for
React, the file its `Page` component is imported from, since such a page
has no `index`), and the client pass skips those pages' React index,
Svelte index and page module, and Angular hydration entry. Their server
bundles and CSS stay.

**In dev** such a page gets the small HMR client HTML pages get
(`core/serverOnlyPageHmr.ts`, shared with Vue), marked as a page that
does not hydrate. An update to its framework's code reloads it
(`dev/client/serverOnlyPage.ts`); CSS-only updates and island updates take
their usual paths. The reload waits for the server: Svelte, Vue and
Angular edits reach the browser first and rebuild the server bundle on a
two-second debounce, so an immediate reload got the old page. The client
polls `/hmr-status` until no rebuild for its framework is pending.

### 2. Islands with server-rendered children: slots

An island's component marks where outside content goes with an
`<absolute-slot name="…">` element, rendered empty. The page passes that
content by name, rendered on the server by the page's own framework:

```tsx
<Island
	component="Tabs"
	framework="svelte"
	props={{ labels: ['Article', 'Table'] }}
	slots={{ first: <Article />, second: <Table /> }}
/>
```

```svelte
<absolute-slot hidden={active !== 0} name="first"></absolute-slot>
{#if active === 1}<absolute-slot name="second"></absolute-slot>{/if}
```

**Server.** Each slot's content is rendered to HTML and placed inside the
matching element in the island's markup (`core/islandSlots.ts`). Content
for a slot the island does not render yet (a tab shown later) goes in an
inert `<template data-absolute-slot="name">` at the end of the island.
The content is never in the island's props.

**Browser** (`client/islandSlots.ts`). Just before an island hydrates, the
runtime lifts each slot's content out (and adopts any templates), so the
framework hydrates against the empty element it rendered; just after, the
content goes back. The hydrators hydrate synchronously when an island has
slots (React through `flushSync`, as it already did for translation), so
the browser never paints the gap. The content is then held per island and
slot name. `absolute-slot` is a custom element: when the island throws its
slot element away and makes a new one (a conditional), the new one takes
the content back as it connects. That is what makes it the same for every
framework, with no per-framework hydration code.

Content keeps its identity: switching a tab moves the same nodes, so an
island nested in slot content keeps its state.

**Angular** islands are not hydrated but mounted afresh: their markup is
replaced. The content is lifted right before that replacement, after the
mounter's last `await`, and the `<absolute-slot>` elements Angular renders
take it back as they connect. Angular components that render one need
`schemas: [CUSTOM_ELEMENTS_SCHEMA]` until the `<IslandSlot>` helper.

**The content store is shared by every copy of the module** (a
`Symbol.for` key on `globalThis`). A page that hydrates carries more than
one copy (the islands bootstrap and the page's own bundle), and with a
module-level store the copy that defined the custom element looked in an
empty one: a slot an island rendered later stayed empty. The prototype,
on a page that did not hydrate, had only one copy and could not show it.

**Found in the prototype:**

- Vue's compiler resolves any hyphenated tag as a component and renders an
  unresolved one as an empty comment on the server. `absolute-slot` is now
  in the one shared custom-element list (`utils/vueCustomElements.ts`),
  which replaced three copies of the `absolute-island` check.
- React reuses an element in the same position under a conditional, so
  two slots there need different `key`s. A per-framework `<IslandSlot>`
  helper will set it.

### 3. Refresh reaches slot content

After a successful form action the page already refreshes in place:
a page with a framework app gets new props, and one without (HTML, HTMX,
and now `client: 'none'` pages) is morphed to the server's new HTML,
keeping what was typed, what is open and attached listeners. The morph
leaves islands alone, so slot content would go stale.

`morphIslandSlots` (`client/islandSlots.ts`, called from `morph.ts`): when
the morph reaches an island, each slot's content is morphed against what
the new document has for it. A slot on screen changes in place; one the
island is not rendering (a hidden tab) changes where it is held. The
island's own markup, and islands nested in the content, are left alone.

**On a page that hydrates (beta.474).** Such a page refreshes from new
props: its framework re-renders its own markup, and the islands keep the
markup they hold, so slot content, which the server renders and no prop
describes, stayed as it was. After a props refresh, when the page has
island slots, its HTML is fetched as well and only that content is
brought up to date (`morphIslandSlotsFrom`, `refreshIslandSlotsInPlace`):
the page's outermost islands are paired with the new HTML's in order, and
only when both hold the same islands; islands inside slot content are
reached through the island holding them.

## What the prototypes showed

One integration test (`tests/integration/server/island-server-children.test.ts`
on the prototype branch), 6 of 6 under `absolute start` and `absolute dev`,
no hydration warnings:

- the page ships no page JavaScript; slot content is in the HTML and not
  in the island's props;
- Svelte tabs (one slot toggled with `hidden`, one rendered conditionally),
  React tabs and Vue tabs keep their content through any number of switches;
- a React island nested in slot content hydrates on its own and keeps its
  state while its tab is hidden and shown;
- a form action refreshes data outside islands, in the slot on screen and
  in the slot held, while the tabs stay on the chosen tab and the nested
  island keeps its count; no page load;
- without JavaScript the same form posts and the page returns updated.

With the refresh hook turned off the test fails, so the hook is what the
refresh depends on.

## Work, in order

1. **Done (beta.464): slots on React host pages, for islands in all four
   frameworks**, Angular included (it mounts rather than hydrates; see
   above). `tests/integration/server/island-slots.test.ts`, in dev and
   production, on a page that hydrates.
2. **Done (beta.465): `client: 'none'` for React, Svelte and Angular
   pages**, and the refresh hook (piece 3).
   `tests/integration/server/server-only-pages.test.ts`, dev and
   production, edits in dev included. The build skipping their client
   entries followed in beta.466.
3. **`slots` on the other hosts.** React's shipped with step 1.
   - **Done (beta.467): HTML pages, and Angular pages using the plain
     `<absolute-island>` element.** Inside the element, each
     `<absolute-slot name="…">` child holds that slot's content: the same
     element the island renders empty, so the two sides read alike, and an
     Angular page renders it (bindings included). `core/islandElements.ts`
     lowers the elements for both, by nesting: the old patterns stopped at
     the first `</absolute-island>`, which cut an island short when its
     content held another. `tests/integration/server/island-slots-hosts.test.ts`.
   - **Done (beta.468): Angular pages using the `Island` component.**
     The server `Island` projects its children (`<ng-content>`). In the
     browser, an `Island` written inside another island's slot content
     leaves its island alone: the page's template keeps a copy of that
     content which the outer `Island` never shows, and the copy's
     component had found the live nested island and moved it there.
     Underneath was an older race: Angular discards the server's island
     markup, and the browser `Island` adopts the live island only if it
     is still in the document or the runtime has hydrated it. When
     Angular won, the component wrote a fresh copy from the HTML snapshot,
     and the server's element went on hydrating on detached nodes (with
     slots, its nested islands too: React reported an "early update").
     The server's island elements are now kept by reference from the
     first moment anything looks for them (client/preserveIslandMarkup.ts)
     and the component adopts the real one wherever it is.
     `tests/integration/server/angular-island-slots.test.ts`, against a
     built dist/.
   - **Done (beta.470): Vue pages.** The `<Island>`'s named slots
     (`<template #first>…</template>`) are rendered in the page's own
     render, so what the page `provide`s reaches them, and moved into the
     island the way React's are (core/islandSlotSources.ts). The browser's
     `<Island>` renders the marker as an array whenever it has slots: the
     server brackets its array in fragment markers, and once the script
     has removed the wrappers the document must hold what the browser
     renders. `tests/integration/server/vue-island-slots.test.ts`.
   - **Done (beta.471): Svelte pages.** An `<Island>` with children
     declares its slots as snippets (`{#snippet first()}…{/snippet}`;
     anything outside a snippet is `default`). The page's `<Island>` is
     lowered at compile time (`svelte/lowerIslandSyntax.ts`), now by a
     scanner that respects quotes and braces and matches `</Island>` by
     nesting, so islands nest inside snippet bodies. On the server each
     snippet's body is rendered after the island, in the page's own
     render (the page's `setContext` reaches it), with the move script;
     the client template drops it, since slot content is not hydrated.
     Both wrap the island in a one-item `{#each}`: on the server it draws
     a key per render (one occurrence inside an `{#each}` renders many
     times), and in the browser it is empty, so the hydration markers
     match once the script has removed the wrappers. Self-closing islands
     are lowered exactly as before.
     `tests/integration/server/svelte-island-slots.test.ts`.
   - **Done (beta.469): React slot content sees the page's context.** It
     was rendered in a separate React render, so a provider above the
     `<Island>` (a theme, a router) did not reach it. React has no way to
     write raw HTML around live children, and no way to render apart with
     the parent's context, so the content is now rendered in the page's
     own tree, right after the island (one wrapper per slot), and an
     inline script moves it into the island's slots while the page loads
     (`core/islandSlotSources.ts`): the pattern React's own streaming uses
     for a Suspense boundary's late content. A boundary inside slot
     content resolves where the content now is; a slot the island does
     not render yet is held hidden inside its marker (not in a template,
     whose content is outside the document). The refresh's parsed page
     and a soft navigation's incoming page run no scripts, so both call
     the same function. Without JavaScript the content stays after the
     island, in slot order, or exactly in place with `noscriptSlots`
     (item 7).
   - **Done (beta.474): a refresh on a page that hydrates updates slot
     content.** See piece 3 above.
4. **Done (beta.567): `<IslandSlot name>` per framework.** `IslandSlot`
   from the React and Vue entries, `svelte/IslandSlot.svelte`, and
   `IslandSlotComponent` from `angular/components`, whose selector is
   `absolute-slot` itself, so an Angular island imports it instead of
   adding `CUSTOM_ELEMENTS_SCHEMA`. React, Vue and Svelte take `name` and
   `hidden` and key the element by its name; in Angular `name` is a plain
   attribute (`[attr.name]` when it changes). Angular's has no inputs or
   host bindings on purpose: a host binding on a package component ran in
   the package's copy of Angular during a production server render of an
   Angular island, not the copy the island's view belongs to, and failed
   with `lView` null (template bindings, as `CsrfFieldComponent` has, did
   not). Cause found and fixed in beta.569: a production Angular island's
   server module left `@absolutejs/absolute/angular/components` a bare
   import, loaded from `node_modules` with its own `@angular/core`, and
   the build never made a linked copy of it, because its entry only
   re-exports the components and the islands registry's folder was not
   scanned. Now it is scanned, a barrel entry counts, and the island's
   module imports the linked copy, so a package component's `inject()`
   and host bindings run in the island's Angular. The bug the React `key`
   was for is fixed in the element instead, for every framework: a slot
   whose `name` changes in place puts its content back and takes the new
   name's. Slot names are still plain strings: checking them against the
   island (a wrong name a compile error on both sides) is a later piece,
   built on the typed `<Island>` registry.
5. **Done (beta.476): forms on `client: 'none'` pages.** Such a page now
   carries `<meta name="absolute-page" content="server-only">` in every
   mode, and the default islands bootstrap enhances its
   `<form data-absolute-action>` forms when it sees it, so an app writes
   no bootstrap of its own. Only those pages: an HTML page or a page that
   hydrates decides for itself, as before. Enhancing a form twice is now
   a no-op (an app's own `enhanceForms()`, a soft navigation re-running
   the bootstrap), since a form enhanced twice submitted twice.
6. **Checked: an island inside slot content that renders later** (a tab
   not shown at first) works when it appears, with no change needed. On a
   React page the island waits in the hidden holder and moves into the
   tab; on an HTML or Angular page it comes out of its template and the
   runtime's observer hydrates it. Either way it keeps its state when the
   tab is switched away and back. The React and HTML/Angular host suites
   check it in dev and production.
7. **Done (beta.568): an opt-in `<noscript>` fallback.** `noscriptSlots`
   on a React, Vue or Svelte page's `<Island>` (`noscript-slots` in a Vue
   template) adds a `<noscript>` copy of the island with each slot's
   content in place, and a style that hides the normal island and its
   content; a slot the island does not render follows the island in the
   copy. The content is sent twice, which is why it is opt-in. Vue and
   Svelte render the copy's content in the page's own tree, so `provide`
   and `setContext` reach it; React renders it separately, so context
   from above the island is missing in the copy only. With JavaScript the
   relocation script removes the copy before anything hydrates, and a
   refresh drops it from the fetched page before parsing (its style's
   nonce is the response's, which the live page's CSP would report).
   HTML and Angular pages place slot content on the server already.

Each piece is a PR with tests in dev and production, like the prototypes.

## Limits, on purpose

- Slot content does not hydrate. Interactivity inside it comes from
  islands nested in it.
- On a page that does hydrate, slots still work, but the content is part
  of the page's framework tree and ships with it; the JavaScript saving
  needs `client: 'none'`.
- A refresh used to replace a page's data and not its islands' props.
  Since the island props work (client/islandPropsUpdates.ts), every host
  gives its islands their new props, and they keep their state.

## What happens to RSC

React Server Components (pages, server actions, forms without JavaScript,
`useActionState`; beta.461–462, later file routes and CSS linking) were
removed on 2026-12-15: the RSC build pass and its plugins,
`src/react/serverComponents/`, the action endpoint, RSC file routes, the
`reactServerComponentsDirectory` config key and the optional
`react-server-dom-webpack` peer. AbsoluteJS will not have RSC; this plan
is what replaces it. See [WHY_NO_RSC.md](./WHY_NO_RSC.md).
