import type { VueCompileCacheMissReason } from '../../types/vueCompileCache';
/* Restart-surviving cache for `compileVueFile` output.
 *
 * `compileVue` is the dominant cost of a cold dev boot on a large Vue app
 * (tens of seconds of `compileScript` + `compileTemplate` across hundreds
 * of SFCs), and the in-memory `persistentBuildCache` in `compileVue.ts`
 * only helps within one process. This module keeps a self-contained copy
 * of each compiled component under `.absolutejs/compile-cache/vue/` so
 * the next process can re-materialise the intermediates instead of
 * recompiling. It is deliberately independent of
 * `.absolutejs/generated/`, which `cleanup/generated` wipes after every
 * build.
 *
 * Correctness contract — a hit must be byte-identical to a fresh compile:
 *   - the key covers the framework + Vue compiler versions, the style
 *     preprocessor config, the component's own content, its role
 *     (entry/child), its relative path, and the keys of every child
 *     component it imports (so a child edit invalidates all ancestors);
 *   - files `compileScript` reads for cross-file type resolution
 *     (`defineProps<Imported>()`) are recorded with their content hash
 *     and re-verified on every hit;
 *   - components whose `<style>` blocks pull in external files (a
 *     preprocessor `lang`, or `@import`/`@use`/`@forward`) are never
 *     cached, because that CSS depends on content the key cannot see.
 *
 * Opt out with `ABSOLUTE_COMPILE_CACHE=0`. */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { ParsedVueSpaRoute } from './parseVueSpaRoutes';

const CACHE_DIR_NAME = 'compile-cache';
const ABSOLUTE_CACHE_DIR_NAME = '.absolutejs';
const CACHE_FORMAT_VERSION = 5;
const FILE_NAME_HASH_LENGTH = 32;

export type VueCompileCacheResult = {
	clientPath: string;
	serverPath: string;
	cssPaths: string[];
	cssCodes: string[];
	tsHelperPaths: string[];
	hmrId: string;
	spaRoutes?: ParsedVueSpaRoute[];
};

export type VueCompileCacheEntry = {
	key: string;
	clientCode: string;
	serverCode: string;
	result: VueCompileCacheResult;
	/** Absolute path → content hash of every file `compileScript` read
	 *  while resolving imported types. Re-verified on read. */
	typeDeps: Record<string, string>;
};

export const hashContent = (content: string) =>
	createHash('sha256').update(content).digest('hex');
export const hashParts = (parts: readonly string[]) => {
	const hash = createHash('sha256');
	for (const part of parts) {
		hash.update(part);
		hash.update('\0');
	}

	return hash.digest('hex');
};
export const vueCompileCacheEnabled = () =>
	process.env.ABSOLUTE_COMPILE_CACHE !== '0';

/* The version in `candidate`, when that file is this package's own
 * manifest. A missing or unreadable one is not it. */
const ownVersionIn = (candidate: string) => {
	try {
		const pkg: unknown = JSON.parse(readFileSync(candidate, 'utf-8'));
		if (typeof pkg !== 'object' || pkg === null) return undefined;
		const version: unknown = Reflect.get(pkg, 'version');

		return Reflect.get(pkg, 'name') === '@absolutejs/absolute' &&
			typeof version === 'string' &&
			version.length > 0
			? version
			: undefined;
	} catch {
		return undefined;
	}
};

const readOwnPackageVersion = () => {
	const candidates = [
		resolve(import.meta.dir, '..', '..', 'package.json'),
		resolve(import.meta.dir, '..', 'package.json')
	];
	for (const candidate of candidates) {
		const version = ownVersionIn(candidate);
		if (version !== undefined) return version;
	}

	// Read through Reflect so this file needs no ambient global: the Angular
	// typecheck compiles it under the example's config, which does not load
	// the framework's own global declarations.
	const injected: unknown = Reflect.get(globalThis, '__absoluteVersion');

	return typeof injected === 'string' ? injected : null;
};

let cachedFrameworkVersion: string | null | undefined;
export const frameworkVersionForCache = () => {
	cachedFrameworkVersion ??= readOwnPackageVersion();

	return cachedFrameworkVersion;
};

export const vueCompileCacheDir = (projectRoot: string = process.cwd()) =>
	join(projectRoot, ABSOLUTE_CACHE_DIR_NAME, CACHE_DIR_NAME, 'vue');

const entryFileFor = (sourceFilePath: string, projectRoot?: string) =>
	join(
		vueCompileCacheDir(projectRoot),
		`${hashContent(sourceFilePath).slice(0, FILE_NAME_HASH_LENGTH)}.json`
	);

/** Build the environment part of every key: anything that changes the
 *  compiler's output without changing the component's own source. */
