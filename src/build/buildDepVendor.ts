import { provideBufferGlobalIn } from './bufferGlobal';
import { mkdirSync, readFileSync } from 'node:fs';
import { isWorkspacePackageSpecifier } from './workspacePackages';
import { isBuiltin } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { rm } from 'node:fs/promises';
import { build as bunBuild, Glob, type BunPlugin } from 'bun';
import { generateVendorEntrySource } from './vendorEntrySource';
import {
	resolveBrowserBuildMode,
	resolveVueFeatureFlags
} from './resolveBuildMode';
import { isStylePath } from './stylePreprocessor';
import { isTestSourcePath } from '../utils/isTestSourcePath';
import { devProfileEnabled } from '../utils/startupTimings';

// `@`-scoped packages get an underscore prefix so `@foo/bar` and `foo/bar`
// produce distinct vendor filenames (both would otherwise collapse to
// `foo_bar` and overwrite each other on disk). This matters in practice for
// Firebase, which exposes a public surface (`firebase/app`) that re-exports
// from the implementation package (`@firebase/app`) — both need their own
// vendor file so the implementation file can be the single shared singleton
// and the public file can re-export through it.
const toSafeFileName = (specifier: string) => {
	const prefix = specifier.startsWith('@') ? '_' : '';

	return (
		prefix +
		specifier.replace(/\//g, '_').replace(/@/g, '').replace(/-/g, '_')
	);
};

// The package a specifier belongs to: `@use-gesture/core/actions` →
// `@use-gesture/core`, `rxjs/operators` → `rxjs`. Used to group a package's own
// subpaths so they build together and share internal chunks (see
// buildDepVendorPass).
const packageRootOf = (specifier: string) => {
	const parts = specifier.split('/');
	if (specifier.startsWith('@'))
		return parts.slice(0, 2).join('/') || specifier;

	return parts[0] ?? specifier;
};

const isResolvable = (specifier: string) => {
	try {
		Bun.resolveSync(specifier, process.cwd());

		return true;
	} catch {
		return false;
	}
};

const isBareSpecifier = (spec: string) =>
	!spec.startsWith('.') && !spec.startsWith('/') && !spec.startsWith('@src/');

const isAbsolutePackageSpecifier = (spec: string) =>
	spec === '@absolutejs/absolute' || spec.startsWith('@absolutejs/absolute/');

// Known specifiers that are already handled by framework-specific vendors.
// React/Svelte/Vue have finite, well-known entrypoints so they're listed
// exactly. Angular publishes an open-ended ecosystem under @angular/* (router,
// forms, common/http, animations, material, cdk, …); we externalize the whole
// namespace via FRAMEWORK_NAMESPACE_PREFIXES so users can adopt new @angular/*
// packages without DI identity-mismatch bugs.
const FRAMEWORK_SPECIFIERS = new Set([
	'react',
	'react-dom',
	'react-dom/client',
	'react-dom/server',
	'react/compiler-runtime',
	'react/jsx-runtime',
	'react/jsx-dev-runtime',
	'svelte',
	'svelte/internal',
	'svelte/internal/flags/async',
	'svelte/internal/flags/legacy',
	'svelte/internal/client',
	'svelte/internal/disclose-version',
	'svelte/server',
	'svelte/store',
	'svelte/compiler',
	'vue',
	'vue/server-renderer',
	'@vue/compiler-sfc'
]);

const FRAMEWORK_NAMESPACE_PREFIXES = ['@angular/'];

const isFrameworkSpecifier = (spec: string) =>
	FRAMEWORK_SPECIFIERS.has(spec) ||
	FRAMEWORK_NAMESPACE_PREFIXES.some((prefix) => spec.startsWith(prefix));

const FRAMEWORK_EXTERNALS = [
	...FRAMEWORK_SPECIFIERS,
	...FRAMEWORK_NAMESPACE_PREFIXES.map((prefix) => `${prefix}*`)
];

const isSkippedFile = (file: string) =>
	file.includes('node_modules') ||
	file.includes('/build/') ||
	file.includes('/dist/') ||
	file.includes('/indexes/') ||
	isTestSourcePath(file);

// A stylesheet from a package is served as a file, which puts its rules on
// the page. Bundled as a script it does nothing, and Bun's output for it
// calls a helper that is not there.
const isDepSpecifier = (path: string) =>
	isBareSpecifier(path) &&
	!isStylePath(path) &&
	!isBuiltin(path) &&
	!isFrameworkSpecifier(path) &&
	!isAbsolutePackageSpecifier(path) &&
	// The app's own workspace packages are served as source, not vendored.
	!isWorkspacePackageSpecifier(path);

const isFrameworkRootCandidate = (path: string) =>
	isBareSpecifier(path) &&
	isFrameworkSpecifier(path) &&
	!isAbsolutePackageSpecifier(path);

type ScannedSpecifiers = {
	dep: string[];
	framework: string[];
};

/* The specifiers one file imports; none when it cannot be read or parsed. */
const importPathsOf = async (file: string, transpiler: Bun.Transpiler) => {
	try {
		const content = await Bun.file(file).text();

		return transpiler.scanImports(content).map((imp) => imp.path);
	} catch {
		// unreadable file, skip
		return [];
	}
};

const readFileSpecifiers = async (
	file: string,
	transpiler: Bun.Transpiler
): Promise<ScannedSpecifiers> => {
	const paths = await importPathsOf(file, transpiler);

	return {
		dep: paths.filter(isDepSpecifier),
		framework: paths.filter(
			(path) => !isDepSpecifier(path) && isFrameworkRootCandidate(path)
		)
	};
};
const scanDirFiles = async (dir: string) => {
	const empty: string[] = [];
	const glob = new Glob('**/*.{ts,tsx,js,jsx}');
	try {
		const all = await Array.fromAsync(
			glob.scan({ absolute: true, cwd: dir })
		);

		// Exclusions apply inside the requested source root, not to its parents.
		// Published HMR sources themselves live under node_modules/.../dist.
		return all.filter(
			(file) =>
				!isSkippedFile(`/${relative(dir, file).replaceAll('\\', '/')}`)
		);
	} catch {
		return empty;
	}
};

const collectFileSpecifiers = async (
	files: string[],
	transpiler: Bun.Transpiler,
	dep: Set<string>,
	framework: Set<string>
) => {
	const results = await Promise.all(
		files.map((file) => readFileSpecifiers(file, transpiler))
	);
	for (const result of results) {
		for (const spec of result.dep) dep.add(spec);
		for (const spec of result.framework) framework.add(spec);
	}
};

const collectDirSpecifiers = async (
	dir: string,
	transpiler: Bun.Transpiler,
	dep: Set<string>,
	framework: Set<string>
) => collectFileSpecifiers(await scanDirFiles(dir), transpiler, dep, framework);

// Scan source files to find all bare import specifiers. `files` are extra
// individual sources outside the scanned directories (for example the mobile
// preview client, which only joins the vendor graph when mobile is configured).
const scanBareImports = async (
	directories: string[],
	files: string[] = []
): Promise<ScannedSpecifiers> => {
	const dep = new Set<string>();
	const framework = new Set<string>();
	const transpiler = new Bun.Transpiler({ loader: 'tsx' });

	await Promise.all([
		...directories.map((dir) =>
			collectDirSpecifiers(dir, transpiler, dep, framework)
		),
		collectFileSpecifiers(files, transpiler, dep, framework)
	]);

	return {
		dep: Array.from(dep).filter(isResolvable),
		framework: Array.from(framework).filter(isResolvable)
	};
};

// Walk a package's internal relative-import graph starting from `entryPath`,
// returning every bare specifier (subpath or sibling-package import) found
// along the way. Cycle-safe (per-call `seenFiles`) and depth-limited (defaults
// to 8 — deep enough for the CJS dev/prod-wrapper pattern that nests at least
// 2 levels, conservative enough to bound work on pathologically deep trees).
//
// Why this exists: many published packages — especially anything React-adjacent
// — ship a tiny CJS wrapper as their package "main" that conditionally
// requires `./pkg.cjs.prod.js` or `./pkg.cjs.dev.js`. Those wrapper files
// contain ONLY relative imports, so a one-file scan of the entry surfaces no
// bare specifiers at all. The actual bare imports (`react`, `three`,
// `zustand/traditional`, …) live in the dev/prod files. Without walking past
// the wrapper, those deep bare imports never reach the vendor pipeline; the
// browser later receives raw `import "zustand/traditional"` and fails module
// resolution on hydration. Concrete repro: @react-three/fiber's wrapper
// missed `zustand/traditional` until this walker existed.
//
// Walks across the SAME PACKAGE (relative paths from the entry's location)
// and stops at any bare or absolute specifier — bare ones go into the result
// for further per-spec processing by the caller. Resolution failures and
// unreadable files are silent skips (matches the rest of the vendor
// pipeline's "best-effort, never throw" stance).
const resolveFrom = (specifier: string, from: string) => {
	try {
		return Bun.resolveSync(specifier, from);
	} catch {
		return null;
	}
};

/* The specifiers a file on disk imports, or null when it cannot be read
 * or parsed. */
const importsOfModule = (path: string, transpiler: Bun.Transpiler) => {
	try {
		return transpiler
			.scanImports(readFileSync(path, 'utf-8'))
			.map((imp) => imp.path);
	} catch {
		return null;
	}
};

type QueuedModule = { depth: number; path: string };

const collectBareImportsFromFile = (
	entryPath: string,
	transpiler: Bun.Transpiler,
	maxDepth = 8
) => {
	const seenFiles = new Set<string>();
	const bareOut = new Set<string>();
	const queue: QueuedModule[] = [{ depth: 0, path: entryPath }];

	while (queue.length > 0) {
		const next = queue.shift();
		if (!next) break;
		const { depth, path } = next;
		if (seenFiles.has(path)) continue;
		seenFiles.add(path);
		if (depth > maxDepth) continue;
		const imports = importsOfModule(path, transpiler);
		if (imports === null) continue;
		const fromDir = dirname(path);
		imports.forEach((child) => {
			const isRelative = child.startsWith('.') || child.startsWith('/');
			if (!isRelative) bareOut.add(child);
			// Same-package relative — resolve from the importing file's
			// directory (NOT the original entry's) so multi-level walks
			// follow the actual filesystem tree. Resolution may fail for
			// dynamic globs or platform-conditional imports; skip silently.
			const resolved = isRelative ? resolveFrom(child, fromDir) : null;
			if (resolved !== null && !seenFiles.has(resolved))
				queue.push({ depth: depth + 1, path: resolved });
		});
	}

	return Array.from(bareOut);
};

// Resolve each bare specifier and scan its entry file for further bare imports
// (subpaths of the same or other packages). Bun's `external: ["rxjs"]` matches
// subpaths like `rxjs/operators` as a prefix, so any subpath a transitive dep
// imports needs its own vendor entry — otherwise the page bundle ends up with
// an un-resolvable `import "rxjs/operators"` and hydration 404s.
//
// Framework specs (e.g. `@angular/fire/compat/auth`) can appear as scan roots
// — their content is read and their non-framework descendants harvested — but
// the framework specs themselves are never added to the vendor list. Their own
// vendor pipeline (Angular/React/etc.) handles them. This is what surfaces
// subpaths like `@firebase/auth/internal` that an Angular package transitively
// imports through firebase-compat layers.
//
// Each spec's entry is walked through `collectBareImportsFromFile`, which
// follows relative imports inside the package — necessary for packages whose
// "main" is a tiny CJS wrapper that conditionally requires `./pkg.cjs.dev.js`
// or `./pkg.cjs.prod.js` (the actual bare imports live deeper). See
// collectBareImportsFromFile's comment for the full rationale.
/** Bounded so an unusually deep dependency graph cannot turn discovery into
 *  a measurable part of boot. Reached only by pathological trees; the walk
 *  below visits a package's entry file, not its whole source. */
const MAX_DISCOVERY_FILES = 2000;

/* Walk the dependency graph by FILE, resolving each import from the file that
 * wrote it rather than from the project root.
 *
 * Resolving everything from `process.cwd()` stops at the first package that is
 * not hoisted: with an isolated store, `postprocessing` is reachable from
 * `@react-three/postprocessing` but not from the project root, so it fails to
 * resolve, the walk gives up there, and everything beneath it becomes
 * invisible — including `three/examples/jsm/postprocessing/Pass.js`, which
 * resolves perfectly well and must be vendored. It survived into the built
 * bundle as a bare specifier, where nothing rewrites it and the browser cannot
 * load it.
 *
 * So traversal and vendorability are now separate questions. We walk THROUGH a
 * package we cannot vendor, and only collect the specifiers the project root
 * can resolve, since that is what a `/vendor/<name>.js` entry requires. */
export const collectTransitiveImports = async (
	specs: Iterable<string>,
	alreadyVendored: Set<string>,
	alreadyScanned: Set<string>
) => {
	const transpiler = new Bun.Transpiler({ loader: 'js' });
	const newSpecs = new Set<string>();
	const queue = [...specs].map((spec) => ({ from: process.cwd(), spec }));
	let visited = 0;

	while (queue.length > 0 && visited < MAX_DISCOVERY_FILES) {
		const next = queue.shift();
		if (!next) break;
		// Keyed by importer too: the same specifier resolves to different
		// files from different packages, and collapsing them would hide one.
		const key = `${next.from}\u0000${next.spec}`;
		if (alreadyScanned.has(key)) continue;
		alreadyScanned.add(key);
		const resolved = resolveFrom(next.spec, next.from);
		if (resolved === null) continue;
		visited += 1;
		const importerDirectory = dirname(resolved);
		collectBareImportsFromFile(resolved, transpiler)
			.filter(
				(child) =>
					isBareSpecifier(child) &&
					!isStylePath(child) &&
					!isBuiltin(child) &&
					!isFrameworkSpecifier(child) &&
					!isAbsolutePackageSpecifier(child)
			)
			.forEach((child) => {
				if (!alreadyVendored.has(child) && isResolvable(child))
					newSpecs.add(child);
				queue.push({ from: importerDirectory, spec: child });
			});
	}

	return newSpecs;
};

type VendorBuildOutput = Awaited<ReturnType<typeof bunBuild>>;

/* Pass after pass: each one walks what the last one found, and adds what
 * it finds to `allSpecs`, until a pass finds nothing new or the limit is
 * reached. */
const discoverTransitiveSpecs = async (
	frontier: Iterable<string>,
	allSpecs: Set<string>,
	alreadyScanned: Set<string>,
	passesLeft = MAX_VENDOR_DISCOVERY_PASSES
): Promise<void> => {
	if (passesLeft === 0) return;
	const additional = await collectTransitiveImports(
		frontier,
		allSpecs,
		alreadyScanned
	);
	if (additional.size === 0) return;
	for (const spec of additional) allSpecs.add(spec);
	await discoverTransitiveSpecs(
		additional,
		allSpecs,
		alreadyScanned,
		passesLeft - 1
	);
};

/** Per-entry externalization plugin.
 *
 *  Each vendor build pass receives N entries (one per discovered bare
 *  specifier) and runs them through a single `Bun.build` call. By default
 *  Bun would inline every non-`external` transitive dependency into each
 *  entry's output — meaning `firebase_auth.js` ends up with its own copy of
 *  `@firebase/component`, `firebase_firestore.js` ends up with another copy,
 *  and so on. Each inlined copy carries its own module-scoped state (the
 *  classic example: `@firebase/component`'s `_components` Map). When code
 *  registered in one bundle's copy is looked up via another bundle's copy,
 *  it appears unregistered — surfaces as `Component auth has not been
 *  registered yet` for Firebase. The same hazard applies to any package
 *  with module-scoped registries (cross-bundle event buses, plugin
 *  registries, etc.).
 *
 *  This plugin externalizes any import target that is one of the *other*
 *  known vendor specs, leaving only the entry's own spec to be inlined.
 *  After build, the post-build `rewriteVendorDirectories` step replaces the
 *  bare specifiers with `/vendor/<name>.js` URLs, so every vendor file
 *  references the same shared vendor file for any given dep. Result: every
 *  page bundle agrees on exactly one instance of every vendored dep, and
 *  module-scoped state is naturally singleton.
 *
 *  Importer disambiguation: the plugin distinguishes "this is the entry
 *  file for spec X importing X" (inline) from "any other file importing X"
 *  (externalize). The mapping from absolute entry-file path to spec is
 *  built when the entry files are written. */
// Note: a previous version of this file used a single Bun.build call for
// all vendor entries with a `dedupe` onResolve plugin that externalized
// cross-entry deps and let self-imports fall through. That hits a Bun
// bug where an onResolve plugin that matches a path and returns `null`
// (to fall through to default resolution) corrupts the bundle — Bun
// emits an exports list with no backing declarations. The fix is to
// build each entry separately with `external: [...other specs]`, so
// the self-import case never goes through any plugin.

/**
 * Strip `/* @__PURE__ * /` annotations from vendor sources before bundling.
 *
 * Why: Bun's tree-shaker drops a top-level declaration when it's annotated
 * as pure and only referenced via aliased re-exports
 * (`export { X as Y } from '...'`). The bundle ends up with `Y` listed in
 * its export clause but no `var X = ...` declaration, producing a hard
 * `SyntaxError: Export 'X' is not defined in module` at load time.
 *
 * Reproduced with `react-router`'s `Action` enum (re-exported as
 * `NavigationType`). The package's source has `var Action = / * @__PURE__ * /
 * ((Action2) => { ... })()` — Bun sees the pure annotation, considers the
 * IIFE droppable, and drops the declaration even though `Action` is the
 * only thing keeping `NavigationType` valid.
 *
 * Stripping the annotation forces Bun to retain the IIFE evaluation and
 * the resulting binding. The cost is a (very) small bundle-size increase
 * for genuinely-unused pure values, which is acceptable for a vendor
 * pipeline whose entire purpose is to ship every export of the package.
 */
const PURE_ANNOTATION = /\/\*\s*@__PURE__\s*\*\//g;

const createStripPureAnnotationsPlugin = (): BunPlugin => ({
	name: 'absolute-dep-vendor-strip-pure',
	setup(bld) {
		bld.onLoad({ filter: /\.(?:m?js|cjs)$/ }, async (args) => {
			const source = await Bun.file(args.path).text();

			return {
				// Once an onLoad hook reads a module, return that source even
				// when no annotation needs stripping. Falling through after
				// reading makes Bun perform a second concurrent read; on
				// hard-linked package stores this intermittently reports
				// "Unexpected reading file" and drops otherwise valid vendor
				// entries (observed with R3F/Drei and UploadThing).
				contents: source.includes('@__PURE__')
					? source.replace(PURE_ANNOTATION, '')
					: source,
				loader: args.path.endsWith('.cjs') ? 'js' : 'js'
			};
		});
	}
});

/* vue-router's ESM build reads Vue's compile-time feature flags as free
 * globals. The dep vendor is a dev build, so use the development values. */
const VUE_FEATURE_FLAGS = resolveVueFeatureFlags(true);

const buildDepVendorPass = async (
	specifiers: string[],
	vendorDir: string,
	tmpDir: string
) => {
	const entries = await Promise.all(
		specifiers.map(async (specifier) => {
			const safeName = toSafeFileName(specifier);
			const entryPath = join(tmpDir, `${safeName}.ts`);
			await Bun.write(
				entryPath,
				await generateVendorEntrySource(specifier)
			);

			return { entryPath, specifier };
		})
	);

	// One Bun.build per entry. Earlier passes used a single Bun.build for
	// all entries with a dedupe plugin that externalized cross-entry deps,
	// but Bun has a bug: when an `onResolve` plugin matches a path and
	// returns `null` to fall through to default resolution, Bun emits an
	// empty re-export shell — exports list survives but every backing
	// declaration is dropped. Reproduced any time the plugin's filter
	// matches an entry file's own bare-specifier import (the self-import
	// case, where the dedupe plugin needs to NOT externalize). Returning
	// an explicit resolved path instead of null forces Bun to resolve via
	// CJS rules, dropping the package's ESM exports map (and named
	// exports). The only correct fix is to never let the plugin match
	// self-imports: build each entry separately with `external` listing
	// the OTHER specs instead of using a plugin.
	//
	// Bun's `external` matches subpaths as prefixes, so listing `rxjs`
	// externalizes `rxjs/operators` too. When building the entry for
	// `rxjs/operators` we must drop `rxjs` from the externals — otherwise
	// the own-entry's `import * from 'rxjs/operators'` gets externalized,
	// the bundle ends up empty (just an `export * from 'rxjs/operators'`
	// shell), and the rewrite step turns that into `from
	// "/vendor/rxjs_operators.js"` — which IS the file itself, producing
	// a runtime self-cycle. Same hazard with any package/subpath pair
	// (`firebase` / `firebase/auth`, `@sentry/core` /
	// `@sentry/core/scope`, etc.). Drop any spec that's a prefix of, or
	// equal to, the current spec.
	const isPrefixOrEqual = (candidate: string, current: string) =>
		current === candidate || current.startsWith(`${candidate}/`);

	const otherSpecsFor = (current: string) =>
		specifiers.filter((spec) => !isPrefixOrEqual(spec, current));

	// CJS-style packages (e.g. @vapi-ai/web, @stripe/stripe-js's UMD path)
	// frequently call `require('X')` at runtime against a transitive
	// dependency. Bun preserves those calls when X is externalized, wrapped
	// in a `__require()` shim that throws "Dynamic require of 'X' is not
	// supported" in the browser — there's no synchronous module loader on
	// the platform. The only robust fix is to inline X into THIS vendor
	// (not the externalized URL form), so the require call resolves
	// against the package's own bundled scope rather than the shim.
	//
	// Detection is post-build: scan the output text for
	// `__require("…")`/`__require('…')` calls, extract the specifiers,
	// drop any that are currently externalized, and re-bundle. Iterate up
	// to 4 times so a chain of CJS packages each requiring the next one
	// resolves transitively. ESM packages never produce __require calls,
	// so they cost nothing.
	//
	// Inline scope is per-vendor: we only relax externals for the entry
	// that needs them. Other vendors that import the same dep via static
	// `import` continue to get the shared /vendor/<dep>.js URL after the
	// post-build rewrite, so nothing duplicates unnecessarily.
	const REQUIRE_CALL_RE = /__require\(\s*["']([^"']+)["']\s*\)/g;
	const MAX_INLINE_PASSES = 4;

	/* The externals a build's output still reaches through `__require(…)`:
	 * CommonJS requires Bun left as calls because the package was marked
	 * external. */
	const requiredExternals = (text: string, externals: Set<string>) => {
		REQUIRE_CALL_RE.lastIndex = 0;

		return new Set(
			[...text.matchAll(REQUIRE_CALL_RE)].flatMap(([, requiredSpec]) =>
				requiredSpec !== undefined && externals.has(requiredSpec)
					? [requiredSpec]
					: []
			)
		);
	};

	/* Build one entry; if its output requires an external, build it again
	 * with that package inlined, up to `passesLeft` builds in all. The
	 * last build's result is returned whatever it still requires. */
	const buildWithExternals = async (
		entryPath: string,
		externals: Set<string>,
		passesLeft: number
	): Promise<VendorBuildOutput> => {
		const result = await bunBuild({
			define: VUE_FEATURE_FLAGS,
			entrypoints: [entryPath],
			external: [...externals],
			format: 'esm',
			minify: false,
			naming: '[name].[ext]',
			outdir: vendorDir,
			plugins: [createStripPureAnnotationsPlugin()],
			splitting: false,
			...resolveBrowserBuildMode(true),
			target: 'browser',
			throw: false
		});
		const [output] = result.outputs;
		if (!result.success || !output) return result;
		const required = requiredExternals(await output.text(), externals);
		if (required.size === 0 || passesLeft <= 1) return result;
		for (const spec of required) externals.delete(spec);

		return buildWithExternals(entryPath, externals, passesLeft - 1);
	};

	const buildEntryWithCjsRequireResolution = (
		entryPath: string,
		specifier: string
	) =>
		buildWithExternals(
			entryPath,
			new Set([...FRAMEWORK_EXTERNALS, ...otherSpecsFor(specifier)]),
			MAX_INLINE_PASSES
		);

	// A package whose internal module-scoped state (registries, singletons)
	// is shared across its OWN subpaths must build all those subpaths in ONE
	// Bun.build with `splitting: true`, so the shared *internal relative* chunk
	// is emitted once instead of inlined into each subpath's output. Building
	// each subpath separately (as below for single-spec packages) duplicates
	// that chunk — e.g. `@use-gesture/core` and `@use-gesture/core/actions`
	// each get their own copy of `ConfigResolverMap`, so `registerAction`
	// (called via the actions subpath) writes one map while the Controller
	// (from the package main) reads the other and the drag action looks
	// unregistered. Cross-PACKAGE singletons stay deduped the existing way:
	// other packages' specs are still externalized to their own vendor files.
	const groups = new Map<string, typeof entries>();
	for (const entry of entries) {
		const root = packageRootOf(entry.specifier);
		const list = groups.get(root) ?? [];
		list.push(entry);
		groups.set(root, list);
	}

	const buildPackageGroup = (groupEntries: typeof entries) => {
		const groupSpecs = new Set(
			groupEntries.map((entry) => entry.specifier)
		);

		return bunBuild({
			define: VUE_FEATURE_FLAGS,
			entrypoints: groupEntries.map((entry) => entry.entryPath),
			// Externalize every OTHER package's spec (shared via their own
			// vendor files); keep this package's own subpaths internal so
			// splitting can share their common chunks.
			external: [
				...FRAMEWORK_EXTERNALS,
				...specifiers.filter((spec) => !groupSpecs.has(spec))
			],
			format: 'esm',
			minify: false,
			naming: { chunk: '[name]-[hash].[ext]', entry: '[name].[ext]' },
			outdir: vendorDir,
			plugins: [createStripPureAnnotationsPlugin()],
			splitting: true,
			...resolveBrowserBuildMode(true),
			target: 'browser',
			throw: false
		});
	};

	const results = await Promise.all(
		Array.from(groups.values()).map((groupEntries) => {
			const [only] = groupEntries;
			if (groupEntries.length === 1 && only)
				return buildEntryWithCjsRequireResolution(
					only.entryPath,
					only.specifier
				);

			return buildPackageGroup(groupEntries);
		})
	);

	const aggregated: Pick<VendorBuildOutput, 'logs' | 'outputs' | 'success'> =
		{
			logs: results.flatMap((result) => result.logs),
			outputs: results.flatMap((result) => result.outputs),
			success: results.every((result) => result.success)
		};

	return aggregated;

	// Legacy single-call build kept for reference; see comment above for
	// why it can't be used. Original options:
	//
	// bunBuild({
	//   entrypoints,
	//   external: FRAMEWORK_EXTERNALS,
	//   format: 'esm',
	//   minify: false,
	//   naming: '[name].[ext]',
	//   outdir: vendorDir,
	//   plugins: [
	//     createDedupeOtherSpecsPlugin(allSpecs, entryToSpec),
	//     createStripPureAnnotationsPlugin()
	//   ],
	//   splitting: false,
	//   target: 'browser',
	//   throw: false
	// });
	//
	// (createDedupeOtherSpecsPlugin removed because per-Bun-build-call
	//  externals cleanly handle cross-entry dedupe without the plugin.)
};

const MAX_VENDOR_DISCOVERY_PASSES = 5;

export const buildDepVendor = async (
	buildDir: string,
	directories: string[],
	files: string[] = []
) => {
	const { dep: initialSpecs, framework: frameworkRoots } =
		await scanBareImports(directories, files);
	if (initialSpecs.length === 0 && frameworkRoots.length === 0) return {};

	const vendorDir = join(buildDir, 'vendor');
	mkdirSync(vendorDir, { recursive: true });

	const tmpDir = join(buildDir, '_dep_vendor_tmp');
	mkdirSync(tmpDir, { recursive: true });

	const allSpecs = new Set<string>(initialSpecs);
	const alreadyScanned = new Set<string>();

	// Discover transitive subpath imports BEFORE the vendor build, because the
	// page bundle build (in core/build.ts) externalizes any spec that's the
	// prefix of an `external: ["pkg"]` entry — including subpaths like
	// `rxjs/operators` that aren't directly imported in user source.
	//
	// Seed pass 0 with framework roots in addition to dep specs so non-framework
	// transitive deps reachable only through a framework package
	// (e.g. `@angular/fire/compat/auth` → `firebase/compat/auth` →
	// `@firebase/auth-compat` → `@firebase/auth/internal`) are still discovered.
	await discoverTransitiveSpecs(
		[...allSpecs, ...frameworkRoots],
		allSpecs,
		alreadyScanned
	);

	if (allSpecs.size === 0) return {};

	const result = await buildDepVendorPass(
		Array.from(allSpecs),
		vendorDir,
		tmpDir
	);
	const { success } = result;
	if (!success) {
		console.warn('⚠️ Dependency vendor build had errors:', result.logs);
	}

	await rm(tmpDir, { force: true, recursive: true });
	// A dependency that names Node's `Buffer` gets the browser one, as in
	// a production build (bufferGlobal.ts).
	await provideBufferGlobalIn(vendorDir, buildDir, false);

	// Cross-vendor specifier rewriting (e.g. a dep-vendor wrapping `@sentry/angular`
	// externalizes `@angular/core` and leaves it bare in the output) happens in a
	// centralized step after ALL vendor builds finish — see `rewriteVendorDirectories`
	// in rewriteImports.ts, called from devBuild/rebuildTrigger.

	const paths: Record<string, string> = {};
	for (const specifier of allSpecs) {
		paths[specifier] = `/vendor/${toSafeFileName(specifier)}.js`;
	}

	return paths;
};

export const computeDepVendorPaths = async (
	directories: string[],
	files: string[] = []
) => {
	const scanStartedAt = performance.now();
	const { dep: initialSpecs, framework: frameworkRoots } =
		await scanBareImports(directories, files);
	const scanMs = performance.now() - scanStartedAt;
	const transitiveStartedAt = performance.now();
	const allSpecs = new Set<string>(initialSpecs);
	const alreadyScanned = new Set<string>();

	// Mirror buildDepVendor's transitive discovery so the path map handed to
	// the main page build (which uses these as both externals and rewrite
	// targets) already includes subpaths like `rxjs/operators` that transitive
	// deps import — including non-framework subpaths that are only reachable
	// through a framework root. Without this, page bundles end up with
	// un-resolvable bare specifiers after externalization.
	await discoverTransitiveSpecs(
		[...allSpecs, ...frameworkRoots],
		allSpecs,
		alreadyScanned
	);

	const paths: Record<string, string> = {};
	for (const specifier of allSpecs) {
		paths[specifier] = `/vendor/${toSafeFileName(specifier)}.js`;
	}
	if (devProfileEnabled) {
		console.error(
			`[profile] dep vendor scan: sources ${Math.round(scanMs)}ms ` +
				`(${initialSpecs.length} specs), transitive ` +
				`${Math.round(performance.now() - transitiveStartedAt)}ms ` +
				`(${allSpecs.size} total, ${alreadyScanned.size} scanned)`
		);
	}

	return paths;
};
