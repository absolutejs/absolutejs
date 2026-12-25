import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { normalizePath } from '../utils/normalizePath';

/* What each page costs a browser in JavaScript, measured on a production
 * build.
 *
 * `absolute ls --sizes` added up a page's own files by name, which says
 * nothing about the framework runtime, the shared chunks and the vendor
 * modules it imports — usually most of what the browser downloads. This
 * follows the imports instead: from the page's client entry, every file
 * it imports statically is downloaded before the page is interactive
 * ("up front"); every file reached only through a dynamic `import()` is
 * downloaded when that code runs ("later"). Sizes are raw and gzipped,
 * gzip being what a visitor's connection actually carries.
 *
 * Read from the built files, after the build: what is measured is what
 * is served. */

export type PageCost = {
	/** The page's client entry, as served. */
	entry: string;
	/** Files downloaded up front, the entry included. */
	files: number;
	laterGzip: number;
	laterRaw: number;
	/** The page's name: its manifest key without `Index`. */
	page: string;
	upFrontGzip: number;
	upFrontRaw: number;
};

export type PageCostReport = {
	/** When the build was measured (ms since the epoch). */
	measuredAt: number;
	pages: PageCost[];
};

const INDEX_SUFFIX = 'Index';
const SCRIPT_SRC = /<script\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/giu;
const transpiler = new Bun.Transpiler({ loader: 'js' });

type FileSize = {
	gzip: number;
	imports: string[];
	lazy: string[];
	raw: number;
};

/* A built file's size and imports, each resolved to a path on disk. A
 * served path (`/react/vendor/react.js`) is under the build directory; a
 * relative one is beside the importer. Anything else (a full URL, a bare
 * specifier left for an import map) is not part of this build. */
export const localModulePath = (
	buildDir: string,
	file: string,
	path: string
) => {
	const clean = path.split(/[?#]/)[0] ?? path;
	if (clean.startsWith('//')) return undefined;
	if (clean.startsWith('/')) return join(buildDir, clean);
	if (clean.startsWith('.')) return resolve(dirname(file), clean);

	return undefined;
};

const readFile = (buildDir: string, file: string) => {
	const code = readFileSync(file, 'utf-8');
	const scanned = transpiler.scanImports(code);
	const onDisk = (kind: string) =>
		scanned
			.filter((entry) => entry.kind === kind)
			.map((entry) => localModulePath(buildDir, file, entry.path))
			.filter(
				(path): path is string =>
					path !== undefined &&
					existsSync(path) &&
					statSync(path).isFile()
			);
	const size: FileSize = {
		gzip: Bun.gzipSync(code).byteLength,
		imports: onDisk('import-statement'),
		lazy: onDisk('dynamic-import'),
		raw: Buffer.byteLength(code)
	};

	return size;
};

const closure = (
	starts: string[],
	read: (file: string) => FileSize,
	exclude: ReadonlySet<string>
) => {
	const seen = new Set<string>();
	const pending = starts.filter((file) => !exclude.has(file));
	for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
		if (seen.has(file) || exclude.has(file)) continue;
		seen.add(file);
		pending.push(...read(file).imports);
	}

	return seen;
};

const sum = (files: Iterable<string>, read: (file: string) => FileSize) => {
	let raw = 0;
	let gzip = 0;
	for (const file of files) {
		raw += read(file).raw;
		gzip += read(file).gzip;
	}

	return { gzip, raw };
};

/** Every page's JavaScript cost in the build at `buildDir`, largest up
 *  front first. A page is a client entry in the manifest (`…Index`), or
 *  a built HTML or HTMX page and the scripts it links. */
export const measurePageCosts = (buildDir: string) => {
	const manifestPath = join(buildDir, 'manifest.json');
	if (!existsSync(manifestPath)) return undefined;
	const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf-8'));
	if (typeof manifest !== 'object' || manifest === null) return undefined;
	const sizes = new Map<string, FileSize>();
	const read = (file: string) => {
		const known = sizes.get(file);
		if (known) return known;
		const measured = readFile(buildDir, file);
		sizes.set(file, measured);

		return measured;
	};
	const costOf = (page: string, entry: string, starts: string[]) => {
		const upFront = closure(starts, read, new Set());
		const later = closure(
			[...upFront].flatMap((one) => read(one).lazy),
			read,
			upFront
		);
		const front = sum(upFront, read);
		const lazy = sum(later, read);
		const cost: PageCost = {
			entry,
			files: upFront.size,
			laterGzip: lazy.gzip,
			laterRaw: lazy.raw,
			page,
			upFrontGzip: front.gzip,
			upFrontRaw: front.raw
		};

		return cost;
	};
	const entries = Object.entries(manifest).filter(
		(entry): entry is [string, string] => typeof entry[1] === 'string'
	);
	/* React, Svelte, Vue and Angular pages: the client entry is in the
	 * manifest as `…Index`. */
	const frameworkPages = entries
		.filter(
			([key, served]) =>
				key.endsWith(INDEX_SUFFIX) && served.endsWith('.js')
		)
		.filter(([, served]) => existsSync(join(buildDir, served)))
		.map(([key, served]) =>
			costOf(key.slice(0, -INDEX_SUFFIX.length), served, [
				join(buildDir, served)
			])
		);
	/* HTML and HTMX pages: the manifest names the built page, and its
	 * scripts are the `<script src>` tags in it. */
	const htmlPages = entries
		.filter(([, built]) => built.endsWith('.html') && existsSync(built))
		.map(([key, built]) => {
			const scripts = [
				...readFileSync(built, 'utf-8').matchAll(SCRIPT_SRC)
			]
				.map((match) => match[1] ?? '')
				.filter((src) => src.startsWith('/'))
				.map((src) => join(buildDir, src.split(/[?#]/)[0] ?? src))
				.filter((file) => existsSync(file) && statSync(file).isFile());

			return costOf(
				key,
				normalizePath(relative(buildDir, built)),
				scripts
			);
		});
	const pages = [...frameworkPages, ...htmlPages].sort(
		(left, right) => right.upFrontGzip - left.upFrontGzip
	);
	const report: PageCostReport = { measuredAt: Date.now(), pages };

	return report;
};

/** Where `absolute build` leaves the report, for the dev toolbar. */
export const pageCostReportPath = (projectRoot: string) =>
	join(projectRoot, '.absolutejs', 'page-costs.json');
