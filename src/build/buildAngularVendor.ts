import { resolveBrowserBuildMode } from './resolveBuildMode';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { rm } from 'node:fs/promises';
import { build as bunBuild, Glob } from 'bun';
import { createAngularLinkerPlugin } from './angularLinkerPlugin';
import { resolvePackageImport } from './resolvePackageImport';
import { generateVendorEntrySource } from './vendorEntrySource';
import { angularLocalizeVendorSpecifiers } from '../angular/localize';
import { isAngularZoneMode } from '../angular/zoneRuntime';

/** Always-vendored Angular packages.
 *  Required for any Angular page even if not imported in user code: the runtime
 *  needs them to bootstrap. Server-only packages (@angular/platform-server) are
 *  excluded. Additional @angular/* packages are auto-discovered from source.
 *
 *  `@angular/compiler` is included only when the vendor is built in JIT mode
 *  (dev). In AOT mode (prod) every `ɵɵngDeclare*` has been linked at vendor
 *  build time, so the compiler isn't needed at runtime and is dropped to keep
 *  the prod artifact slim. */
const REQUIRED_ANGULAR_SPECIFIERS_BASE = [
	'@angular/core',
	'@angular/common',
	'@angular/common/http',
	'@angular/platform-browser',
	// `@angular/router` is used by `routerRedirectProviders.ts` in the
	// absolutejs runtime, not directly by user code, so source scanning
	// won't discover it. Force-include it so SSR's runtime resolution
	// finds the linked vendor copy instead of falling back to node_modules.
	'@angular/router'
];
const requiredAngularSpecifiers = (jitMode: boolean) =>
	jitMode
		? [...REQUIRED_ANGULAR_SPECIFIERS_BASE, '@angular/compiler']
		: REQUIRED_ANGULAR_SPECIFIERS_BASE;

/** Server-only Angular packages — needed for SSR runtime, not for the
 *  browser. `@angular/compiler-cli` is intentionally omitted: it's a
 *  build-time package (it ships the linker and the AOT compiler) and has
 *  no runtime role, so vendoring it would just bloat the artifact. */
const SERVER_ONLY_ANGULAR_SPECIFIERS = new Set([
	'@angular/platform-server',
	'@angular/ssr'
]);

const BUILD_ONLY_ANGULAR_SPECIFIER_PREFIXES = [
	'@angular/compiler-cli',
	'@angular/localize/tools'
];

const isBuildOnlyAngularSpecifier = (spec: string) =>
	BUILD_ONLY_ANGULAR_SPECIFIER_PREFIXES.some(
		(prefix) => spec === prefix || spec.startsWith(`${prefix}/`)
	);

const ZONE_SPECIFIER = 'zone.js';

const SCAN_SKIP_DIRS = new Set([
	'node_modules',
	'build',
	'dist',
	'.absolutejs',
	'generated'
]);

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

const isAngularBrowserSpecifier = (spec: string) =>
	spec.startsWith('@angular/') &&
	!SERVER_ONLY_ANGULAR_SPECIFIERS.has(spec) &&
	!isBuildOnlyAngularSpecifier(spec);

/** Scan user source for any imports — both @angular/* (kept) and other bare
 *  specs (returned as transitive scan seeds). Finding angular subpaths only
 *  reachable through deps (e.g. `@angular/core/rxjs-interop` from
 *  `@angular/fire/compat/auth`) requires walking through non-angular roots. */
const scanSourceImports = async (directories: string[]) => {
	const angular = new Set<string>();
	const transitiveRoots = new Set<string>();
	const transpiler = new Bun.Transpiler({ loader: 'tsx' });
	const glob = new Glob('**/*.{ts,tsx,js,jsx}');

	/* The specifiers one file imports; none when it cannot be read or
	 * parsed. */
	const importsOf = async (file: string) => {
		try {
			const content = await Bun.file(file).text();

			return transpiler.scanImports(content).map((imp) => imp.path);
		} catch {
			return [];
		}
	};
	/* Every scannable file under `dir`, in the order the glob yields
	 * them; none when the directory is missing. */
	const filesIn = async (dir: string) => {
		try {
			const files = await Array.fromAsync(
				glob.scan({ absolute: true, cwd: dir })
			);

			return files.filter((file) => {
				const [first] = file.slice(dir.length + 1).split(/[\\/]/);

				return !(first && SCAN_SKIP_DIRS.has(first));
			});
		} catch {
			return [];
		}
	};
	const record = (specifier: string) => {
		if (isAngularBrowserSpecifier(specifier)) angular.add(specifier);
		else if (isBareSpecifier(specifier)) transitiveRoots.add(specifier);
	};

	// One directory, then one file, at a time: the order specifiers are
	// found in is the order their vendor bundles are built in.
	const files = await directories.reduce(
		async (previous, dir) => [...(await previous), ...(await filesIn(dir))],
		Promise.resolve<string[]>([])
	);
	const imports = await files.reduce(
		async (previous, file) => [
			...(await previous),
			...(await importsOf(file))
		],
		Promise.resolve<string[]>([])
	);
	imports.forEach(record);

	return { angular, transitiveRoots };
};

