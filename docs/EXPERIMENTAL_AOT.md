# Experimental paired AOT builds

On a Bun 1.5 host, run `absolute compile server.ts --aot --outfile ./site`. The CLI builds the client assets and prerenders routes once. Then it compiles the same generated entry twice, first as a standalone executable and then as a shared program. Run `./site` or `bun --aot-program-file ./site.aot`. The existing JIT path remains the default and accepts `--jit`. Remove cross-compilation targets for AOT.

Keep `site.aot.json` with both files. Compare the runtime revision, platform, architecture and all three SHA-256 digests against trusted build records. The JSON file is unsigned. This preview does not enforce runtime compatibility on launch. Build in a new directory and switch releases only after verification. Compilation failures leave the old pair in place, but a filesystem error during the final renames can interrupt replacement. Keep the previous matched set for rollback.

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

## Open gates

The compiler still consumes prebundled JavaScript. Validate source-level types, mixed-framework islands on the same page, user plugins, localized pages, stack traces and other worker and native dependency layouts before promoting AOT. Browser code still executes in the browser. Shared-runtime deployment needs authenticated artifacts, enforced runtime matching and rollback tests. Windows and repeated performance measurements remain outstanding. Keep the runtime release independent of this preview.
