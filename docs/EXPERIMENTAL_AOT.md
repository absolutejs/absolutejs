# Experimental paired AOT builds

On a Bun 1.5 host, run `absolute compile server.ts --aot --outfile ./site`. The CLI builds the client assets and prerenders routes once. Then it compiles the same generated entry twice, first as a standalone executable and then as a shared program. Run the standalone with `./site`. The existing JIT path remains the default and accepts `--jit`. Remove cross-compilation targets for AOT.

## Serving captured pages

JIT, standalone AOT and shared AOT use the same production page handler.
Mount the plugin returned by `prepare()` with `.use(absolutejs)` so the
server can serve stored pages. The launcher still answers public assets
directly. The first page request starts the application, even when the
HTML was generated during compilation. Account for this when measuring
cold starts and provide a writable temporary directory for cold extraction.

The application chooses when to serve the stored document. Form submissions
and requests for route data reach the route. Guards, locale selection, cache
validators, partial rendering and revalidation run in the production handler.
Keep the page store writable for revalidation. Treat `_prerendered` and
the metadata beside its HTML as runtime files.

Run the copied executable checks after building the package. The second
command requires a Linux Bun 1.5 host and checks both AOT outputs.

```sh
bun test tests/integration/cli/compiled-pages.test.ts
ABSOLUTE_TEST_AOT=1 bun test tests/integration/cli/compiled-pages.test.ts
```

## Reusing an unchanged local pair

For a trusted project with its CLI and dependencies installed inside the project directory, use a dedicated external Ed25519 key. Keep it private and separate from deployment and release signing keys. For example, create a fresh key once, then repeat the compile command with the same environment and paths.

```sh
umask 077
mkdir -p "$HOME/.config/absolutejs"
key="$HOME/.config/absolutejs/local-aot.pem"
test -e "$key" || openssl genpkey -algorithm ED25519 -out "$key"
absolute compile server.ts --aot --outfile ./site --aot-reuse-key "$key"
```

The previous executable, shared program, manifest and detached signature (`site.aot.receipt.sig`) must remain together. A hit prints `Reusing verified AOT pair`. Omit the key to force compilation. A missing key, unusable signature, changed file or unsupported project layout falls back to building the pair.

Static pages with stable HTML can reuse the pair. The opt-in compiler omits generated render timestamps when timed revalidation is disabled. With `static.revalidate` enabled, fresh timestamps are packaged and normally force a rebuild. Page content, native libraries and private maps are still verified.

This option skips only the two final Bun compilations. Assets, server bundles, private maps and prerendered content are prepared again. The signature binds the local paths, source and dependency bytes, build environment, Bun executable and revision, host target, generated entry, payloads and the exact bytes of all three outputs. The generated extraction ID and temporary payload directory name may vary. Build locks and compiler caches are transient. Changes to the ambient environment can cause a miss even when the source is identical.

Use a stable working directory with no concurrent writers. Keep inputs self-contained and local. Workspace links or imports outside the project can prevent reuse. Treat application code and build plugins as trusted with access to the key. Use a separate immutable deployment directory and keep the existing checks for release provenance, diagnostics, trusted manifest digest and health. The local signature is only for rebuilding in this workspace.

## Verified shared launch on Linux

Build into a new, versioned directory. Record the SHA-256 of `site.aot.json` at build time in an authenticated release record alongside the source, configuration and target. The manifest itself is unsigned. Provision the expected digest from that trusted record independently of the deployment files. Computing it from the downloaded manifest at launch would let a replacement manifest authorize a different executable.

```sh
absolute run-aot --manifest /srv/releases/42/site.aot.json \
  --sha256 "$TRUSTED_MANIFEST_SHA256" --runtime /opt/bun/1.5.0/bun
```

Use a trusted CLI installation, working directory and environment. Keep the deployment directory and runtime immutable and inaccessible to writers throughout verification and launch. The command resolves the release directory once, checks the pinned manifest, Linux platform and architecture, hashes the runtime and sibling program, then checks the selected Bun version, revision and native module ABI. It replaces the launcher process with Bun so the service manager retains the PID. This checks runtime compatibility only. Native dependencies still need compatible host libraries. Recompile older preview pairs for schema 2.

