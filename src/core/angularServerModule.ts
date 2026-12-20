import { mkdir } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { createAssetUrlPlugin } from '../build/assetUrlPlugin';
import {
	resolveAngularRuntimePath,
	resolveAngularServerVendorFile
} from '../angular/resolveAngularPackage';
import { rewriteImportsInContent } from '../build/rewriteImportsPlugin';
import { createAngularJitTranspiler } from '../build/angularJitSourcemap';
import { addAngularSignalMetadata } from '../build/angularSignalJit';
import { isProductionRuntime } from '../utils/runtimeMode';

// On-the-fly server-module compiler for cross-framework Angular islands —
// the Angular analogue of `compileSvelteServerModule`/`compileVueServerModule`.
//
// At SSR the island registry's build reference for an Angular island points at
// the raw component `.ts`. Importing it directly resolves its bare `@angular/*`
// to node_modules — a DIFFERENT Angular instance than the pre-linked server
// vendor that the render pipeline (`getAngularDeps`) and every bundled server
// page use — so the JIT-compiled component injects across instances and every
// DI lookup fails with NG0201. (Dev shares one node_modules Angular, so it only
// bites production.)
//
// Fix: bundle the component with its relative deps (sibling components, the
// shared store) but leave every npm package external, then rewrite the bare
// `@angular/*` specifiers to the same vendor files `getAngularDeps` resolves.
// The component then JIT-compiles against the vendor Angular, so its factory and
// the render pipeline's injector share one instance. Package deps stay external:
// `@angular/*` is redirected to the vendor, and so is any package the build
// linked a server copy of (`@absolutejs/absolute/angular/components`, an
// `ngx-*` library; the build scans the islands registry's folder for them,
// core/build.ts); `IslandStore`
// (`@absolutejs/absolute/angular`, `providedIn: 'root'`, no constructor deps)
// resolves cross-instance via its plain `ɵprov`; and the vendor
// `@angular/compiler` JIT facade is already loaded by the bundled server entry.
// (Bundling the package graph instead drags in Angular's SSR view-engine
// optional deps — `consolidate` → ejs/handlebars/… — which fail to resolve.)

const serverCacheRoot = join(
	process.cwd(),
	'.absolutejs',
	'islands',
	'angular'
);
const compiledModuleCache = new Map<string, Promise<string>>();

const getCachedModulePath = (sourcePath: string) => {
	const relativeSourcePath = relative(process.cwd(), sourcePath).replace(
		/\\/g,
		'/'
	);
	const normalizedSourcePath = relativeSourcePath.startsWith('..')
		? sourcePath.replace(/[:\\/]/g, '_')
		: relativeSourcePath;

	return join(serverCacheRoot, `${normalizedSourcePath}.server.js`);
};

// Map every `@angular/*` specifier the bundle still imports to its vendor
// file, and every other package the build linked a server copy of (one that
// ships partial declarations: `@absolutejs/absolute/angular/components`, an
// `ngx-*` library) to that copy. Left bare, such a package loads from
// node_modules and imports node_modules' `@angular/core`: a second Angular,
// in which its `inject()` fails with NG0203 and its host bindings find no
// view. Gated on `isProductionRuntime()` to stay in lockstep with
// `getAngularDeps`, which only resolves to the vendor in production
// (`useBareSpecifiers = !isProductionRuntime()`) and uses bare node_modules
// specifiers otherwise — in dev and during the build-time static prerender.
// Rewriting unconditionally would pin the component to the vendor while the
// render pipeline used node_modules, re-creating the NG0201 dual-instance
// split in reverse.
const importScanner = new Bun.Transpiler({ loader: 'js' });

const vendorPathFor = (specifier: string) => {
	if (specifier.startsWith('@angular/')) {
		const resolved = resolveAngularRuntimePath(specifier);

		return resolved === specifier ? null : resolved;
	}

	return resolveAngularServerVendorFile(specifier);
};

const collectVendorPaths = (code: string) => {
	const vendorPaths: Record<string, string> = {};
	if (!isProductionRuntime()) {
		return vendorPaths;
	}
	const specifiers = new Set(
		importScanner
			.scanImports(code)
			.map(({ path }) => path)
			.filter(
				(path) =>
					!path.startsWith('.') &&
					!path.startsWith('/') &&
					!path.includes(':')
			)
	);
	specifiers.forEach((specifier) => {
		const resolved = vendorPathFor(specifier);
		if (resolved) vendorPaths[specifier] = resolved;
	});

	return vendorPaths;
};

/* The island's own files compile the way an Angular page's do under JIT
 * (build/compileAngular.ts): TypeScript decorators whatever the project's
 * tsconfig says — Angular's JIT does not support the standard ones, so an
 * `@Input()` crashed the render — and the signal APIs (`input()`,
 * `model()`, …) made visible to it, without which a signal input was
 * silently not an input. Packages stay external, as below. */
const angularJitSourcePlugin = (): import('bun').BunPlugin => {
	const transpile = createAngularJitTranspiler(
		JSON.stringify({
			compilerOptions: {
				emitDecoratorMetadata: true,
				experimentalDecorators: true
			}
		})
	);

	return {
		name: 'absolute-angular-island-jit',
		setup(build) {
			build.onLoad({ filter: /\.[cm]?tsx?$/ }, async ({ path }) => {
				if (path.includes('/node_modules/')) return undefined;
				const source = await Bun.file(path).text();

				return {
					contents: transpile(
						await addAngularSignalMetadata(path, source)
					).code,
					loader: 'js'
				};
			});
		}
	};
};

const buildAngularServerModule = async (sourcePath: string) => {
	const result = await Bun.build({
		entrypoints: [sourcePath],
		format: 'esm',
		packages: 'external',
		// An image the island imports is its URL, as everywhere else, and an
		// SVG imported `?component` is an Angular component.
		plugins: [
			createAssetUrlPlugin(
				resolve(process.env.ABSOLUTE_BUILD_DIR ?? 'build'),
				undefined,
				'angular'
			),
			angularJitSourcePlugin()
		],
		target: 'bun',
		throw: false
	});
	const entry = result.outputs.find(
		(output) => output.kind === 'entry-point'
	);
	if (!result.success || !entry) {
		const message = result.logs.map((log) => String(log)).join('\n');
		throw new Error(
			`Failed to compile Angular island server module for "${sourcePath}":\n${message}`
		);
	}

	const code = await entry.text();
	const rewritten = rewriteImportsInContent(code, collectVendorPaths(code));
	const modulePath = getCachedModulePath(sourcePath);
	await mkdir(dirname(modulePath), { recursive: true });
	await Bun.write(modulePath, rewritten);

	return modulePath;
};

export const compileAngularServerModule = (sourcePath: string) => {
	const cached = compiledModuleCache.get(sourcePath);
	if (cached) {
		return cached;
	}

	const compiledModulePromise = buildAngularServerModule(sourcePath);
	compiledModuleCache.set(sourcePath, compiledModulePromise);

	return compiledModulePromise;
};
