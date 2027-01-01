import { createHash } from 'node:crypto';
import type TS from 'typescript';
import { ts } from '../utils/lazyTypescript';
import {
	existsSync,
	readdirSync,
	readFileSync,
	mkdirSync,
	writeFileSync
} from 'node:fs';
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve
} from 'node:path';
import { remapGeneratedEdits } from './chainInlineSourcemaps';

type AssetUrlEdit = { end: number; start: number; value: string };
const assetUrlEdit = (
	node: TS.Node,
	tree: TS.SourceFile,
	urls: Record<string, string>
) => {
	let path: TS.Expression | undefined;
	if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
		path = node.moduleSpecifier;
	else if (
		ts.isCallExpression(node) &&
		(node.expression.kind === ts.SyntaxKind.ImportKeyword ||
			(ts.isIdentifier(node.expression) &&
				node.expression.text === 'require'))
	)
		[path] = node.arguments;
	else if (
		ts.isNewExpression(node) &&
		ts.isIdentifier(node.expression) &&
		node.expression.text === 'URL'
	) {
		const [candidate, base] = node.arguments ?? [];
		if (base?.getText(tree) === 'import.meta.url') path = candidate;
	}
	if (!path || !ts.isStringLiteral(path) || !urls[path.text])
		return undefined;
	const edit: AssetUrlEdit = {
		end: path.end,
		start: path.getStart(tree),
		value: JSON.stringify(urls[path.text])
	};

	return edit;
};

// Compiler-generated worker/WASM references use URL constructors rather than
// imports. Parse expressions so example strings and comments remain untouched.
const rewriteAssetReferences = (
	source: string,
	urls: Record<string, string>
) => {
	const tree = ts.createSourceFile(
		'client.js',
		source,
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.JS
	);
	const edits: AssetUrlEdit[] = [];
	const visit = (node: TS.Node) => {
		const edit = assetUrlEdit(node, tree, urls);
		if (edit) edits.push(edit);
		ts.forEachChild(node, visit);
	};
	visit(tree);

	const sorted = edits.sort((left, right) => right.start - left.start);

	return {
		edits: sorted,
		source: sorted.reduce(
			(text, edit) =>
				text.slice(0, edit.start) + edit.value + text.slice(edit.end),
			source
		)
	};
};

const referencedAsset = (
	node: TS.Node,
	tree: TS.SourceFile,
	file: string,
	directory: string
) => {
	if (
		!ts.isNewExpression(node) ||
		!ts.isIdentifier(node.expression) ||
		node.expression.text !== 'URL'
	)
		return undefined;
	const [path, base] = node.arguments ?? [];
	if (
		!path ||
		!ts.isStringLiteral(path) ||
		base?.getText(tree) !== 'import.meta.url'
	)
		return undefined;

	return path.text.startsWith('/')
		? resolve(directory, path.text.slice(1))
		: resolve(dirname(file), path.text);
};

// Worker outputs may live at the build root rather than under workers/.
// Include only files referenced by real URL expressions in the client graph.
const includeUrlDependencies = (
	files: string[],
	directory: string,
	allowed: Set<string>
) => {
	const included = new Set(files);
	for (let index = 0; index < files.length; index++) {
		const file = files[index];
		if (!file || !/\.m?js$/.test(file)) continue;
		const source = readFileSync(file, 'utf8');
		if (!/\bnew\s+URL\s*\(/u.test(source)) continue;
		const tree = ts.createSourceFile(
			'client.js',
			source,
			ts.ScriptTarget.Latest,
			true,
			ts.ScriptKind.JS
		);
		const visit = (node: TS.Node) => {
			const target = referencedAsset(node, tree, file, directory);
			if (target && allowed.has(target) && !included.has(target)) {
				included.add(target);
				files.push(target);
			}
			ts.forEachChild(node, visit);
		};
		visit(tree);
	}

	return files;
};

export const CLIENT_GRAPH_PREFIX = '/_absolute/assets/';

// Do not retain runtime metadata, source maps or generated server modules.
export const isClientGraphAsset = (path: string) => {
	const parts = path.split('/');
	if (
		parts.some(
			(part) =>
				part.startsWith('.') ||
				[
					'server',
					'node_modules',
					'_absolute',
					'_prerendered'
				].includes(part)
		)
	)
		return false;
	if (/^(?:react|vue|svelte|angular|ember)\/pages\//.test(path)) return false;

	return /\.(?:js|mjs|css|wasm|woff2?|ttf|otf|png|jpe?g|svg|gif|webp|avif|ico)$/.test(
		path
	);
};

// Generated browser indexes live under a hidden directory. Only manifest
// entries can opt into this exception, never arbitrary files or server output.
const isGeneratedIndex = (name: string) =>
	/^\.absolutejs\/generated\/(?:react|vue|svelte|angular)\/indexes\/.+\.m?js$/.test(
		name
	) && isClientGraphAsset(name.slice('.absolutejs/'.length));

const filesIn = (root: string): string[] =>
	readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
		const path = join(root, entry.name);
		if (entry.isDirectory()) return filesIn(path);
		if (entry.isFile()) return [path];

		return [];
	});