export const vueCompileCacheFingerprint = (parts: {
	compilerVersion: string | undefined;
	stylePreprocessors: unknown;
	vueRootDir: string;
	outputDirs: { client: string; server: string; css: string };
}) => {
	const frameworkVersion = frameworkVersionForCache();
	if (!frameworkVersion) return null;

	return hashParts([
		String(CACHE_FORMAT_VERSION),
		frameworkVersion,
		parts.compilerVersion ?? 'unknown-vue-compiler',
		JSON.stringify(parts.stylePreprocessors ?? null),
		parts.vueRootDir,
		parts.outputDirs.client,
		parts.outputDirs.server,
		parts.outputDirs.css
	]);
};

/** Every recorded type dependency whose content no longer hashes to what
 *  the entry was built against. Unreadable counts as changed. */
const isStaleTypeDep = (path: string, hash: string) => {
	try {
		return hashContent(readFileSync(path, 'utf-8')) !== hash;
	} catch {
		return true;
	}
};

const staleTypeDeps = (typeDeps: Record<string, string>) =>
	Object.entries(typeDeps)
		.filter(([path, hash]) => isStaleTypeDep(path, hash))
		.map(([path]) => path);

const isEntryShape = (value: unknown): value is VueCompileCacheEntry => {
	if (!value || typeof value !== 'object') return false;
	const field = (name: keyof VueCompileCacheEntry) => {
		const found: unknown = Reflect.get(value, name);

		return found;
	};
	const result = field('result');
	const typeDeps = field('typeDeps');

	return (
		typeof field('key') === 'string' &&
		typeof field('clientCode') === 'string' &&
		typeof field('serverCode') === 'string' &&
		typeof result === 'object' &&
		result !== null &&
		typeof typeDeps === 'object' &&
		typeDeps !== null
	);
};

const validateCacheEntry = (
	parsed: unknown,
	key: string,
	onStaleTypeDep?: (path: string) => void,
	onMiss?: (reason: VueCompileCacheMissReason) => void
) => {
	if (!isEntryShape(parsed)) {
		onMiss?.('entry-invalid');

		return null;
	}
	// Reported even when the key already missed: the compile that
	// follows reads these files for types, and it must not read them
	// out of a cache that predates the edit.
	const stale = staleTypeDeps(parsed.typeDeps);
	for (const path of stale) onStaleTypeDep?.(path);
	if (stale.length > 0) {
		onMiss?.('type-dependency-changed');

		return null;
	}
	if (parsed.key !== key) {
		onMiss?.('key-changed');

		return null;
	}

	return parsed;
};

/** Read a cached compile for `sourceFilePath` if its key matches and every
 *  recorded type dependency is unchanged. Any I/O or shape problem is a
 *  miss — the cache can only ever make a build faster, never wrong. */
export const readVueCompileCacheEntry = (
	sourceFilePath: string,
	key: string,
	projectRoot?: string,
	onStaleTypeDep?: (path: string) => void,
	onMiss?: (reason: VueCompileCacheMissReason) => void
) => {
	if (!vueCompileCacheEnabled()) {
		onMiss?.('cache-disabled');

		return null;
	}
	const entryFile = entryFileFor(sourceFilePath, projectRoot);
	if (!existsSync(entryFile)) {
		onMiss?.('entry-missing');

		return null;
	}
	try {
		const parsed: unknown = JSON.parse(readFileSync(entryFile, 'utf-8'));

		return validateCacheEntry(parsed, key, onStaleTypeDep, onMiss);
	} catch (error) {
		onMiss?.(
			error instanceof SyntaxError ? 'entry-invalid' : 'read-failed'
		);

		return null;
	}
};

/** Persist a compile. Written via a temp file + rename so a crash mid-write
 *  can never leave a torn entry for the next process to trust. Async so
 *  hundreds of entry writes never stall the main thread while it is
 *  feeding the build worker pool; callers drain the returned promises
 *  before declaring the compile finished. */
export const writeVueCompileCacheEntry = async (
	sourceFilePath: string,
	entry: VueCompileCacheEntry,
	projectRoot?: string,
	onWriteFailure?: (code: string) => void
) => {
	if (!vueCompileCacheEnabled()) return;
	const entryFile = entryFileFor(sourceFilePath, projectRoot);
	try {
		await mkdir(vueCompileCacheDir(projectRoot), { recursive: true });
		const tempFile = `${entryFile}.${process.pid}.tmp`;
		await writeFile(tempFile, JSON.stringify(entry));
		await rename(tempFile, entryFile);
	} catch (error) {
		onWriteFailure?.(
			error instanceof Error &&
				'code' in error &&
				typeof error.code === 'string'
				? error.code
				: 'UNKNOWN'
		);
		/* best-effort: a full disk or a read-only checkout just means no
		 * cache next time */
	}
};
