# AbsoluteJS mobile project inspection

Run mobile inspection from the application root—the directory containing the
application `package.json` and AbsoluteJS config:

```sh
cd /absolute/path/to/the/application
bunx absolute mobile inspect --config absolute.config.ts
```

For a stable report that can be attached to an issue or CI artifact, use JSON:

```sh
bunx absolute mobile inspect --config absolute.config.ts --json
```

CI can require the generated bundle to pass route, runtime, capability, and
SHA-256 validation:

```sh
bunx absolute mobile inspect \
  --config absolute.config.ts \
  --json \
  --require-bundle
```

`absolute mobile ci github` uses this secret-free pull-request gate, then runs
the complete platform-scoped release doctor after a signed native build.

`mobile inspect` is read-only. It does not generate a bundle, synchronize
Capacitor, launch an emulator, contact the production server, or modify native
projects.

## Checking build requirements

`absolute mobile check` lists everything a mobile production build requires of
the project, all at once and with the fix for each, without building:

```sh
bunx absolute mobile check src/backend/server.ts --config absolute.config.ts
bunx absolute mobile check src/backend/server.ts --json
```

`absolute prepare`, `start` and `compile` run the same check before they build
anything. It reads config, `package.json`, installed packages and the server's
source. It never runs the server, so it needs none of the app's secrets. It
does evaluate `absolute.config.ts`, as every command does.

The JSON report is `{ format, ready, requirements }`. Each requirement has an
`id`, a `detail`, a `status`, a `fix` unless it is met, and `packages` (exact
specs) when the fix is an install. The status is one of:

- `met`;
- `unmet`: a build stops on it, `ready` is `false`, and the command exits 1;
- `unverified`: it depends on values only the running app has. A build warns
  and continues.

The requirement IDs are `config`, `server-entry`, `entry-route`,
`capability-packages`, `native-auth.oidc`, `push.auth`, `push.registrar`,
`deep-links.apple`, `deep-links.android`, `sync-schema`, `updates.registry`, and
`expo-native-routes`. Only those that apply to the project are listed. The
deep-link ones apply once `mobile.deepLinks` sets `hosts`, `apple` or `android`;
a custom `scheme` alone needs no association files.

### When the build has to start the server

A build reads the mobile page routes from source by following the Elysia chain
from the entry's `server`, `app` or default export: prefixes, groups, guards,
plugins, plugin arrays, functions that return or receive an app, and imports
between project files. When something only the running app knows decides whether
or where a page is mounted, such as a conditional mount or a prefix from an
environment variable, `server-entry` is `unverified` and the build imports the
built server instead. That runs everything the app does at startup, so the build
then needs its environment. Mounting page routes unconditionally, with literal
paths, avoids it.

## What the report proves

The command reports:

- the effective Capacitor engine, target platforms, application identity,
  entry route, production origin, and deep-link surface;
- project-relative bundle and native-project directories;
- the installed and declared versions of the AbsoluteJS and Capacitor runtime
  packages used by the application;
- device capabilities discovered from application source and the exact native
  plugin versions they require;
- whether iOS and Android native projects exist;
- whether the embedded bundle manifest is present and structurally valid;
- embedded build/runtime identity, page and route counts, represented
  frameworks, Auth/Sync presence, and whether the entry resolves locally;
- whether the embedded capability list still matches current source imports;
  and
- the release-doctor check IDs and statuses, without their potentially
  path-bearing detail text.

A `missing` bundle is expected before the first production prepare/build. Build
the application and rerun inspection:

```sh
bunx absolute prepare src/backend/server.ts --config absolute.config.ts
bunx absolute mobile inspect --config absolute.config.ts
```

An `invalid` bundle means inspection found a mismatched app/origin, unsupported
manifest format or framework, missing route/page relationship, missing local
asset, path that escapes the bundle, or an entry route not owned by the embedded
app. Rebuild first; if it remains invalid, include the JSON report in the issue.

`Release projection: not ready` is not the same as an invalid bundle. It means
one or more native release-doctor checks still fail—for example, a platform has
not been initialized or its production-safe Capacitor projection has not been
synchronized. Run the detailed doctor locally for remediation:

```sh
bunx absolute mobile doctor release --config absolute.config.ts
```

For a redacted CI release-compliance artifact, use:

```sh
bunx absolute mobile doctor release --config absolute.config.ts --json
```

Unlike the detailed human doctor, this JSON contains no paths, details, or
remediation text. It reports public app identity/origin/platform facts,
format-versioned check IDs and statuses, aggregate totals, and the manual review
categories that static analysis cannot prove. The enforced boundary and each
manual obligation are documented in
[`MOBILE_SECURITY_THREAT_MODEL.md`](MOBILE_SECURITY_THREAT_MODEL.md).

## Safe sharing boundary

The JSON report intentionally excludes credentials, environment values,
certificate fingerprints, Apple/Google account data, device identifiers,
release-doctor detail strings, and absolute filesystem paths. Application IDs,
package versions, configured public origins, deep-link hosts/schemes, routes,
and project-relative paths are not treated as secrets. Review those public
identifiers before sharing if the project itself is confidential.