Only the shared program and manifest need to travel with a shared release. The standalone file is independent. A missing runtime or failed check stops launch without falling back to another runtime or JIT. Invoking Bun directly with `--aot-program-file` bypasses these checks.

Keep the previous immutable release, trusted pin and exact runtime. Start a candidate on a separate port, health-check it, then switch traffic. On failure keep serving the previous version or restore its complete tuple and restart. Avoid overwriting a live pair. Final output renames are separate filesystem operations.

Run `bash scripts/testAotRollback.sh` from a built, self-linked Linux checkout with Bun 1.5, Bash, GNU coreutils and curl. It builds two different servers, removes their app source and standalone files, checks rejected candidates while the first server stays live, then restarts through a release pointer from one to two and back. The test exercises local restart and rollback. PAAS traffic switching and release authentication remain separate deployment work.

## Linux checks on 2026-12-29

The x64 candidate was Bun 1.5.0+absolute.1. Use an installed, built checkout with the package linked into its own node_modules. Run the two commands separately.

```sh
ABSOLUTE_TEST_AOT=1 bun test tests/integration/cli/compile-pageless.test.ts
bash scripts/testAotFrameworks.sh
```

The framework script copies each fixture to a temporary directory and makes the home route dynamic to force SSR. Each offline container receives the executable alone or the shared program with the compiler runtime. It checks page content, the API and client script downloads. The pageless integration test also covers a prerendered response and a shared-program digest.

During development both formats served dynamic routes for React, Vue, Svelte and Angular without the source checkout or an application dependency tree. Separate Chromium probes confirmed client readiness and a working counter on React, Vue and Svelte in both formats. Angular's static fixture rendered its heading with no browser errors. It has no counter. The initial Angular probe exposed a missing optional event replay helper, now included at compile time when available. A subsequent interactive Angular fixture replayed an early click exactly once in each AOT format.

Bun's phase log identified a single prebundled Vue server module that took over 200 seconds to load. Splitting Vue and Svelte server modules let the Vue pair finish in about 70 seconds in a development run. Removing the redundant extracted package tree and resolving modules at compile time reduced the Angular fixture executable from about 408 MiB to 244 MiB across prototype revisions. These observations came from overlapping local jobs. They do not establish production speed or memory improvements.

## Mixed site and native tasks on Linux x64

Run from a built, self-linked checkout with Bun 1.5 on PATH. The mixed test needs Docker, Node with global WebSocket support, Playwright Chromium and the locked Linux x64 glibc Rollup addon. The package test needs npm, a C compiler, Rust and Cargo. Set PACKAGE to the absolute path of the local npm tarball.

```sh
bash scripts/testMixedAot.sh
ABSOLUTE_TEST_PUBLISHED_BETA=1 ABSOLUTE_TEST_PACKAGE_SPEC="$PACKAGE" bun test tests/integration/compile-published.test.ts
ABSOLUTE_TEST_PUBLISHED_BETA=1 ABSOLUTE_TEST_PACKAGE_SPEC="$PACKAGE" ABSOLUTE_TEST_AOT=1 bun test tests/integration/compile-published.test.ts
```

The mixed fixture serves four framework routes from one site. Each of JIT, standalone AOT and shared AOT runs in a fresh container without the app checkout. Chromium checks server HTML and interactive counters for React, Vue, Svelte and Angular. The suite also checks progressive React slot patches, a streamed response, WebSocket echo, WASM and a native Node addon.

The package fixture removes the source before startup. It checks relative runtime files, C libraries with a sibling dependency, Rust tasks, worker recovery and rejection of a modified extracted library. AOT maps server module URLs back to the extracted runtime directory. Compute process workers still run the verified extracted JavaScript with Bun. Thread workers use a compiled entry and a fixed list of task imports. The compiler recognizes specific generated Compute worker expressions. Use `--jit` if an updated Compute bundle fails this check.

## Same-page islands and Linux measurements