const readBuildManifest = (directory: string) => {
	const path = join(directory, 'manifest.json');
	const manifest: unknown = existsSync(path)
		? JSON.parse(readFileSync(path, 'utf8'))
		: {};
	if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))
		throw new Error('Invalid build manifest');

	return manifest;
};

const withinDirectory = (directory: string, path: string) => {
	const rel = relative(directory, path);

	return rel !== '' && !isAbsolute(rel) && rel.split(/[\\/]/u)[0] !== '..';
};

const localServerDependencies = (
	file: string,
	directory: string,
	scanner: Bun.Transpiler
) => {
	if (!existsSync(file) || !/\.m?js$/.test(file)) return [];

	return scanner
		.scanImports(readFileSync(file, 'utf8'))
		.filter((dependency) => dependency.path.startsWith('.'))
		.map((dependency) => resolve(dirname(file), dependency.path))
		.filter((path) => withinDirectory(directory, path));
};

const collectServerGraph = (directory: string, manifest: object) => {
	const serverFiles = new Set(
		Object.values(manifest).filter(
			(value): value is string =>
				typeof value === 'string' && withinDirectory(directory, value)
		)
	);
	const pending = [...serverFiles];
	const scanner = new Bun.Transpiler({ loader: 'js' });
	for (let index = 0; index < pending.length; index++) {
		const file = pending[index];
		if (!file) continue;
		const children = localServerDependencies(
			file,
			directory,
			scanner
		).filter((path) => !serverFiles.has(path));
		children.forEach((path) => serverFiles.add(path));
		pending.push(...children);
	}

	return serverFiles;
};

