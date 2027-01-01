# Upstream Issues

Bugs and footguns in AbsoluteJS's **dependencies** (Bun, Elysia, …) that bite
AbsoluteJS apps — especially compiled (`absolute compile`) apps deployed to
strict/sandboxed hosts like DigitalOcean App Platform. We can't fix these in our
code, but we track them here with the symptom, root cause, a workaround, and the
upstream issue to watch. Remove an entry once the upstream fix ships and we've
bumped past it.

## Current status

Last full re-check of the Bun entries: **2026-12-24**, on **Bun 1.4.4
and 1.5.0** (see below). Before that, every entry on **2026-10-05**, on
**Bun 1.4.2** and **Elysia 2.0.0-beta.21**. Every entry was re-run against those versions, not judged by
its issue's state. Upstream closes issues that are not fixed (as a duplicate,
"unable to reproduce", or "fixed" for a narrower case), so **only a passing
repro retires an entry**.

| #   | Problem                                                 | Upstream                                                                          | Fixed?             |
| --- | ------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------ |
| 3   | `@playwright/mcp` orphans Chrome trees                  | playwright#41013 closed (dismissed), #43098 open                                  | No                 |
| 4   | Svelte HMR drops `$state`                               | svelte#17995 (ours) open                                                          | No                 |
| 5   | Tailwind v4 at-rule warnings                            | bun#12878 open                                                                    | No (1.5.0)         |
| 6   | `String.raw` escapes non-ASCII on `target: "bun"`       | bun#8745 closed 2026-11-22; not fixed in 1.4.5 or 1.5.0                           | No (1.5.0)         |
| 7   | `Bun.Transpiler` ignores `reactFastRefresh`             | bun#32919 (ours) open                                                             | No (1.5.0)         |
| 9   | A thrown Vue render leaks `getCurrentInstance()`        | not filed yet                                                                     | Worked around here |
| 10  | `node:net` `listen` does not raise `EADDRINUSE`         | not filed yet                                                                     | Yes, in 1.5.0      |
| 11  | POSIX `fs.watch` drops edits after backward clock steps | [bun#50166](https://github.com/oven-sh/bun/issues/50166) (ours) open              | No (1.4.4 / 1.4.5) |
| 12  | `Bun.Transpiler` cannot return a source map             | bun#30538 (ours) closed as not planned                                            | No (1.4.5)         |
| 13  | `Bun.gunzipSync` ignores `maxOutputLength`              | [bun#49960](https://github.com/oven-sh/bun/issues/49960) open; fix PR #49966 open | No (1.5.0)         |
| 14  | `server.reload()` does not swap a TLS certificate       | [bun#43815](https://github.com/oven-sh/bun/issues/43815) open                     | No (1.5.0)         |

The Bun entries (#5, #6, #7) were re-run on **Bun 1.4.3** on 2026-10-12, and
all three still reproduce. 1.4.3's React Fast Refresh fixes are in the dev
server and `bun build`, not `Bun.Transpiler`, and patched-bun's fix applies to
it unchanged.

Re-run again on **Bun 1.4.4** on 2026-10-22: #5 still warns on `@theme` and
`@tailwind`, #6 still escapes `“` to `\u201C` for `target: "bun"`, and #7 still
emits no `$RefreshReg$`. 1.4.4 moved `Bun.Transpiler`'s options to a generated
binding, so patched-bun's fix was rebased onto it (bun-v1.4.4+absolute.1).

Re-run on **stock Bun 1.4.5** on 2026-12-06 (the official release binary):
#6 still escapes (``String.raw`a§b` `` is `a\u00A7b`), #7 still emits no
`$RefreshReg$`, and #12 still returns no map. bun#8745 was closed as completed
on 2026-11-22, but the fix is part of bun#44833, which is on Bun's main branch
for 1.4.6 and is not in 1.4.5, so #6 stays open here until a release passes
the repro. patched-bun moved to 1.4.5 (`1.4.5+absolute.2`) and now carries the
fixes for #7, #11 and #12; #6 is not carried, because its upstream change is
too large to backport.

Re-run on **stock Bun 1.5.0** on 2026-12-24 (`oven/bun:1.5.0-slim` on
Linux, with #8 and #10 also on macOS): #5, #6 (`“` inside `String.raw` is
still `\u201C`), #7 and #13 still reproduce. #11 and #12 were not re-run. **#10 is fixed in 1.5.0**:
the second `listen` raises `EADDRINUSE`. **#8 no longer reproduces at all**,
not even on stock 1.4.4: its own probe throws `Failed to start server. Is
port … in use?`, in one process and across two, on Linux and macOS, so it
moved to Resolved.

A workaround retires only when the `engines` floor (`bun >= 1.4.4`) reaches
the release that fixed it, and patched Bun is built on 1.4.5. So #10's
connect-instead-of-bind probe (`src/utils/portProbe.ts`) stays for now, and
so does the Linux atomic-save recovery scan in `src/dev/fileWatcher.ts`:
the bug it was written for is gone on 1.4.4
(`docs/NODE_FS_WATCH_RENAME_BUG.md`), but it now also recovers edits #11
drops, so it is kept on purpose.

Resolved entries are kept at the end so the fix is on record.

### Needs action upstream

- **#6:** comment on bun#8745. It is still broken on 1.4.2, it breaks SSR
  hydration, and both fix PRs (#33867, #33868) were closed unmerged.
- **#7:** ask on bun#32919 for the closed fix (#32951) to be reopened or
  folded into #42010, with the 1.4.2 probe in #7 below.

---

## 3. `@playwright/mcp` orphans Chrome process trees when the MCP host dies

- **Dependency:** `@playwright/mcp` (Microsoft) — source actually lives in
  `playwright-core` at `packages/playwright-core/src/tools/mcp/watchdog.ts`
- **Status:** still applies; upstream dismissed it (re-checked 2026-10-05)
    - **microsoft/playwright#41013** (our report, deterministic repro) — **closed
      2026-06-08** by the maintainer as "the problem seems to be on the client
      end": https://github.com/microsoft/playwright/issues/41013
    - microsoft/playwright#41089 — "fix(mcp): close browser when host dies
      without a signal" — **closed unmerged** with it:
      https://github.com/microsoft/playwright/pull/41089
    - microsoft/playwright#41017 — maintainer investigation "cannot reproduce
      orphan Chrome trees" — closed
    - **microsoft/playwright#43098** — **open**, related: on stdin EOF the stdio
      server force-kills its own browser 1 ms after start (the shutdown path is
      still being reworked): https://github.com/microsoft/playwright/issues/43098
    - Earlier: microsoft/playwright#41009 (closed), microsoft/playwright-mcp#1634,
      #1568, #1512 (closed, "no repro")

**Symptom.** Doesn't bite **deployed** AbsoluteJS apps — bites the **dev
environment** any time an AI agent (Claude Code, Cursor, etc.) uses the
`@playwright/mcp` server for browser automation. After hours/days of normal use,
`pgrep -a -f 'ms-playwright/mcp-chrome'` shows multiple Chrome process trees
re-parented to PID 1, each 200-500MB, sometimes burning a full core via
SwiftShader software rendering after the parent is gone. On WSL with a fixed
memory cap this drives the VM toward swap and slows everything else (TS server,
bundlers, your AbsoluteJS app process).

**Root cause.** `watchdog.ts` only listens for `SIGINT`, `SIGTERM`, and
`process.stdin.on('close')`. None of those fire when:

- the parent MCP host is SIGKILL'd (no signal reaches the MCP server), or
- the parent sits behind an `npm exec` / `npx` intermediary (standard MCP
  config: `{ "command": "npx", "args": ["@playwright/mcp@latest"] }`) which
  swallows the stdin-close propagation.
- the watchdog's 15s hard-exit `setTimeout(() => process.exit(0), 15000)`
  calls `process.exit` **without** invoking `killSet` first, so even when it
  does run, a slow `gracefullyCloseAll()` leaves chrome alive.

**Workaround.** Periodically nuke orphan process trees. Safe to run any time —
`@playwright/mcp` re-spawns Chrome on the next `browser_navigate`:

```bash
pgrep -f 'playwright-mcp' | xargs -r kill -9
pgrep -f 'ms-playwright/mcp-chrome' | xargs -r kill -9
# stale profile dirs older than 1h with no chrome attached:
find ~/.cache/ms-playwright -maxdepth 1 -name 'mcp-chrome-*' -type d -mmin +60 -exec rm -rf {} +
```

The same instructions live in `~/.claude/CLAUDE.md` so every Claude Code
session on the machine knows to triage this on its own.

**Detection.** `ps -eo pid,rss,etime,cmd --sort=-rss | grep -E "playwright|mcp-chrome" | head`
— if chrome processes are older than your longest active client session,
they're orphans. On WSL especially: watch `free -m` against expected per-AI
overhead; a persistent 1GB+ `node` is usually the TS server, but multiple
600MB+ Chrome renderers with `etime > 1h` and no active browser session is
this bug.

---

## 4. Svelte 5's `$.hmr()` does not preserve `$state` across HMR component swaps

- **Dependency:** Svelte (`svelte`)
- **Status:** our fix PR is still open upstream (re-checked 2026-10-05)
    - **sveltejs/svelte#17995** (our PR) — "feat: preserve $state across HMR
      component swaps" — **open**, last activity 2026-07-24:
      https://github.com/sveltejs/svelte/pull/17995
    - sveltejs/svelte#14434 — the long-standing feature request it fixes:
      https://github.com/sveltejs/svelte/issues/14434

**Symptom.** Dev-only. On a surgical Svelte HMR update (`$.hmr_accept`), any
reactive state that lives where the swap can't reach — composables
(`.svelte.ts` modules doing `$state(initialProp)`) and other setup-time-created
signals — resets to its initial value, because Svelte re-executes the
component's `<script>` body with the original props and a fresh `$state`.

**Root cause.** Stock Svelte 5's `$.hmr()` destroys the old effect tree and
re-creates the component without carrying signal values across. PR #17995 adds
`collect_state()` (walks the effect tree incl. composable/derived deps for
`$.tag()`-labeled signals) + restore-on-init via
`globalThis.__hmr_preserved_state__`, so the runtime preserves `$state`
natively — including composable state.

**Bandaid in AbsoluteJS** (issue #41, shipped `0.19.0-beta.1067`): re-mount the
page with a DOM-extracted state snapshot merged into props after the surgical
swap. It is fully prop-driven and counter-shaped (`extractCountFromDOM`), i.e.
a heuristic — the upstream fix is the real solution. The bandaid's full
footprint, for clean removal later:

1. `src/dev/client/handlers/svelte.ts` — the post-`acceptFn` remount block
   (reads `__HMR_PRESERVED_STATE__`, calls `window.__SVELTE_REMOUNT__`), plus
   the snapshot machinery it feeds on: `extractCountFromDOM`,
   `loadStateFromSession`/`saveStateToSession` (`__SVELTE_HMR_STATE__` in
   sessionStorage), and the `window.__HMR_PRESERVED_STATE__` assignment in
   `handleSvelteUpdate`.
2. `src/build/compileSvelte.ts` — the `window.__SVELTE_REMOUNT__` helper in the
   index bootstrap codegen, and the `isHMR` branch's
   `__HMR_PRESERVED_STATE__`/sessionStorage `mergedProps` merge (the
   bundled-fallback variant of the same bandaid).
3. `src/dev/moduleServer.ts` — `generateSvelteHmrBootstrap`'s DOM-count
   extraction + `__INITIAL_PROPS__` rewrite (legacy `/@hmr/svelte/` path).
4. `types/globals.d.ts` — the `__SVELTE_REMOUNT__` Window field.
   **Keep** `__HMR_PRESERVED_STATE__` — it is shared with the Vue and React
   HMR paths (`compileVue.ts`, `generateReactIndexes.ts`).

**Remove when:** a Svelte release containing #17995 ships **and** AbsoluteJS
bumps its `svelte` dependency past it. At that point `$.hmr_accept` preserves
composable `$state` natively, the remount becomes a redundant
destroy-and-recreate, and all four footprint items above should be deleted in
one pass (verify with the issue-41 repro: `example/svelte` counter to 3, edit
the page `<script>`, count must survive — now via the runtime, with no remount
log/behavior).

---

## 5. Bun's native CSS parser doesn't understand Tailwind v4 at-rules

- **Dependency:** Bun (`bun`)
- **Status:** open upstream; **still reproduces on Bun 1.4.2** (re-checked
  2026-10-05 — `@theme`, `@tailwind` and `@utility` each still warn)
    - **oven-sh/bun#12878** — "Bun Bundler: Tailwind CSS" (umbrella, open since
      July 2024): https://github.com/oven-sh/bun/issues/12878
    - Related, open: oven-sh/bun#42909 and #43143 — other valid CSS constructs
      the parser still rejects or mishandles. They show the parser is being
      extended rule by rule; nothing there targets Tailwind's directives.

**Symptom.** When a TS/TSX file `import`s a Tailwind v4 entry CSS (e.g.
`import "./index.css"` where `index.css` contains `@theme {…}` / `@tailwind …`),
Bun's bundler walks the file with its native CSS parser and emits one
`warn: invalid @ rule encountered: '@theme'` (or `'@tailwind'`, `'@source'`,
`'@utility'`, `'@variant'`, `'@custom-variant'`, `'@apply'`, `'@reference'`,
`'@plugin'`, `'@config'`) per unknown at-rule. Build succeeds and styles render
correctly — it's pure noise — but it's loud noise and confuses new users into
thinking Tailwind is broken.

**Root cause.** Bun's CSS parser only understands the standard CSS at-rule
set; it has no knowledge of Tailwind v4's authoring directives. AbsoluteJS
produces the actual Tailwind output via the separate `tailwindcss` `compile()`
pipeline (`src/build/compileTailwind.ts`), so the bundle pass that triggers
the warnings doesn't need to understand the raw directives — but Bun warns
anyway because it sees them in CSS that participates in a build.

**Why local examples never surfaced it.** `examples/stylelab` (which exercises
every styling path including Tailwind v4) keeps its Tailwind entry at
`src/frontend/styles/tailwind.css` — outside any framework directory — and
pulls the **compiled** output in via `<link rel="stylesheet" href="/tailwind.css">`.
Bun's bundler never touches the raw entry. The pattern that surfaces it is
the Vite/CRA-style `src/react/index.css` colocated with the React tree and
imported from a component.

**Workaround in AbsoluteJS.** Filter the known Tailwind v4 directives out of
the central log sink (`src/build/outputLogs.ts`) via
`TAILWIND_BUN_CSS_WARNING_PATTERN` in `src/constants.ts`. Landed in
[`2ff984b`](https://github.com/absolutejs/absolutejs/commit/2ff984b).
Remove the suppression once Bun's CSS parser learns about Tailwind v4 (or
adds a way to silence unknown-at-rule warnings per file).

**Reproduce** (without AbsoluteJS):

```ts
// entry.tsx
import './test.css';
```

```css
/* test.css */
@theme {
	--color-primary: #00685b;
}
@tailwind base;
```

```ts
const r = await Bun.build({
	entrypoints: ['entry.tsx'],
	outdir: 'out',
	target: 'browser',
	throw: false
});
// r.logs → [warn] invalid @ rule encountered: '@theme'
//          [warn] invalid @ rule encountered: '@tailwind'
```

---

## 6. Bun escapes non-ASCII text inside `String.raw` tagged templates

- **Dependency:** Bun (`bun`)
- **Status:** closed upstream as completed on 2026-11-22; the fix (part of
  bun#44833) is on Bun's main branch for 1.4.6. **Still reproduces on Bun
  1.4.5** (re-checked 2026-12-06 — `target: "bun"` escapes, `target:
"browser"` keeps the literal)
    - **oven-sh/bun#8745** — "raw tagged template literals show escapes for non
      ascii text" — **open, the canonical issue now**:
      https://github.com/oven-sh/bun/issues/8745
    - oven-sh/bun#16763 — our original link — **closed 2026-08-13 as a duplicate
      of #8745**: https://github.com/oven-sh/bun/issues/16763
    - oven-sh/bun#33867 ("Preserve non-ASCII source text in
      TemplateStringsArray.raw") and #33868 ("transpiler: preserve non-ASCII
      source text at runtime") — the two fix PRs — **both closed unmerged**

**Symptom.** A production SSR build can render different text from its browser
bundle when application source contains a non-ASCII character inside
`String.raw`. For example, a curly quote in inline CSS becomes the six literal
characters `\\u201C` on the server while the browser retains `“`. React then
reports a hydration mismatch even though both bundles came from the same
source.

**Root cause.** Bun's `target: "bun"` transpiler changes a literal Unicode
character in a tagged template into a JavaScript Unicode escape. Tagged
templates expose their source spelling through the template object's `raw`
array, so `String.raw` returns the newly generated escape text. Normal strings
decode the escape and are unaffected. Bun's `target: "browser"` and
`target: "node"` currently preserve the literal character, which is why this
can present as an SSR-only mismatch.

**Workaround in AbsoluteJS.** `src/build/bunStringRawUnicodePlugin.ts` rewrites
only `String.raw` tagged templates with non-ASCII raw segments into the
equivalent ordinary `String.raw({ raw: [...] }, ...substitutions)` call before a
server-targeted Bun build. Ordinary string escaping then preserves the intended
runtime characters while retaining raw backslashes and substitutions. The
plugin is installed on framework SSR, production server, and compiled-server
build passes. `tests/unit/build/bunStringRawUnicodePlugin.test.ts` locks the
runtime behavior against Bun's `target: "bun"` transpiler.

**Remove when:** Bun ships a fix for #8745 and AbsoluteJS's minimum Bun version
includes it. First invert or remove the direct Bun regression assertion, then
remove `bunStringRawUnicodePlugin.ts` and every
`createBunStringRawUnicodePlugin()` registration in the same change.

---

## 7. `new Bun.Transpiler({ reactFastRefresh: true })` ignores the option

- **Dependency:** Bun (`bun`)
- **Status:** open upstream; **still reproduces on Bun 1.4.2** (re-checked
  2026-10-05 — no `$RefreshReg$` / `$RefreshSig$` in the output)
    - **oven-sh/bun#32919** (ours) — **open**:
      https://github.com/oven-sh/bun/issues/32919
    - oven-sh/bun#32951 — the fix — **closed unmerged** as stale.
    - Related, open: oven-sh/bun#42010 — "bundler: one React Fast Refresh
      contract for .jsx and .tsx, add reactFastRefresh.importSource" (an unmerged
      PR touching the same option), and #40179 — "Add a bun --hot flag that runs
      the React Fast Refresh transform". Either could land the transpiler path
      as a side effect; re-run the probe when they move.

**Symptom, root cause and workaround** are in
[docs/REACT_TRANSPILER_BUG.md](./docs/REACT_TRANSPILER_BUG.md). In short:
React edits in `absolute dev` lose component state on stock Bun, so AbsoluteJS
offers [absolutejs/patched-bun](https://github.com/absolutejs/patched-bun)
(Bun plus the backported fix). Its source hunks apply cleanly to Bun 1.4.2;
only the patch's own test hunk needs fresh context.

**CI**: the nightly runs a third job, `HMR battery (patched Bun)`, which
installs the pinned patched build with bvm and runs the 29 tests across five
files that guard themselves on this probe (`scripts/patchedBunTests.ts`). It
runs _beside_ the stock-Bun battery, not instead of it: stock Bun is what most
users have, and the counterpart tests that assert the degraded behaviour ("no
reload on any Bun") have to keep running there. The job asserts the probe
before running anything — without that, a missing patched build would skip all
29 and pass. When Bun ships the fix, delete the job and the guards; the probe
is behavioural, so nothing needs a version bump.

**Probe** (prints `false` while the bug exists):

```ts
const out = new Bun.Transpiler({
	loader: 'tsx',
	reactFastRefresh: true
} as never).transformSync(
	'export function C() { const [n] = useState(0); return <b>{n}</b>; }'
);
console.log(out.includes('$RefreshReg$'));
```

---

## 9. A Vue render that throws leaves `getCurrentInstance()` set for the rest of the process

- **Dependency:** Vue (`vue`, `@vue/runtime-core` 3.5.27)
- **Status:** **reproduces on 3.5.27** (checked 2026-11-19). Not filed
  upstream yet. **Worked around here since beta.388** (plan item 0.10): the
  Vue render paths clear both leaked values when a render fails, using
  `ssrUtils.setCurrentRenderingInstance`, which Vue exports at run time
  though not in its types. The "cannot be worked around" paragraph below is
  the record from before that was found.

**Symptom.** After any SSR render whose render function throws,
`getCurrentInstance()` keeps returning that component's instance forever, from
anywhere, with no component on the stack.

**Root cause.** `getCurrentInstance = () => currentInstance || currentRenderingInstance`
(`runtime-core.cjs.js:7886`). `renderComponentRoot` saves the previous
rendering instance, sets its own, and restores the previous one on the way out
(`:4455`, `:4580`) — a throw skips that restore.

**Why it cannot be worked around.** `setCurrentRenderingInstance` is not
exported by `vue` or `@vue/runtime-core`, so no userland code can null it. A
later successful render does not help either: it saves the leaked value as
`prev` and restores it when it finishes. The `__VUE_INSTANCE_SETTERS__` global
reaches `currentInstance` only, which is the other half of that `||`.

**What it costs us.** Any guard that asks "am I inside a `setup()`?" stops
working after a failed Vue SSR render. `useServerData` has exactly such a
guard (`src/vue/useServerData.ts:75`), so after one failed render a later
misuse — calling it outside `setup()` — is no longer reported and it attaches
to the leaked instance instead. The failure is silent and lasts until the
process restarts. Its own test documents the limitation
(`tests/unit/vue/useServerData.test.ts`) and stands down when the process is
already polluted, because the assertion cannot be made to hold.

**Probe** (prints `true`, from outside any component):

```ts
const Boom = defineComponent({
	setup: () => () => {
		throw new Error('boom');
	}
});
await renderToString(createSSRApp(Boom)).catch(() => undefined);
console.log(getCurrentInstance() !== null);
```

## 10. `node:net`'s `listen` does not raise `EADDRINUSE` on an occupied port

- **Dependency:** Bun (`bun`)
- **Status:** **fixed in Bun 1.5.0** (checked 2026-12-24); still reproduces
  on 1.4.4. Not filed upstream. The workaround stays until the `engines`
  floor reaches 1.5.0. Close relative of #8, which is the
  same gap in `Bun.serve`.

**Symptom.** Two `node:net` servers take the same port silently. The
second `listen` succeeds and no `'error'` event is emitted, where Node
raises `EADDRINUSE`.

**What it costs us.** It defeats the standard way of asking "is anyone
listening here". `resolveDevPort` (`src/utils/resolveDevPort.ts`) used a
`node:net` bind for exactly that question — and chose `node:net`
deliberately, because `Bun.serve` was already unreliable for it (#8). So
an occupied dev port looked free, `fellBack` stayed `false`, and two
`absolute dev` servers each believed they had resolved the same port.
Three tests in `tests/integration/dev/port-fallback.test.ts` failed on
this, on CI and locally.

**Probe** (prints the second listen succeeding):

```ts
import { createServer } from 'node:net';

const first = createServer();
await new Promise((done) => first.listen(0, 'localhost', done));
const { port } = first.address();
const second = createServer();
console.log(
	await new Promise((done) => {
		second.once('error', (error) => done(`error: ${error.code}`));
		second.listen(port, 'localhost', () => done('LISTENED'));
	})
);
```

**Workaround.** `src/utils/portProbe.ts` asks by connecting instead of
binding: nothing of ours is listening, so an accepted connection is
somebody else's server. Both the dev server's early listener and its port
resolution now share it. The probe fails open, because a dev server that
refuses to start is worse than one that shares a port.

## 11. POSIX `fs.watch` drops real edits when wall time moves backward

**Upstream:** [oven-sh/bun#50166](https://github.com/oven-sh/bun/issues/50166).
Filed with the standalone process-local clock reproducer and tested patch.
The report now reproduces on **official Bun 1.4.5** (`1.4.5+a7733435c`),
downloaded from the upstream release and checked against its published SHA256.
Its self-contained JavaScript uses standard `libfaketime`: no downstream checkout
or custom C compiler is needed. The identical test passes on Node v26.14.0 and
our repaired Bun. Only the test process's wall clock changes.
Current upstream main (`b4928cbc25057180b02c94720de2bb0a50edcdf2`) still contains
the faulty timestamp and duplicate-window condition (source inspection only).
Keep downstream patch 0004 until an upstream release includes and verifies an
equivalent fix; publishing our patched runtime does not resolve the upstream issue.

**Confirmed 2026-12-06** on `1.4.4+absolute.2` and `1.4.5+absolute.1`.
The repeated React-island HMR browser test intermittently stopped updating even
though the source contained the new text. This also reproduced on unchanged
framework main (`e24e537e`). Linux inotify recorded the writes; neither Bun
recursive watcher delivered a callback for the missed edit. In one captured
failure, the file modification timestamp moved backward by 279 ms.

**Root cause.** `src/runtime/node/path_watcher.rs` calls
`bun_core::time::milli_timestamp()` and suppresses identical path/event pairs
unless `timestamp - previous_timestamp > 1`. Wall-clock corrections make that
interval negative, so a real event is silently lost. Source content hashes,
React rebuilding and browser WebSocket delivery never see the edit.

**Regression.** Patched Bun's `scripts/verify-fs-watch-clock.sh` uses a child-only
Linux clock interposer to shift wall time backward/forward while writing the
same watched file. Both versions above deterministically fail the backward step.
The host clock is never changed. Increasing browser timeouts cannot recover an
event already discarded by the runtime.

**Repair verified locally.** Patched Bun patch 0004 uses real monotonic time and
restricts duplicate suppression to a nonnegative one-millisecond interval.
Windows already uses the monotonic libuv loop clock. The native diagnostic
`1.4.5+absolute.2` build passes the deterministic clock regression, 362 upstream
watcher/transpiler tests, and both lockdown tests. The original 40-edit browser
test passes, followed by 200 edits with repeated forward/backward clock steps
injected only into the dev server: all 1,002 assertions pass, preserving host
and island state and delivering exactly one update per edit. The actual server
executable was verified. No polling loop or extra framework rebuild is introduced
as a workaround. Cross-platform runtime release artifacts, publication and default
framework adoption remain pending; the diagnostic build alone is not a release.

The framework audit also found two wall-clock assumptions: atomic-save recovery
rejected source files whose ctime appeared in the future, and configuration
event suppression measured elapsed time with `Date.now()`. Recovery now keeps
future-timestamp candidates (content hashes deduplicate unchanged files), and
configuration timing uses `performance.now()`. The atomic-save regression fails
before this change and passes afterward. Runtime selection also preserves the
exact compatible/newer running Bun before looking up an older installed patch,
so selecting Bun 1.4.5 does not silently run a 1.4.4 dev-server child.

## 12. `Bun.Transpiler` cannot return a source map

- **Dependency:** Bun (`bun`)
- **Upstream:** [oven-sh/bun#30538](https://github.com/oven-sh/bun/issues/30538)
  (ours), **closed as not planned**. The fix exists as the unmerged
  [oven-sh/bun#30540](https://github.com/oven-sh/bun/pull/30540).
- **Status:** **reproduces on stock Bun 1.4.5** (re-checked 2026-12-06).
  `new Bun.Transpiler({ sourcemap: "inline" })` is accepted and ignored:
  `transformSync` returns the code with no map, so support has to be detected
  by behavior, not by whether the option is accepted.
- **Why it matters here:** Angular's dev compile transpiles each file with
  `Bun.Transpiler`. `Bun.build` cannot stand in for it: it ignores
  `experimentalDecorators` / `emitDecoratorMetadata` for in-memory files and is
  about 100 times slower per file. Without a map, a server stack frame names
  the generated `.js` under `.absolutejs/generated/angular/`.
- **Our answer:** patched-bun carries bun#30540 rebased onto 1.4.5 as patch
  0003 (since `1.4.5+absolute.1`). `src/build/angularJitSourcemap.ts` uses it
  when the running Bun has it and leaves the output unchanged otherwise.
- **Remove when:** a Bun release returns a map from `Bun.Transpiler`. Search
  for `BUN-TRANSPILER-SOURCEMAP-LEGACY`.

## 13. `Bun.gunzipSync` and `Bun.inflateSync` ignore `maxOutputLength`

- **Dependency:** Bun (`bun`)
- **Upstream:** [oven-sh/bun#49960](https://github.com/oven-sh/bun/issues/49960)
  (not ours), open. Fix: [oven-sh/bun#49966](https://github.com/oven-sh/bun/pull/49966)
  adds `maxOutputLength` with `node:zlib` semantics (throws once output would
  exceed it); [oven-sh/bun#49963](https://github.com/oven-sh/bun/pull/49963)
  gives the decompress functions their own options type. Both open.
- **Status:** **reproduces on Bun 1.4.5+absolute.2** (checked 2026-12-16).
  `Bun.gunzipSync(Bun.gzipSync(new Uint8Array(50_000_000)), { maxOutputLength: 1000 })`
  returns all 50 MB. The option is not in the types, and an unknown option
  is accepted silently, so code moved from `node:zlib` to Bun's functions
  for speed loses its bound without any error.
- **Why it matters here:** `src/build/compressionCache.ts` checks a cached
  `.br`/`.gz` pair by decoding it with `maxOutputLength: content.length`, so
  a corrupt or swapped entry is rejected after at most the asset's own size.
  `Bun.gunzipSync` is about 40% faster there (0.009 ms vs 0.015 ms per page),
  but without the cap a bad entry would be decompressed in full first.
- **Our answer:** that file stays on `node:zlib`. The gain is microseconds per
  asset. Bun's gzip is used where nothing is decompressed: page costs
  (`src/build/pageCosts.ts`) measure with `Bun.gzipSync`.
- **Remove when:** a Bun release we run honours `maxOutputLength` in
  `Bun.gunzipSync`; then switch `compressionCache.ts`'s gzip check to it.

## 14. `server.reload()` does not swap a TLS certificate

- **Dependency:** Bun (`bun`)
- **Upstream:** [oven-sh/bun#43815](https://github.com/oven-sh/bun/issues/43815)
  (not ours), open since 2026-09-22: `reload()` accepts `tls` and ignores it,
  and nothing else rotates a certificate in a running server.
- **Status:** **reproduces on stock Bun 1.4.4 and 1.5.0** (checked
  2026-12-24 in `oven/bun:*-slim` on Linux). A server started with
  certificate A and reloaded with `tls` naming certificate B still presents
  A to a new connection.
- **Why it matters here:** production TLS (5.7, `docs/PRODUCTION_TLS.md`)
  cannot pick up a renewed certificate without a restart.
- **Our answer:** none needed in code. The docs say renewal means a restart,
  which `absolute start`'s connection draining makes safe.
- **Remove when:** a Bun release we run swaps the certificate on `reload()`;
  then the docs can offer a reload instead of a restart.

## AOT compatibility under investigation

### Linux AOT standalones can lose the embedded Bun command line

On 2026-12-30 we reproduced this with trimmable Linux x64
`1.5.0+absolute.1` at Bun revision `9749a871a`. Ordinary AOT can drop
tools even without explicit `--trim`. Bun's
[trim planner](https://github.com/oven-sh/bun/blob/9749a871ac9f4fec0bc51eea60116890314e5e37/src/cli/compile_command/trimming.rs#L57-L84)
falls back to copying the runtime when it has no trim table. That is why
the earlier candidate masked the problem.

The compute process worker launches `process.execPath` with
`BUN_BE_BUN=1` to run its extracted worker. The default standalone
reported that the Bun command line was missing and returned HTTP 500
on the native sum route. Explicit trimming failed there too. The
matching shared program and JIT standalone passed.

AbsoluteJS now starts a bundled worker inside the standalone executable
when the Compute pool is present. The child requires IPC, verifies the
extracted Compute files and selects from compiled worker entries. This
keeps the task imports visible to Bun and leaves disk loading disabled.
Shared programs still launch the worker with the matching external Bun.
The underlying limitation remains for code that calls the embedded CLI.

The [compatibility fixture](https://github.com/absolutejs/benchmarks/blob/60ca2283bf2a5ba6bdab438167bb99a3231f3775/compiled-startup/RESULTS.md#native-workers-and-plugin-compatibility) restored the packed acceptance
suite with `compile.trim.allow` set to `["run", "interpreter"]`.
Passing a trim object also enables removal of unused features, so this
experiment alone cannot justify a production default. A child can use
APIs the parent compiler never sees. No upstream report was filed.

### Trimmed late plugins can terminate the process on ICU unit formatting

The same fixture on stock and patched Bun 1.5.0 Linux x64 reproduced
exit 70 when a plugin loaded after compilation formatted 42 meters. Bun
reported missing `icudt79l/units.res` and diagnostic 12. The plugin also
lost VM, HTTP/2, segmentation and display names. The bundled adapter and
the untrimmed disk-enabled control passed. The disk test explicitly
allowed a trusted module. Ordinary AOT rejects such disk imports.

Keep disk loading and explicit trimming off by default. For this fixture,
retaining `node-vm`, `http2`, `intl` and `intl-segmenter` restored the
five calls. See [the measured cases](https://github.com/absolutejs/benchmarks/blob/60ca2283bf2a5ba6bdab438167bb99a3231f3775/compiled-startup/RESULTS.md#native-workers-and-plugin-compatibility).

[Bun #51921](https://github.com/oven-sh/bun/issues/51921) tracks the
process exit. The [standalone regression test](https://github.com/absolutejs/benchmarks/blob/a14d914d4536562ab1c574cef70f4f7445e50138/compiled-startup/trim-icu.sh)
reproduced it on 2026-12-30 without AbsoluteJS on stock and patched
Linux x64 Bun 1.5.0. The host calls `Intl.PluralRules`, which the trim
report credits with keeping number formatting while dropping unit data.
The late module's `Intl.NumberFormat` call exits the process before
`catch` runs. Removing just the host call yields a catchable
`ERR_FEATURE_REMOVED`. Retaining `intl` alone restores unit formatting
in this reduced example. Recheck all four cases before retiring this
entry.

## By design, not filed

### Elysia keeps encoded separators in named path parameters

On Linux x64 with Bun 1.5.0+absolute.1, a bare Elysia route
`.get('/todos/:id', ({ params }) => params.id)` returned `a/b`
for `/todos/a%2Fb` on 2.0.0-rc.1. It returned `a%2Fb` on rc.3–6
and rc.13. Both `app.handle` and loopback HTTP agreed. In
[rc.13's decodeParams](https://unpkg.com/elysia@2.0.0-rc.13/src/handler/fetch.ts),
Elysia explicitly preserves `%2F` and `%5C` during decoding.
The [client tests](tests/unit/client/apiClient.test.ts) check the URL
and handler separately. Avoid an extra decode in shared code because
literal percent sequences can be meaningful. See the
[API client guide](docs/API_CLIENT.md#calls) for alternatives.

### `require()` of a module an `import` is still loading throws

Bun refuses to `require()` an ES module whose evaluation an `import` has
started and not finished (`require() async module ... is unsupported`).
That is Bun's documented rule, not a bug. It crashed `absolute dev` at
startup in 5 of 12 boots, because Elysia 2 `require()`s TypeBox
synchronously while the dev bootstrap imports the runtime and the app in
parallel. Fixed here in beta.382 by loading TypeBox to completion first
(`src/dev/preloadTypebox.ts`). Code that mixes `require()` and parallel
`import()` of the same module can hit it anywhere.

## Resolved

### `Bun.serve` bound a port another server already held (was #8)

Recorded on 2026-11-19 as reproducing on Bun 1.4.4: a second `Bun.serve` on
an occupied port succeeded, even with `reusePort: false`, and the kernel
split connections between the two. **Does not reproduce now**, on stock
1.4.4, 1.5.0 or `1.4.4+absolute.1` (checked 2026-12-24 with the original
probe, in one process and across two, on Linux and macOS): the second call
throws `Failed to start server. Is port … in use?`. What made it reproduce
then is not known. The connect-before-listen probe in
`src/dev/earlyListener.ts` stays, since it is shared with #10's workaround
and fails open.

### `Bun.build` kept a file's old name after a case-only rename (Linux)

In one process, building after renaming `home.tsx` to `Home.tsx` threw
`File not found ".../home.tsx"`: a per-process cache still held the old
name. Three test fixtures were renamed to avoid it (beta.375). Reproduced on
stock Bun 1.4.4 and **fixed in Bun 1.5.0** (checked 2026-12-24 in Docker on
Linux), so it was never filed. It matters again only while the engines floor
is below 1.5.0: a long-lived dev server on Linux can still hit it on 1.4.x.

### Elysia `status("No Content")` sent a malformed 204 (was #1)

Elysia 1.x put the reason phrase in the body and set `Content-Length: 10` on
a 204, which strict HTTP/2 proxies (Cloudflare) answer with a 504.
**Not present in Elysia 2:** on the wire, 2.0.0-beta.6 and 2.0.0-beta.21 both
send `HTTP/1.1 204 No Content` with no `Content-Length` for `status("No
Content")` (checked 2026-10-05 with a raw socket, since `fetch` hides the
header). elysiajs/elysia#1833 is still open against 1.x and no longer matters
to AbsoluteJS. Numeric `status(204)` remains the clearer spelling.

### Bun had no IPv4 fallback on hosts without IPv6 egress (was #2)

Dual-stack hosts (every `*.googleapis.com`) hung ~25–138 s on DigitalOcean
App Platform, which silently drops IPv6. **Fixed in Bun 1.4.0** by
oven-sh/bun#36295 ("dns: fix RFC 8305 address-family interleave so
blackholed IPv6 doesn't…", merged 2026-07-29, commit `6c04f4b`), which closed
oven-sh/bun#25619 and #29695. The commit is in 1.4.0, 1.4.1 and 1.4.2. Any
app on Bun ≥ 1.4.0 can drop a forced-IPv4 `lookup`; none remain in the
AbsoluteJS repositories. The docker blackhole repro no longer reproduces even
on Bun 1.3.14, so verify by version, not by that repro.