The mixed site also includes a React host with Angular, Svelte and Vue counters. The test checks all four server-rendered values and clicks each button twice. The second pass checks that the host update left the islands interactive. Standalone compilation resolves server components while the project is available. Use direct imports in the island registry. An entry without a build reference fails compilation. Server components are imported eagerly, so keep module initialization free of request-specific side effects. Partial Angular island output is linked before it reaches the browser.

On Linux x64 use the patched Bun candidate on PATH and a built checkout. The optional output directory must be new. Keep these local binaries out of Git.

```sh
work=$(mktemp -d)
AOT_TEST_OUTPUT="$work/sites" bash scripts/testMixedAot.sh
python3 scripts/measureMixedAot.py "$work/sites" >"$work/samples.json"
```

The Python 3.11+ probe rotates through eight starts per format with fresh extraction directories and normal OS caches. It measures process launch through TCP readiness and through the first complete mixed page. It checks the addon, warms five requests, times 30 sequential requests, then samples process RSS and the high-water mark after one second idle. Direct shared launch isolates runtime behavior. The verified path includes CLI startup and hash checks. The local build supplies the test pin. The numbers do not measure production concurrency, cold disk, browser hydration time or whole-container memory.

The x64 glibc fixture runs without a project checkout or installed Bun for both standalone formats. It still needs host libraries. Check `readelf -d` and `readelf --version-info` on each executable, runtime and native dependency. The standalone and runtime here need the glibc loader, libc, libpthread, libdl and libm. The Rollup addon also needs libgcc_s and librt. A compatible module ABI alone cannot guarantee those dependencies are present.

## Open gates

The compiler still consumes prebundled JavaScript. Validate source-level types, additional island hosts and navigation, user plugins, localized pages, stack traces and other worker and native dependency layouts before promoting AOT. Browser code still executes in the browser. PAAS still needs authenticated release records, integration with the verified launcher and rollback tests on the deployment hosts. Windows and repeated performance measurements remain outstanding. Keep the runtime release independent of this preview.

## Precompiling Elysia routes

With Elysia 2.0.0-rc.13 and Bun 1.5, set `compile: { elysiaAot: true }` in
`absolute.config.ts` and run `absolute compile server.ts --aot`. This
experimental option uses `elysia/plugin/aot/bun` to include route handlers
in both outputs. JIT ignores it. Leave the option unset to keep standard
AOT behavior.

Capture imports your server entry once more in a child process with
production settings. Export the Elysia app as `server`, `app` or default.
Top-level code runs with build credentials and can perform real writes.
Keep migrations, timers and external startup jobs out of route registration.
Use `process.env.ABSOLUTE_CAPTURE_ROUTES === '1'` to skip those jobs only.
Keep routes, schemas and hooks consistent between capture and runtime.
Register a different hook list when behavior changes, since substituting
a different function in the same slot may escape drift detection.

Capture failures stop compilation. Elysia retains its runtime compiler for
route changes it detects and may log a fallback warning. This extra build
step can increase artifact size and runs even before checking pair reuse.

### Registration snapshot

After Elysia produces its manifest, the same capture child records route
order, effective methods and paths, and which registrations share an owner.
The compiler relates file handlers to file graph modules by source identity.
A prefixed route can still refer to the same source. Matching by URL alone
would conflate overrides and duplicate registrations.

The internal snapshot records inherited, application and route-local hooks
separately. Linked blocks preserve order and shared middleware references.
Owner and handler numbers are local to one capture. They cannot detect
replacement of one function by another in the same slot. Plugins without
routes can contribute hooks without appearing as separate route owners.
The snapshot describes registrations before runtime replay and deduplication.

This reader depends on the Elysia 2 RC registration layout. Unknown records,
unsupported hook combinations and unresolved scopes remain opaque. The
snapshot does not authorize direct dispatch or change replay. The compiler
removes the temporary graph and embeds only the existing Elysia manifest.
No second application import or public route introspection is needed.

The Linux x64 smoke check used Bun 1.5.0+absolute.1 and Elysia rc.13.
It launched standalone and shared AOT in fresh directories with empty
HOME and TMPDIR. For both outputs, GET /api/test/42 recorded root,
plugin and route hooks in that order and POST /test returned 200. With
an additional root guard enabled only at launch, Elysia reported runtime
compilation and both methods returned 403. This checks hook-list drift.
It does not establish equivalence for changes within a handler body.