/** Marker substrings emitted by Angular's partial-AOT compiler into any
 *  package that ships `ɵɵngDeclare*` declarations. The presence of any
 *  one of these means the file needs the linker before it can run, which
 *  in turn means the package belongs in the Angular vendor — even if it's
 *  not under `@angular/*` (e.g. `@ngx-translate/core`, `@ng-bootstrap`,
 *  community Material extensions, etc.). Mirrors `declarationFunctions`
 *  in `@angular/compiler-cli/linker`. */
const PARTIAL_DECL_MARKERS = [
	'ɵɵngDeclareDirective',
	'ɵɵngDeclareComponent',
	'ɵɵngDeclareFactory',
	'ɵɵngDeclareInjectable',
	'ɵɵngDeclareInjector',
	'ɵɵngDeclareNgModule',
	'ɵɵngDeclarePipe',
	'ɵɵngDeclareClassMetadata'
];

const containsPartialDeclarations = (source: string) =>
	PARTIAL_DECL_MARKERS.some((marker) => source.includes(marker));

/** Walk through transitive deps and harvest any @angular/* subpaths reachable
 *  via non-angular packages (e.g. firebase imports `@angular/core/rxjs-interop`
 *  through @angular/fire). Also harvests any non-@angular package whose
 *  shipped code contains partial AOT declarations — those need the linker
 *  too, so they belong in the Angular vendor pipeline. */
const collectTransitiveAngularSpecs = async (
	roots: Iterable<string>,
	angularFound: Set<string>
) => {
	const { readFileSync } = await import('node:fs');
	const transpiler = new Bun.Transpiler({ loader: 'js' });
	const visited = new Set<string>();

	const readSource = (path: string) => {
		try {
			return readFileSync(path, 'utf-8');
		} catch {
			return null;
		}
	};
	/* The source of the module `spec` resolves to, or null when it does
	 * not resolve or cannot be read. */
	const sourceOf = (spec: string) => {
		try {
			return readSource(Bun.resolveSync(spec, process.cwd()));
		} catch {
			return null;
		}
	};
	const relativeImportsOf = (content: string, fromFile: string) => {
		try {
			return transpiler
				.scanImports(content)
				.map((imp) => imp.path)
				.filter(
					(path) => path.startsWith('./') || path.startsWith('../')
				)
				.flatMap((path) => {
					try {
						return [Bun.resolveSync(path, dirname(fromFile))];
					} catch {
						return [];
					}
				});
		} catch {
			return [];
		}
	};
	/* Whether the module `spec` resolves to, or a file it reaches through
	 * relative imports, ships partial declarations: an entry that only
	 * re-exports its components (`@absolutejs/absolute/angular/components`,
	 * a library's secondary entry point) has none of its own. Bounded, so
	 * a large package that has none costs a few reads. */
	const PARTIAL_DECL_SCAN_LIMIT = 64;
	const reachesPartialDeclarations = (
		entry: string,
		entryContent: string
	) => {
		const seen = new Set([entry]);
		const queue = relativeImportsOf(entryContent, entry);
		while (queue.length > 0 && seen.size < PARTIAL_DECL_SCAN_LIMIT) {
			const file = queue.shift();
			if (file === undefined || seen.has(file)) continue;
			seen.add(file);
			const content = readSource(file);
			if (content === null) continue;
			if (containsPartialDeclarations(content)) return true;
			queue.push(...relativeImportsOf(content, file));
		}

		return false;
	};
	const shipsPartialDeclarations = (spec: string, content: string) => {
		if (containsPartialDeclarations(content)) return true;
		// Angular's own packages are vendored by their own rules: a
		// server-only one (`@angular/platform-server`) reaches declarations
		// through its chunks and must still stay out.
		if (spec.startsWith('@angular/')) return false;
		try {
			return reachesPartialDeclarations(
				Bun.resolveSync(spec, process.cwd()),
				content
			);
		} catch {
			return false;
		}
	};
	const bareImportsOf = (content: string) => {
		try {
			return transpiler
				.scanImports(content)
				.map((imp) => imp.path)
				.filter(isBareSpecifier);
		} catch {
			return [];
		}
	};
	/* Visit one specifier and return the unvisited bare specifiers its
	 * module imports — the next pass's work. */
	const visit = (spec: string) => {
		if (visited.has(spec)) return [];
		visited.add(spec);
		const content = sourceOf(spec);
		if (content === null) return [];
		// If this file ships partial AOT declarations, the *package* it
		// belongs to needs the linker — add the spec used to import it.
		// Skip if it's already an @angular/* spec (covered separately).
		if (
			!isAngularBrowserSpecifier(spec) &&
			shipsPartialDeclarations(spec, content)
		)
			angularFound.add(spec);
		// The vendor serves the browser, so follow the module a `browser`
		// condition picks as well: the main `@absolutejs/absolute/angular`
		// entry resolves to its server build by default, and only its
		// browser build imports the precompiled components subpath.
		const browserPath = resolvePackageImport(spec, ['browser']);
		const browserContent =
			browserPath === null ? null : readSource(browserPath);
		const children = [
			...new Set([
				...bareImportsOf(content),
				...(browserContent === null || browserContent === content
					? []
					: bareImportsOf(browserContent))
			])
		].filter((child) => !visited.has(child));
		children.filter(isAngularBrowserSpecifier).forEach((child) => {
			angularFound.add(child);
		});

		return children;
	};

	const MAX_PASSES = 5;
	let frontier = [...roots];
	for (let pass = 0; pass < MAX_PASSES; pass++) {
		frontier = frontier.flatMap(visit);
		if (frontier.length === 0) break;
	}
};

