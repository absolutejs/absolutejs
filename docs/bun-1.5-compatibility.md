# Bun 1.5 browser build compatibility

Linux x64, 2026-12-29. A React build that set JSX development and Fast
Refresh without top-level development failed on stock Bun 1.5.0. The
browser build now passes its mode explicitly. Both React paths enable
development whenever Fast Refresh is requested.

Run the following from the repository root after a frozen install.
Complete the package build before checking fixture imports against its
generated declarations.

```sh
bun run build
bun run check:package
bun run typecheck
bun test tests/unit/build/{resolveBuildMode,angularJitSourcemap,bunStringRawUnicodePlugin,patchRefreshGlobals,reactShimAliasPlugin,rewriteImportsPlugin,bunBuildConfig,computeTasks}.test.ts tests/unit/core/dataCache.test.ts
```

| Runtime | Focused tests | Package build, changelog, typecheck |
| --- | --- | --- |
| 1.4.5+absolute.2 | 62 passed | Unmeasured |
| 1.5.0 (9749a871a) | 60 passed, two Angular source map tests skipped | Passed |
| 1.5.0+absolute.1 (9749a871a) | 62 passed, including both Angular maps | Passed |

Both 1.5.0 builds passed the copied-executable test in
`tests/integration/compile-published.test.ts` with all 42 assertions.
Set `ABSOLUTE_TEST_PUBLISHED_BETA=1` and point
`ABSOLUTE_TEST_PACKAGE_SPEC` at the absolute path of a local tarball
from `bun pm pack --ignore-scripts` to include the native fixture.
Both tarballs had SHA-256
`0b2d3886141387534e355ff0a5b8bff6f917d6e074213561c6f3feecd2cc4aef`.
This exercises the existing standalone compiler. Full-site AOT and
browser hydration need separate validation.

## Framework checks on 2026-12-29

The [integration results](bun-1.5-integrations.tsv) record the last run
of each selected file, including reruns after fixes. Linux x64 with
1.5.0+absolute.1 passed 512 tests across 107 files. Run each file in its
own Bun process, sequentially within a checkout. The test preload deletes
the shared test build directory on exit. Running a second test process
there during browser navigation caused missing assets on the first run.

- React, Vue, Svelte, Angular, HTML and HTMX passed the development update
  tests and all 30 directed navigation transitions. The mixed React,
  Svelte and Vue island fixture caught a production React Refresh runtime
  in a development dependency bundle. The dependency and hot-update
  builds now request development mode and invalidate stale vendor caches.
- Angular localization passed 174 assertions across production and dev.
  Bun 1.5 lowers some non-ASCII tagged templates to a raw template helper.
  Restoring the tag before Angular translation preserved interpolations
  and isolated English, French and German responses during concurrent SSR.
- All 15 standalone tests passed, including Docker, source removal,
  deferred chunks and workers across four Vue releases. The Blob type
  check compares the executable with its host Bun because 1.5 preserves
  the given text/plain type and 1.4 appended a charset.
- Stock 1.5 passed the React remount fallback skipped by the patched
  runtime. The 17-file unit sample passed 141 tests on 1.4.5+absolute.2
  and 139 on stock 1.5 with two Angular map skips.

The full patched Linux unit run with ABSOLUTE_BUILD_WORKERS=2 passed
4,703 tests. Both skipped scaffold comparisons passed separately with
CREATE_ABSOLUTEJS_DIR pointing at create-absolutejs 4461d90. The package
build, typecheck, client bundle isolation, changelog, formatting and lint
checks passed. Lint reported warnings.

On Windows x64, the earlier vendor fix was checked with the Linux-built
package distribution and a native frozen install. The patched Windows
runtime passed the production prepare-and-serve check for six routes
and their scripts, plus 15 build mode and vendor tests. The Windows run
preceded the Angular localization fix. It did not exercise the full
Linux browser suite or native AOT for a website.