### Compiler route registry

With Elysia capture enabled, the compiler joins the file route snapshot
from the same asset build to the ordered Elysia registrations. It keeps the
declared path, typed path and mounted URL separate. For example, both
`/shop` and `/shop/:item` can belong to one `[[item]]` source typed as
`/shop/:item?`. A plugin prefix changes only the mounted URL.

Set `ABSOLUTE_BUILD_TRACE=1` to see a `compiler-route-registry` record
in the private build journal under `.absolutejs/diagnostics`. The record
contains counts and capture status. The registry stays in memory.

| Field | Meaning |
| --- | --- |
| matched | One registration links to the file page or generated POST action with no duplicate destination. |
| missing | No corresponding registration was observed. An explicit GET can intentionally shadow a file page. |
| ambiguous | Multiple candidates or conflicting destinations prevent a unique match. |
| opaque | Capture lacks enough information to classify a declaration. |
| unverified | A POST URL is a candidate for a generated action. The URL cannot prove handler identity. |
| unmatched | A captured file handler has no corresponding page or action declaration. |
| opaqueMiddleware | Number of captured registrations with unresolved middleware, including explicit routes. This count can overlap matched pages. |

A match identifies a registration. It grants no permission to serve it from
cache. The registry does not alter registration order, dispatch or Elysia replay.

During capture the generated action plugin records the handler reference,
file page ID, server module, export binding and declared POST path. The
observer checks the plugin instance and handler identity, then disambiguates
shared handlers by path. A prefix can change the mounted URL. An unrelated
POST at the same address cannot prove a match. Conflicting registrations
remain ambiguous. The compiled server excludes the capture metadata.

### Guards on compiled pages

Keep guards registered during prerendering and at launch. Use
`isPrerendering()` in the guard to let the build through. Verify the
`.guarded` marker and the denied response before deployment. Marked pages
continue to use the guard probe before serving stored content.

For an unmarked capture, compiled JIT and AOT inspect the live Elysia
routes once on the first stored request. A route with a live
`beforeHandle` other than AbsoluteJS request bookkeeping goes through
the application, even if it was public during the build. An explicit HEAD
route handles its own request. Ambiguous routes and an unavailable route
table also fall through to the application. An unrelated guard can reduce
cache hits on parameterized routes when a safe match cannot be established.
Install all guards before the application starts serving requests. This
check does not track later mutation of the route table or invalidate
responses already stored in an external cache.

Linux x64 checks with Bun 1.5.0+absolute.1 exercised compiled JIT and both
AOT outputs in fresh directories. Each format served a previously public
React page with GET and HEAD until a launch-only guard was enabled. With
that guard, both methods returned 403. The dynamic variant and generated
default and named POST actions also returned 403. An unrelated public
route retained its stored HTML. The AOT journal matched four file page
registrations and four generated actions, including optional paths.

## Relocated applications

Prefer literal imports such as `await import('./adapter')` for modules that
ship with the app. Both AOT outputs bundle these modules. For operator
settings, pass an absolute path or resolve a relative path against the
directory where the process started. The compiled server changes its
working directory to its extracted files before it imports the app.

```ts
import { resolve } from 'node:path';

const base = process.env.ABSOLUTE_LAUNCH_DIR ?? process.cwd();
const settings = process.env.APP_SETTINGS;
const config = settings ? await Bun.file(resolve(base, settings)).json() : {};
```

If a trusted plugin must be installed after compilation, set
`compile.aotAllowCodeFromDisk` to `true` at build time. This enables Bun's
disk loader for the entire standalone and shared programs, including
dynamic imports, require and workers. It can increase size and startup
cost. Leave it off for self-contained builds. JIT keeps its existing disk
loader. Use operator-controlled paths and verify all external modules and
their dependencies separately. The AOT manifest covers the compiled
outputs, not later additions to the filesystem.

The server loads lazily. Probe `/__absolute/ready` before routing traffic.
If server initialization throws, runtime requests return an uncached 503
and the server logs the failure once. Correct the settings and restart.
Embedded assets can still respond while the server is unavailable.
