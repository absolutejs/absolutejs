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
