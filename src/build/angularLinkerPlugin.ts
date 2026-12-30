import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import type { BunPlugin } from 'bun';

const CACHE_ROOT = resolve('.absolutejs', 'cache', 'angular-linker');

/* Files worth offering to the linker. `node_modules` covers an ordinary
 * install; `dist/angular/` covers this framework's own output when the
 * package is reached through a SYMLINK — a `bun link`, a workspace
 * dependency, a `file:` install or the integration fixtures. Bun hands
 * `onLoad` the real path, not the symlinked one, so such a package never
 * matches the `node_modules` branch; its components then stay partially
 * compiled, Angular falls back to its JIT compiler in the browser, and a
 * nonce CSP (what `secureHeaders()` sends) blocks that outright with
 * "'unsafe-eval' is not an allowed source of script" and the page never
 * hydrates.
 *
 * The generated island modules also need linking when an app inherits
 * compilationMode "partial". They execute before the island mount code
 * could load a JIT compiler.
 *
 * Widening this costs one file read per candidate: the handler below asks
 * Angular's own `needsLinking` before transforming anything. A symlinked
 * THIRD-PARTY Angular library is still missed, since nothing in its path
 * says Angular. */
export const ANGULAR_LINKER_CANDIDATE_RE =
	/(?:[\\/]node_modules[\\/]|[\\/]\.absolutejs[\\/]generated[\\/]angular-islands[\\/]|[\\/]dist[\\/]angular[\\/]).*\.m?js$/;

type LinkerState = {
	babelTransform?: (
		source: string,
		options: Record<string, unknown>
	) => { code?: string } | null;
	linkerPlugin?: unknown;
	needsLinking?: (path: string, source: string) => boolean;
};

const linkerStates = new Map<boolean, LinkerState>();

const linkerState = (linkerJitMode: boolean) => {
	const existing = linkerStates.get(linkerJitMode);
	if (existing) return existing;
	const state: LinkerState = {};
	linkerStates.set(linkerJitMode, state);

	return state;
};

const loadLinker = async (state: LinkerState, linkerJitMode: boolean) => {
	if (!state.babelTransform) {
		const babelSpecifier = '@babel/core';
		const babel = await import(babelSpecifier);
		state.babelTransform = babel.transformSync;
	}
	if (state.linkerPlugin) return;
	const linkerSpecifier = '@angular/compiler-cli/linker/babel';
	const mod = await import(linkerSpecifier);
	state.linkerPlugin = mod.createEs2015LinkerPlugin({
		fileSystem: {
			dirname,
			exists: existsSync,
			readFile: readFileSync,
			relative,
			resolve
		},
		linkerJitMode,
		logger: {
			error: console.error,
			level: 1,
			warn: console.warn,
			debug: () => {
				/* noop */
			},
			info: () => {
				/* noop */
			}
		}
	});
};

/**
 * Bun bundler plugin that runs the Angular Linker on partially compiled
 * Angular libraries at build time. Converts ɵɵngDeclare* declarations
 * into fully linked code.
 *
 * The `linkerJitMode` flag controls whether NgModule definitions retain
 * `declarations`/`exports` (JIT-mode, required when consumer code is
 * runtime-compiled) or strip them (AOT-mode, smaller output but only
 * correct when consumer components have ɵcmp.dependencies baked in by
 * the Angular compiler-cli).
 *
 * In AbsoluteJS dev/HMR, user components are TypeScript-transpiled via
 * `compileAngularFileJIT` and rely on @angular/compiler at runtime —
 * that runtime JIT path reads `NgModule.ɵmod.declarations` to find
 * directives like FormGroupDirective. Linking vendor code in AOT mode
 * (the default) silently breaks dev because declarations get stripped
 * and runtime JIT then can't resolve `[formGroup]`, `[ngIf]`, etc. So
 * dev/HMR builds must use `linkerJitMode: true`. Production AOT builds
 * use `linkerJitMode: false` (matches AOT'd user components).
 *
 * Cache key includes mode so dev and prod artifacts don't collide.
 */
export const createAngularLinkerPlugin = (
	linkerJitMode: boolean
): BunPlugin => ({
	name: 'angular-linker',
	setup(bld) {
		bld.onLoad({ filter: ANGULAR_LINKER_CANDIDATE_RE }, async (args) => {
			const source = await Bun.file(args.path).text();
			const linked = await linkAngular(args.path, source, linkerJitMode);

			return linked === undefined
				? undefined
				: { contents: linked, loader: 'js' };
		});
	}
});
/** `source` with its partial Angular declarations (`ɵɵngDeclare*`) linked,
 *  or undefined when it has none. Cached by content and mode. */
export const linkAngular = async (
	path: string,
	source: string,
	linkerJitMode: boolean
) => {
	const state = linkerState(linkerJitMode);
	if (!state.needsLinking) {
		const specifier = '@angular/compiler-cli/linker';
		const mod = await import(specifier);
		state.needsLinking = mod.needsLinking;
	}
	if (!state.needsLinking?.(path, source)) return undefined;

	const cacheDir = join(CACHE_ROOT, linkerJitMode ? 'jit' : 'aot');
	const hash = createHash('md5').update(source).digest('hex');
	const cachePath = join(cacheDir, `${hash}.js`);
	if (existsSync(cachePath)) return readFileSync(cachePath, 'utf-8');

	await loadLinker(state, linkerJitMode);
	const transform = state.babelTransform;
	if (!transform) return source;
	const result = transform(source, {
		compact: false,
		filename: path,
		filenameRelative: path,
		plugins: [state.linkerPlugin],
		sourceMaps: false
	});
	const linked = result?.code ?? source;
	mkdirSync(cacheDir, { recursive: true });
	writeFileSync(cachePath, linked, 'utf-8');

	return linked;
};
