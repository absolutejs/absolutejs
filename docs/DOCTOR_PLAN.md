# AbsoluteJS Doctor implementation plan

The first rollout will give AbsoluteJS and standalone Bun projects the same way to find setup problems. Start with the framework, Compute and Queue. A provider is a package's optional module for checks that cannot be answered from its published data.

## Implementation status

[Doctor 0.1.0](https://github.com/absolutejs/doctor) implements the standalone metadata checks. Install it with `bun add -d @absolutejs/doctor` and run `bun run absolute-doctor --list`. With Queue installed, `bun run absolute-doctor --queue --json` checks the package contract and peer requirements. Doctor 0.2 adds executable providers. The framework adapter combines both sets of checks and retains the original command through `--framework-only`. Doctor 0.3 grants build access to a single selected provider. Compute 0.12 checks native tasks and compares signatures on request. Queue 0.10.5 checks settings and selected store factories in JavaScript and TypeScript source. Both providers work through the shared host without package-specific switches. Doctor 0.4 and AbsoluteJS beta.516 introduce scoped local repairs, dry runs and opt-in framework dependency alignment.

## Target user experience

| Command | Scope |
| --- | --- |
| `absolute doctor` | Existing framework checks plus quick, applicable local checks for direct dependencies |
| `absolute-doctor` | Same engine in a Bun project, with no framework, config or Elysia requirement |
| `absolute doctor --list` | List discovered packages, versions, capabilities and unsupported contracts from metadata alone |
| `absolute doctor --compute` | Focus on Compute, including detailed local task inspection |
| `absolute doctor --queue` | Focus on Queue, its declared settings and store wiring |
| `absolute doctor --package @vendor/jobs` | Focus on an installed direct dependency by exact name |
| `absolute doctor --all` | Run all applicable local checks including detailed inspection |
| `absolute doctor --compute --build` | Explicitly compile trusted Rust tasks offline for signature comparison |
| `absolute doctor --json` | Emit one machine-readable report, including when a provider fails |
| `absolute doctor --types` | Preserve the framework's existing type-cost report |

Use the same package selectors on both binaries. Reserve short package flags for official packages. Derive them from the installed, validated `@absolutejs/<name>` identity. Reserve built-in flags first. A conflicting name requires the exact package selector. Ignore any alias requested by a third party. Accept repeated selectors as a union, run each selected package once, and reject unknown selections with a suggestion from `--list`. An explicit selection narrows the report, including fixes. A Queue issue must never make a Compute-only check fail.

The default stays useful without starting an application, connecting to services, downloading dependencies, compiling Rust or changing files. Preserve existing local port checks and disclose that the existing framework path evaluates `absolute.config.ts`. Keep the metadata-only listing independent of that path. A package check can be unavailable, which is distinct from passing.

## Decisions and package boundaries

- Put the engine, report schema and standalone `absolute-doctor` binary in `@absolutejs/doctor`. Use the same Business Source License 1.1 template as Compute. The engine depends on the manifest contract, with no framework or Elysia runtime dependency.
- Keep `absolute doctor` as the primary framework entry point. AbsoluteJS owns config, port, type graph, duplicate packages, replacements, framework directories and type costs. The standalone tool must work in a Bun project with no AbsoluteJS config. Leave `absolutejs diagnostics` for browser captures and `@absolutejs/health` for deployed probes.
- Discover compatible direct dependencies including installed dev and optional dependencies. Do not walk transitive dependency trees. Resolve from the selected project's directory, including hoisted installs and linked workspaces. Use package identity and real paths, never import the package root for discovery.
- Start with `absolutejs.manifestContract` and `./manifest.json`. The local survey found 69 distinct packages declaring this export across 70 checkouts, including both contract versions. Coverage measures readable metadata. Only packages with applicable requirements get baseline checks. Do not equate installation with active use.
- Prefer `peerDependencies` for the host's actual requirements. Use manifest peers for additional context and detect actionable disagreements. Queue's host Elysia range and manifest range differ. A textual difference alone does not establish a conflict. Optional missing peers are allowed. Evaluate environment conditions only from known settings. Report unknown conditions as skipped. List service requirements without claiming connectivity.
- The provider contract is versioned separately from the manifest contract. A package can ship either or both. No central list of package implementations. A new compatible provider can ship without a framework release.

## Delivery order and acceptance gates

### 1. Standalone manifest checks in `~/abs/doctor`

- [x] Publish a typed library and CLI with metadata discovery, schema validation, baseline peer and environment checks, listing, focused selection, human output and JSON. This milestone does not load executable providers.
- [x] Use stable check IDs, package identity, status, label and actionable detail. Keep output deterministic, redact by construction and avoid echoing untrusted exception text. Record skipped checks separately from success. Return 0 for no failures, 1 for failed checks and 2 for invalid invocation or project input.
- [x] Test linked, hoisted, scoped, malformed, absent, optional, duplicate, unsupported and transitive dependencies. Test output with sentinel secrets, bad selectors and package entry points that throw if imported. Smoke-test the packed CLI outside the repository against a real published manifest.

Evidence from the first build is available in [the cross-platform CI run](https://github.com/absolutejs/doctor/actions/runs/49691810351). Seven tests covered 28 assertions on each platform. A separate clean Bun project installed the tarball with Queue 0.10.4 and Elysia 2.0.0-rc.1. The package selector reported a valid contract and a compatible peer. The wider linked fixture validated all 69 distinct manifests. A schema pass only describes the metadata.

### 2. Framework adapter and executable providers

Compatibility work in AbsoluteJS. Add tests around the existing `runDoctor` output before touching the runner. Extract a framework adapter returning findings, then let the command compose them with Doctor's `diagnose` output. Move selector parsing and text rendering from the standalone CLI into reusable functions in Doctor. Compare the same temporary app under both binaries, with JSON output, one broken peer and no changes to the working tree. Keep metadata checks usable independently of executable providers. Preserve a framework-only fallback.

Provider runner in Doctor. Require its conformance tests to pass against the packed library with a fake third-party package before adding Compute. The diagnostic host must support separate providers without a framework dependency or a hard-coded switch on package names.


- [x] Freeze fixtures for `src/cli/scripts/doctor.ts`, `src/cli/usage.ts` and the Doctor docs. Add a built-in framework adapter. Preserve existing `checks`, `fixes`, `absoluteDuplicates` and optional `types` fields, labels and failure exits. Add provider details separately. Preserve existing flags, including `--types`. Run parity tests before switching the binary.
- [x] Define a typed provider helper and a conformance fixture. Provider metadata is `absolutejs.doctorContract: 1` with a dedicated `./diagnostics` export. Validate versions and resolve within the declared package. Support automatic participation by any compatible direct dependency. Use type-only imports for providers where possible.
- [x] Run detailed package code only when applicable. Default to bounded local checks. Pass a small context containing project root, selected capabilities, cancellation and requested scope. Return structured findings and declarative fix proposals. Deduplicate by package and stable check ID. Start with sequential execution, per-provider deadlines and bounded output.
- [x] Treat executable providers as trusted project code, including third-party code. Use a subprocess for crash isolation, keep stdout under host control, minimize inherited secrets and terminate timed-out child trees. This alone does not enforce filesystem or network isolation. Keep a metadata-only mode for untrusted projects that bypasses config and providers. Never call manifest tools during discovery.
- [x] Test one provider throwing, hanging, printing secrets, returning malformed data or attempting to claim another package's identity. The rest of the report must survive and JSON must remain parseable. Block unsupported provider versions with an actionable finding.

### 3. Compute as the first specialized provider

- [x] Publish `@absolutejs/compute/diagnostics` from Compute. Reuse source selection, workspace metadata, generated ownership, native library header and binding checks from Compute. Keep its worker pool and FFI runtime out of the discovery path.
- [x] A TypeScript-only project has no Rust requirement. When a native task is present, check source conflicts, targets, toolchain availability and lockfiles. Include evidence for each task. Report custom bindings as manually maintained unless a verifiable contract is available. A matching library header alone cannot prove ABI compatibility.
- [x] Gate compilation behind `--build`. Use temporary output, offline locked builds and one Cargo job. No implicit fetching, regeneration or loading of native libraries. Test a stale binding, wrong target, edited binding, shared workspace, missing toolchain and a valid standalone Bun project. Verify the task source tree is unchanged.

### 4. Queue proves reuse

- [x] Reuse Queue's published settings schema and store contract. Check only available evidence for concurrency, worker mode and selected adapter. Never assume Redis or Postgres. Unknown runtime wiring stays unverified. No job claims, enqueues, worker startup or live probes.
- [x] Test memory, Postgres and Redis fixtures, worker-disabled apps and dynamic settings. Install Compute and Queue together, break one and prove focused checks stay independent. Keep provider-specific conditionals out of the engine.

The [Queue provider](https://github.com/absolutejs/queue/commit/d973d8f) checks direct imports and simple local bindings without evaluating application modules. Findings describe source calls, which can include inactive branches. A declared factory contract cannot establish database connectivity or worker liveness. Run `bun run build`, `bun run test:doctor` and `bun tests/doctor.mjs --framework` in Queue for packed coverage using the published adapters and Compute 0.12.

The [trusted publisher](https://github.com/absolutejs/queue/actions/runs/49708117394) built Queue with Bun 1.4.2. The local Bun 1.4.4 and public bundles differed. Both CLI suites passed again with `QUEUE_TARBALL` pointing to the public 0.10.5 tarball after verifying its SHA-512 against npm.

#### Local performance sample

Standalone Doctor 0.3.0, Queue 0.10.5, Bun 1.4.4 on Linux x64. Five fresh `absolute-doctor --json` processes per fixture, default scope, with a 512 MiB memory cap and CPU quota of 235%. First invocation and median of the next four are shown separately. Filesystem caches were left intact. GNU time reports maximum RSS for an individual process, so this value excludes concurrent memory in other processes.

| Fixture | First | Repeat median | Maximum RSS |
| --- | ---: | ---: | ---: |
| Queue and Elysia, one memory store call | 380 ms | 370 ms | 70,988 KiB |
| Same plus 200 direct packages without providers and 1,000 additional 2 KiB TypeScript files | 360 ms | 360 ms | 74,084 KiB |

These figures include CLI startup. Additional providers and files with actual Queue imports would add work.

### 5. Repairs and adoption

- [x] Add `--fix --dry-run` and `--fix` for reviewed, reversible local actions. Validate target paths and preconditions, preview changes, skip conflicting edits and rerun affected checks. Providers propose structured operations. The host must never run arbitrary suggested shell strings.
- [x] Require `--fix --install` for downloads and reinstalls. Stage stale copies in a temporary backup and gate override changes and Bun installation together. Announce this behavior change and test it before enabling provider repairs. On failure report affected paths, restore owned edits where safe and explain any partial installation. Never promise to undo external package scripts.
- [x] Update `~/abs/docs` Doctor and CLI reference pages, search index, starter examples and each package README. Document trusted execution, standalone use, CI exit codes and flags. Defer live service probes, remote agents, editor integrations and broader custom providers until both initial providers pass the same conformance suite.

Validated the local repair engine on Linux, macOS and Windows. Package selection excludes framework fixes and install permission.

### Lifecycle scripts during dependency repair

From beta.517, `absolute doctor --fix --install` uses `bun install --force --ignore-scripts`. Preview and execution share the same argument list. There is no fallback that enables scripts. Packages requiring lifecycle setup may need a separate, reviewed step. Framework configuration and diagnostic providers still execute as trusted code.

In a disposable project with a workspace and a trusted local dependency, ordinary forced installs ran the fixture hooks on Bun 1.4.4 and 1.4.5+absolute.2. The same installs with script suppression created a lockfile and installed the dependency without producing hook markers. A missing local dependency exercised failure recovery. Beta.517 restored Doctor's own edits but could leave other dependency changes.

### Staged dependency repair

Starting with beta.518, Doctor installs in a temporary project first. If Bun
fails, your live manifest, lockfiles and dependency directories stay in place.
Doctor checks the staged dependency graph and checks for concurrent edits
before swapping the outputs. A successful repair replaces dependency trees,
so keep custom files outside `node_modules`. If a swap fails, Doctor attempts
to restore the previous paths and reports the backup location if recovery
is incomplete.

From beta.519 Doctor chooses a private staging directory beside the project
or in your home directory on the same filesystem. It estimates space from
the current installation and copied inputs plus 16 MiB. Actual usage can
vary. Close other installers. Linked dependency directories, negated
workspace globs and local packages outside the install root are unsupported.

If a repair stops unexpectedly, run `absolute doctor` from the project or a
workspace. Preview recovery with `absolute doctor --fix --dry-run` and apply
it with `absolute doctor --fix`. Recovery runs alone, without downloads or
providers. Run Doctor again for diagnostics. If the local CLI is unavailable,
use a separate installation of the same AbsoluteJS version from the affected
project directory.

Keep the hidden `.absolute-doctor-*` directory until recovery finishes.
Doctor checks the journal and file metadata before restoring backups.
If paths conflict, preserve both copies and inspect the reported location.
The swap spans multiple paths. Storage failure, lost writes or concurrent
changes can still require manual recovery.

Tests exercise a real install failure, workspace resolution after cleanup, changed inputs, writes to both lockfile formats and workspace dependencies, an unresolved duplicate after installer success and a blocked rename during activation. The install uses the existing lifecycle-script gate. Temporary files and backups are discarded after successful activation or rollback.

## Release discipline

Each phase lands as independently tested changes in its owning repository. Build locally before pushing. Use signed source receipts and a separately signed local artifact where supported. Keep CI fallback and verify published tarballs independently. Release Doctor before consumers, test against the public version, then update framework, providers, starters and docs in dependency order. Use normal fast-forward pushes and preserve concurrent work. Record cold and warm run times and peak memory on small and many-package fixtures before enabling default execution. Keep an escape hatch to the framework-only checks during rollout.
