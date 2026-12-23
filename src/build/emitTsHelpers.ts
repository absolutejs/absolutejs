/* TypeScript helper emission for the Vue pipeline.
 *
 * A Vue page's components pull in plain `.ts` helpers (stores, composables,
 * shared utilities), and every one of them has to land in the generated
 * client and server trees so the relative imports inside the compiled
 * intermediates resolve. `cleanup/generated` wipes that tree after every
 * build, so the emission repeats on every build — on a large app that is
 * several hundred files of TS-stripping plus a line-preserving inline
 * sourcemap each, which measured as the single largest slice of an
 * on-demand page build.
 *
 * Two things make that cheap here:
 *
 *   - the work is pure (source path in, two identical output files out),
 *     so it fans out across the build worker pool. This module is the
 *     shared handler: the worker entry and the pool's inline fallback both
 *     call it, which is what keeps the two modes byte-for-byte equivalent;
 *   - the emitted bytes are a pure function of the source text plus the
 *     framework version, so they are also kept under
 *     `.absolutejs/compile-cache/vue-helpers/`. A file whose content has
 *     not changed is copied back instead of transpiled — the same
 *     restart-surviving contract `vueCompileCache` gives SFCs, and the
 *     same opt-out (`ABSOLUTE_COMPILE_CACHE=0`).
 */