/** Convert a bare specifier to a safe filename:
 *  @angular/common/http → angular_common_http */
const toSafeFileName = (specifier: string) =>
	specifier.replace(/^@/, '').replace(/\//g, '_');

const resolveAngularSpecifiers = async (
	directories: string[],
	linkerJitMode: boolean
) => {
	const { angular, transitiveRoots } = await scanSourceImports(directories);
	for (const spec of requiredAngularSpecifiers(linkerJitMode)) {
		angular.add(spec);
	}
	// `angular.localize`: the generated indexes import its browser half,
	// which imports these; they are in no user file to be found.
	for (const spec of angularLocalizeVendorSpecifiers()) angular.add(spec);
	/* Zone mode in production: zone.js gets a vendor module of its own.
	 * Inlined into a page's index, it evaluated after the Angular vendor
	 * modules the index imports, since imported modules run first; as an
	 * import of its own, listed first in the index, it patches the browser
	 * before `@angular/core` evaluates, the order the Angular CLI's
	 * polyfills give. Dev serves it unbundled as the first module already. */
	if (!linkerJitMode && isAngularZoneMode()) angular.add(ZONE_SPECIFIER);
	await collectTransitiveAngularSpecs(
		[...angular, ...transitiveRoots],
		angular
	);

	return Array.from(angular).filter(isResolvable);
};

/** Build vendor bundles for every @angular/* package the project imports.
 *  `linkerJitMode` controls whether NgModule definitions retain their
 *  declarations/exports — required when consumer (user) components are
 *  runtime-compiled by `@angular/compiler` (dev/HMR via compileAngularFileJIT).
 *  Production AOT builds set this to false to match AOT'd user components.
 *
 *  `depVendorSpecifiers` are non-framework packages that are also vendored
 *  separately (by `buildDepVendor`). They MUST be externalized here too —
 *  otherwise transitive imports like `@angular/fire/compat/auth` →
 *  `firebase/compat/auth` get bundled twice, creating duplicate
 *  @firebase/app-compat instances. The angular-vendor copy registers
 *  `firebase.auth.*` on its own firebase singleton, leaving the user's
 *  `import firebase from 'firebase/compat/app'` with `firebase.auth` undefined.
 *  Externalizing forces both pipelines to share the same /vendor chunks. */
export const buildAngularServerVendor = async (
	buildDir: string,
	directories: string[] = [],
	linkerJitMode = false
) => {
	const vendorDir = join(buildDir, 'angular', 'vendor', 'server');
	mkdirSync(vendorDir, { recursive: true });

	const tmpDir = join(buildDir, '_angular_server_vendor_tmp');
	mkdirSync(tmpDir, { recursive: true });

	const browserSpecs = await resolveAngularSpecifiers(
		directories,
		linkerJitMode
	);
	// The server loads `zone.js/node` itself (angular/zoneRuntime.ts).
	const allSpecs = new Set(
		browserSpecs.filter((spec) => spec !== ZONE_SPECIFIER)
	);
	for (const spec of SERVER_ONLY_ANGULAR_SPECIFIERS) {
		if (isResolvable(spec)) allSpecs.add(spec);
	}
	const specifiers = Array.from(allSpecs);

	const entrypoints = await Promise.all(
		specifiers.map(async (specifier) => {
			const safeName = toSafeFileName(specifier);
			const entryPath = join(tmpDir, `${safeName}.ts`);
			await Bun.write(
				entryPath,
				await generateVendorEntrySource(specifier)
			);

			return entryPath;
		})
	);

	const result = await bunBuild({
		entrypoints,
		format: 'esm',
		minify: false,
		naming: '[name].[ext]',
		outdir: vendorDir,
		plugins: [createAngularLinkerPlugin(linkerJitMode)],
		splitting: true,
		target: 'bun',
		throw: false
	});

	await rm(tmpDir, { force: true, recursive: true });

	if (!result.success) {
		console.warn('⚠️ Angular server vendor build had errors:', result.logs);
	}

	return specifiers;
};
export const buildAngularVendor = async (
	buildDir: string,
	directories: string[] = [],
	linkerJitMode = false,
	depVendorSpecifiers: string[] = [],
	development = false
) => {
	const vendorDir = join(buildDir, 'angular', 'vendor');
	mkdirSync(vendorDir, { recursive: true });

	const tmpDir = join(buildDir, '_angular_vendor_tmp');
	mkdirSync(tmpDir, { recursive: true });

	const specifiers = await resolveAngularSpecifiers(
		directories,
		linkerJitMode
	);

	// Angular packages are proper ESM. `export *` re-exports only NAMED exports
	// per ECMA spec, so we use the namespace-default-fallback pattern that's
	// safe regardless of whether the package has a default export.
	const entrypoints = await Promise.all(
		specifiers.map(async (specifier) => {
			const safeName = toSafeFileName(specifier);
			const entryPath = join(tmpDir, `${safeName}.ts`);
			await Bun.write(
				entryPath,
				await generateVendorEntrySource(specifier)
			);

			return entryPath;
		})
	);

	const result = await bunBuild({
		entrypoints,
		external: depVendorSpecifiers,
		format: 'esm',
		minify: false,
		naming: '[name].[ext]',
		outdir: vendorDir,
		plugins: [createAngularLinkerPlugin(linkerJitMode)],
		splitting: true,
		...resolveBrowserBuildMode(development),
		target: 'browser',
		throw: false
	});

	await rm(tmpDir, { force: true, recursive: true });

	if (!result.success) {
		console.warn('⚠️ Angular vendor build had errors:', result.logs);
	}

	return specifiers;
};
export const computeAngularServerVendorPaths = (
	buildDir: string,
	specifiers: string[]
) => {
	const paths: Record<string, string> = {};
	const vendorDir = join(buildDir, 'angular', 'vendor', 'server');
	for (const specifier of specifiers) {
		paths[specifier] = join(vendorDir, `${toSafeFileName(specifier)}.js`);
	}

	return paths;
};
export const computeAngularServerVendorPathsAsync = async (
	buildDir: string,
	directories: string[] = [],
	linkerJitMode = true
) => {
	const browserSpecs = await resolveAngularSpecifiers(
		directories,
		linkerJitMode
	);
	// The server loads `zone.js/node` itself (angular/zoneRuntime.ts).
	const allSpecs = new Set(
		browserSpecs.filter((spec) => spec !== ZONE_SPECIFIER)
	);
	for (const spec of SERVER_ONLY_ANGULAR_SPECIFIERS) {
		if (isResolvable(spec)) allSpecs.add(spec);
	}

	return computeAngularServerVendorPaths(buildDir, Array.from(allSpecs));
};
export const computeAngularVendorPaths = (
	specifiers: string[] = requiredAngularSpecifiers(true)
) => {
	const paths: Record<string, string> = {};
	for (const specifier of specifiers) {
		paths[specifier] = `/angular/vendor/${toSafeFileName(specifier)}.js`;
	}

	return paths;
};
export const computeAngularVendorPathsAsync = async (
	directories: string[] = [],
	linkerJitMode = true
) => {
	const specifiers = await resolveAngularSpecifiers(
		directories,
		linkerJitMode
	);

	return computeAngularVendorPaths(specifiers);
};