const rewriteCssUrls = (source: string, urls: Record<string, string>) =>
	source.replace(
		/url\(\s*(["']?)(\/[^\s)'"?#]+)([^)'"\s]*)\1\s*\)/g,
		(match, quote: string, path: string, suffix: string) =>
			urls[path] ? `url(${quote}${urls[path]}${suffix}${quote})` : match
	);

type RewrittenMap = { before: string; after: string };
const updatePrivateMap = (
	mapFile: string | undefined,
	before: string,
	result: ReturnType<typeof rewriteAssetReferences>,
	rewrittenMaps: Map<string, RewrittenMap>
) => {
	if (!result.edits.length || !mapFile || !existsSync(mapFile)) return;
	const previous = rewrittenMaps.get(mapFile);
	if (
		previous &&
		(previous.before !== before || previous.after !== result.source)
	)
		throw Error(`Conflicting private source map: ${basename(mapFile)}`);
	if (previous) return;
	const map: unknown = JSON.parse(readFileSync(mapFile, 'utf8'));
	if (
		!map ||
		typeof map !== 'object' ||
		!('mappings' in map) ||
		typeof map.mappings !== 'string'
	)
		throw Error(`Invalid private source map: ${basename(mapFile)}`);
	map.mappings = remapGeneratedEdits(
		map.mappings,
		before,
		result.source,
		result.edits
	);
	writeFileSync(mapFile, JSON.stringify(map));
	rewrittenMaps.set(mapFile, { after: result.source, before });
};

const rewriteGraphAsset = (
	file: string,
	urls: Record<string, string>,
	mapDirectory: string | undefined,
	rewrittenMaps: Map<string, RewrittenMap>
) => {
	const bytes = readFileSync(file);
	if (/\.m?js$/.test(file)) {
		const before = bytes.toString();
		const result = rewriteAssetReferences(before, urls);
		const mapFile = mapDirectory
			? join(mapDirectory, `${basename(file)}.map`)
			: undefined;
		updatePrivateMap(mapFile, before, result, rewrittenMaps);

		return result.source;
	}
	if (file.endsWith('.css')) return rewriteCssUrls(bytes.toString(), urls);

	return bytes;
};

const rewriteManifest = (directory: string, urls: Record<string, string>) => {
	const path = join(directory, 'manifest.json');
	if (!existsSync(path)) return;
	const manifest = readBuildManifest(directory);
	for (const [key, value] of Object.entries(manifest)) {
		if (typeof value !== 'string' || !urls[value]) continue;
		Reflect.set(manifest, key, urls[value]);
	}
	writeFileSync(path, JSON.stringify(manifest, null, '\t'));
};

/** Namespace the complete browser graph, including stable vendor filenames.
 * Relative imports stay within the graph. Original URLs remain current-release
 * aliases; application strings, API paths and SW registration scopes stay intact.
 */
export const prepareCompiledClientGraph = (
	directory: string,
	serverBundle: string,
	publicDirectory?: string,
	sourcemapDirectory?: string
) => {
	const manifest = readBuildManifest(directory);
	const serverFiles = collectServerGraph(directory, manifest);
	const publicFiles = new Set(
		publicDirectory && existsSync(publicDirectory)
			? filesIn(publicDirectory).map((path) =>
					relative(publicDirectory, path).replace(/\\/g, '/')
				)
			: []
	);
	const clientEntries = new Set(
		Object.values(manifest)
			.filter(
				(value): value is string =>
					typeof value === 'string' &&
					value.startsWith('/') &&
					!withinDirectory(directory, value)
			)
			.map((value) => value.slice(1))
	);
	const available = filesIn(directory);
	const allowed = new Set(
		available.filter(
			(path) =>
				path !== resolve(directory, serverBundle) &&
				!serverFiles.has(path) &&
				isClientGraphAsset(
					relative(directory, path).replace(/\\/g, '/')
				)
		)
	);
	const files = available
		.filter((path) => {
			const name = relative(directory, path).replace(/\\/g, '/');

			return (
				name !== serverBundle &&
				!serverFiles.has(path) &&
				(isClientGraphAsset(name) ||
					(clientEntries.has(name) && isGeneratedIndex(name))) &&
				(publicFiles.has(name) ||
					clientEntries.has(name) ||
					/^(?:chunk-[^/]+|(?:vue|react|svelte|angular|ember|islands|workers|assets|vendor)\/)/.test(
						name
					))
			);
		})
		.sort();
	includeUrlDependencies(files, directory, allowed).sort();
	const hash = createHash('sha256');
	for (const file of files)
		hash.update(relative(directory, file))
			.update('\0')
			.update(readFileSync(file))
			.update('\0');
	const id = hash.digest('hex');
	const prefix = `${CLIENT_GRAPH_PREFIX}${id}`;
	const urls: Record<string, string> = Object.create(null);
	for (const file of files) {
		const url = `/${relative(directory, file).replace(/\\/g, '/')}`;
		urls[url] = `${prefix}${url}`;
	}
	const rewrittenMaps = new Map<string, RewrittenMap>();
	for (const file of files) {
		const destination = join(
			directory,
			prefix.slice(1),
			relative(directory, file)
		);
		mkdirSync(dirname(destination), { recursive: true });
		const bytes = rewriteGraphAsset(
			file,
			urls,
			sourcemapDirectory,
			rewrittenMaps
		);
		writeFileSync(destination, bytes);
		writeFileSync(file, bytes);
	}
	rewriteManifest(directory, urls);

	return id;
};