import { preserveVueSymbols } from './vueHmrSymbols';
import { file, Transpiler, write } from 'bun';
import { copyFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import type {
	TsHelperEmitInput,
	TsHelperEmitOutput
} from '../../types/workerPool';
import { inlineLineMapComment } from './chainInlineSourcemaps';
import {
	frameworkVersionForCache,
	hashContent,
	hashParts,
	vueCompileCacheEnabled
} from './vueCompileCache';
import { vueMirrorImport } from './vueModuleOutputPath';

const CACHE_DIR_NAME = 'vue-helpers';
/* 3: Vue imports in helpers point at generated JavaScript. */
const CACHE_FORMAT_VERSION = 3;
const HASH_LENGTH = 24;

/* One transpiler per thread. `loader: 'ts'` + `target: 'browser'` matches
 * what `compileVue` used when this ran inline, so the emitted bytes are
 * unchanged. */
const transpiler = new Transpiler({ loader: 'ts', target: 'browser' });

const cacheDir = () =>
	join(process.cwd(), '.absolutejs', 'compile-cache', CACHE_DIR_NAME);

const cacheKey = (sourcePath: string, sourceCode: string) => {
	const frameworkVersion = frameworkVersionForCache();
	if (!frameworkVersion || !vueCompileCacheEnabled()) return null;

	return {
		content: hashContent(sourceCode).slice(0, HASH_LENGTH),
		path: hashParts([
			String(CACHE_FORMAT_VERSION),
			frameworkVersion,
			sourcePath
		]).slice(0, HASH_LENGTH)
	};
};

/* Cache entries are content addressed, so an edited helper leaves its
 * previous entry behind. The directory listing is read once per thread and
 * used to drop the superseded entries for a path as it is rewritten,
 * which bounds the directory at one file per helper. */
let existingEntries: Map<string, string[]> | undefined;

const listCacheDir = (directory: string) => {
	try {
		return readdirSync(directory);
	} catch {
		/* first run — nothing cached yet */
		return [];
	}
};

const indexCacheDir = (directory: string) => {
	const index = new Map<string, string[]>();
	for (const name of listCacheDir(directory)) {
		const [prefix] = name.split('-');
		if (prefix === undefined) continue;
		index.set(prefix, [...(index.get(prefix) ?? []), name]);
	}

	return index;
};

const entriesForPath = (directory: string, pathHash: string) => {
	existingEntries ??= indexCacheDir(directory);

	return existingEntries.get(pathHash) ?? [];
};

const publishCacheEntry = async (
	directory: string,
	fileName: string,
	pathHash: string,
	content: string
) => {
	try {
		await mkdir(directory, { recursive: true });
		const target = join(directory, fileName);
		const temporary = `${target}.${process.pid}.tmp`;
		await writeFile(temporary, content);
		await rename(temporary, target);
		const superseded = entriesForPath(directory, pathHash).filter(
			(name) => name !== fileName
		);
		existingEntries?.set(pathHash, [fileName]);
		await Promise.all(
			superseded.map((name) =>
				Bun.file(join(directory, name))
					.delete()
					.catch(() => undefined)
			)
		);
	} catch {
		/* best-effort: a read-only checkout just means no cache next time */
	}
};

const writeBoth = async (
	clientOutputPath: string,
	serverOutputPath: string,
	content: string,
	clientContent: string
) => {
	await Promise.all([
		mkdir(dirname(clientOutputPath), { recursive: true }),
		mkdir(dirname(serverOutputPath), { recursive: true })
	]);
	await Promise.all([
		write(clientOutputPath, clientContent),
		write(serverOutputPath, content)
	]);
};

const copyBoth = async (
	clientOutputPath: string,
	serverOutputPath: string,
	cachedPath: string
) => {
	await Promise.all([
		mkdir(dirname(clientOutputPath), { recursive: true }),
		mkdir(dirname(serverOutputPath), { recursive: true })
	]);
	copyFileSync(cachedPath, clientOutputPath);
	copyFileSync(cachedPath, serverOutputPath);
};

/* The generated mirror keeps the source layout only within one region (see
 * vueModuleOutputPath.ts). A relative import that crosses into another
 * region is re-derived from the two generated locations, so it has to name
 * the file it really resolves to; Vue imports always name the compiled file. */
const QUOTES = ['"', "'"];
const MIRRORED_MODULE = /\.(?:[cm]?[jt]s|vue)$/;
const IMPORT_CANDIDATE_SUFFIXES = [
	'',
	'.ts',
	'.js',
	'.mjs',
	`${sep}index.ts`,
	`${sep}index.js`
];

const isFilePath = (path: string) => {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
};

const resolveImportTarget = (sourceDir: string, specifier: string) => {
	const base = resolve(sourceDir, specifier);

	return (
		IMPORT_CANDIDATE_SUFFIXES.map((suffix) => `${base}${suffix}`).find(
			isFilePath
		) ?? base
	);
};

const rewriteMirrorImports = (code: string, sourcePath: string) => {
	const sourceDir = dirname(sourcePath);
	const rewrites = new Map<string, string>();
	for (const { path } of transpiler.scanImports(code)) {
		if (!path.startsWith('./') && !path.startsWith('../')) continue;
		const target = resolveImportTarget(sourceDir, path);
		// Only modules land in the mirror; leave style or asset imports be.
		if (!MIRRORED_MODULE.test(target)) continue;
		const specifier = vueMirrorImport(sourcePath, path, target).replace(
			/\.vue$/,
			'.js'
		);
		if (specifier !== path) rewrites.set(path, specifier);
	}
	const replacements = Array.from(rewrites).flatMap(([written, mirrored]) =>
		QUOTES.map(
			(quote) =>
				[
					`${quote}${written}${quote}`,
					`${quote}${mirrored}${quote}`
				] as const
		)
	);

	return replacements.reduce(
		(rewritten, [written, mirrored]) =>
			rewritten.replaceAll(written, mirrored),
		code
	);
};

const emitOne = async ({
	clientOutputPath,
	devVue,
	serverOutputPath,
	sourcePath
}: TsHelperEmitInput['files'][number]) => {
	const sourceCode = await file(sourcePath).text();
	// Never cache a dev-only transform as the shared server/client output.
	const symbols = devVue && /\bSymbol\s*\(/u.test(sourceCode);
	const key = symbols ? null : cacheKey(sourcePath, sourceCode);
	const directory = cacheDir();
	const fileName = key ? `${key.path}-${key.content}.js` : null;
	const cachedPath = fileName ? join(directory, fileName) : null;
	if (cachedPath && existsSync(cachedPath)) {
		await copyBoth(clientOutputPath, serverOutputPath, cachedPath);

		return;
	}
	const transpiledCode = rewriteMirrorImports(
		transpiler.transformSync(sourceCode),
		sourcePath
	);
	// Append an inline map back to the .ts source (TS-stripping is
	// line-preserving) so the production external-sourcemap chain
	// resolves stacks to the .ts, not this transpiled intermediate.
	const map = inlineLineMapComment(sourcePath, sourceCode, transpiledCode);
	const withMap = transpiledCode + map;
	await writeBoth(
		clientOutputPath,
		serverOutputPath,
		withMap,
		symbols ? preserveVueSymbols(transpiledCode, sourcePath) + map : withMap
	);
	if (key && fileName) {
		await publishCacheEntry(directory, fileName, key.path, withMap);
	}
};

export const emitTsHelpers = async ({
	files
}: TsHelperEmitInput): Promise<TsHelperEmitOutput> => {
	await Promise.all(files.map(emitOne));

	return { emitted: files.length };
};
