# Angular with zone.js

Angular pages and islands in AbsoluteJS are zoneless by default: change
detection runs when a signal changes, an event handler fires, or
`markForCheck()` is called. Zone mode brings back zone.js change detection,
for apps written against it: components that set plain fields after a timer,
a promise or an HTTP call and expect the view to repaint.

```ts
// absolute.config.ts
export default defineConfig({
	angular: { changeDetection: 'zone' },
	angularDirectory: './src/frontend/angular'
});
```

zone.js is an optional peer dependency (`~0.16.0`). Install it in the app:

```sh
absolute add angular --zone   # new Angular setup, or switch an existing one
bun add zone.js@~0.16.0       # or by hand, plus the config key above
```

`absolute add angular --zone` installs Angular if the project does not have
it yet, installs zone.js, and sets `angular.changeDetection` in
`absolute.config.ts`, keeping any other `angular` settings.

## When to choose it

Choose zone mode when the app, or a library it depends on, relies on zone.js
to notice changes: plain fields assigned in `setTimeout` callbacks,
`.then()` handlers or `async` methods, without signals or `markForCheck()`.
An Angular CLI app being moved over usually is one.

Stay zoneless for new code. Zone mode costs server throughput: about 20%
fewer requests per second on a 50-item page with an `async ngOnInit`
(2,908 against 3,653 at concurrency 1, production build). It also patches
the whole server process and every page's browser globals (next section).

## What changes

**One mode for the whole app.** zone.js patches `Promise`, timers and event
APIs for the entire process, so the setting applies to every Angular page
and Angular island. React, Svelte, Vue and HTML pages render as before; they
just run with zone.js loaded.

**Server rendering waits for the zone.** The server render waits until the
zone has no pending timers or microtasks, so a value set after `await` or
inside `setTimeout` is in the HTML.

**`async` in your Angular code is downleveled.** Native `async`/`await`
leaves the zone after the first `await`; the Angular CLI works around this
the same way. AbsoluteJS compiles the app's own Angular sources with `async`
turned into generator-based code: pages, components, islands, and the
methods an HMR edit replaces. Packages in `node_modules` keep native
`async`. Angular's own server-render waits mostly use `PendingTasks`,
which does not depend on the zone, but a library that sets component state
after an `await` loses tracking there.

**Use `HttpClient`, not raw `fetch`, for data the server render needs.**
The server render waits for `HttpClient` requests. It does not wait for a
raw `fetch()`: a value it sets misses the HTML and appears after hydration.

**Islands follow the mode.** An Angular island uses zone change detection
in its server render and in the browser, on any kind of page, including
React, Svelte, Vue and HTML pages: every Angular island bundle loads zone.js
first.

**In the browser, zone.js loads first.** It is its own vendor module,
imported before `@angular/core`, so it patches the page before Angular
starts.

## Server code under zone.js

zone.js replaces the global `Promise` with its own `ZoneAwarePromise`. Some
Bun APIs accept only a native promise from a callback. AbsoluteJS wraps those
when zone mode is on: `Bun.serve` handlers, `Bun.build` plugin callbacks
and `HTMLRewriter` handlers. One cannot be wrapped:

- **`Bun.plugin` (runtime plugins):** write the `onResolve`/`onLoad`
  callbacks as `async` functions, or return plain values. A plain function
  that returns `Promise.resolve(...)` fails with "onLoad plugins must
  return an object with contents".

`async` functions always return native promises, so code written with
`async` is unaffected. `instanceof Promise` accepts both kinds.

## Not covered

- Standalone executables (`absolute compile`) do not embed zone.js, so
  zone mode is not supported in them yet.
- A per-page choice of zone or zoneless is not offered, because zone.js
  patches the whole process once it is loaded.

The design notes, measurements and history are in
`docs/ANGULAR_ZONE_SUPPORT_PLAN.md`.
