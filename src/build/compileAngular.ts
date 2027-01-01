import { mdxSource } from './mdx';
import { isAssetImport, resolveAssetImport } from './assetImports';
import { resolveAbsoluteTypeFile } from '../utils/absoluteTypeFile';
import { withLayoutIslandPersist } from './layoutIslandPersist';
import {
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
	promises as fs
} from 'fs';
import type { SvgFramework } from './svgComponent';
import {
	svgComponentDeclarations,
	svgComponentImportsIn
} from './svgComponentModule';
import { splitAngularRoutePages } from '../angular/splitRoutePages';
import {
	readAngularLayoutMeta,
	wrapAngularRouteLayouts
} from './angularRouteLayouts';
import { fileRouteFor } from './fileRoutes';
import {
	join,
	basename,
	sep,
	dirname,
	isAbsolute,
	resolve,
	relative
} from 'path';
import type { CompilerOptions } from '@angular/compiler-cli';
import { Glob } from 'bun';
import type TS from 'typescript';
import { ts } from '../utils/lazyTypescript';
import { BASE_36_RADIX } from '../constants';
import { toPascal } from '../utils/stringModifiers';
import { buildIslandMetadataExports } from '../islands/sourceMetadata';
import {
	lowerAngularDeferSyntax,
	type LoweredAngularDeferSlot
} from '../angular/lowerDeferSyntax';
import { compileStyleFileIfNeeded } from './stylePreprocessor';
import { getFrameworkGeneratedDir } from '../utils/generatedDir';
import { isAngularZoneMode } from '../angular/zoneRuntime';
import { isAngularLocalizeEnabled } from '../angular/localize';
import { downlevelAsyncForZone } from './downlevelAsyncForZone';
import {
	createAngularJitTranspiler,
	finishAngularJitOutput,
	withAngularJitSourcemap
} from './angularJitSourcemap';
import { withNavigationAutoEnable } from './navigationAutoEnable';
import { aotCacheKey, readAotCache, writeAotCache } from './angularAotCache';
import { addAngularSignalMetadata } from './angularSignalJit';
import type {
	AngularRouterConfig,
	StylePreprocessorConfig
} from '../../types/build';
import { normalizePath } from '../utils/normalizePath';

type SyncReadFile = (fileName: string) => string | undefined;

type BuildTracePhase = <T>(
	name: string,
	fn: () => Promise<T> | T,
	metadata?: Record<string, unknown>
) => Promise<T>;

let atomicWriteSequence = 0;

/** Generated Angular modules are consumed by concurrent SSR and bundle work.
 * A plain write truncates the destination before its replacement bytes land,
 * allowing another phase to parse an incomplete JavaScript module. Publish
 * complete files with a same-directory rename so readers observe either the
 * previous version or the next version, never an in-progress write. */
const writeTextFileAtomically = async (path: string, content: string) => {
	const temporaryPath = `${path}.tmp.${process.pid}.${atomicWriteSequence++}`;
	try {
		await fs.writeFile(temporaryPath, content, 'utf-8');
		await fs.rename(temporaryPath, path);
	} finally {
		await fs.rm(temporaryPath, { force: true });
	}
};

const isBuildTracePhase = (value: unknown): value is BuildTracePhase =>
	typeof value === 'function';

const traceAngularPhase: BuildTracePhase = async (name, run, metadata) => {
	// Set by the build while tracing is on (core/build.ts).
	const tracePhase: unknown = Reflect.get(
		globalThis,
		'__absoluteBuildTracePhase'
	);

	return isBuildTracePhase(tracePhase)
		? tracePhase(`compile/angular/${name}`, run, metadata)
		: run();
};

type TsconfigPathAlias = {
	pattern: string;
	replacements: string[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

const NO_FIELDS: Record<string, unknown> = {};

const asRecord = (value: unknown) => (isRecord(value) ? value : NO_FIELDS);

const NO_ALIASES: TsconfigPathAlias[] = [];

const readTsconfigPathAliases = () => {
	try {
		const configPath = resolve(process.cwd(), 'tsconfig.json');
		const { config }: { config?: unknown } = ts.readConfigFile(
			configPath,
			ts.sys.readFile
		);
		const compilerOptions = asRecord(asRecord(config).compilerOptions);
		const baseUrl = resolve(
			process.cwd(),
			typeof compilerOptions.baseUrl === 'string'
				? compilerOptions.baseUrl
				: '.'
		);
		const aliases: TsconfigPathAlias[] = Object.entries(
			asRecord(compilerOptions.paths)
		).flatMap(([pattern, replacements]) =>
			Array.isArray(replacements)
				? [
						{
							pattern,
							replacements: replacements.filter(
								(replacement) => typeof replacement === 'string'
							)
						}
					]
				: []
		);

		return { aliases, baseUrl };
	} catch {
		return { aliases: NO_ALIASES, baseUrl: process.cwd() };
	}
};

/* The first replacement of an alias that names a file that exists. */
const firstResolvedReplacement = (
	replacements: string[],
	wildcardValue: string,
	baseUrl: string,
	resolveSourceFile: (candidate: string) => string | undefined
) => {
	for (const replacement of replacements) {
		const resolved = resolveSourceFile(
			resolve(baseUrl, replacement.replace('*', wildcardValue))
		);
		if (resolved) return resolved;
	}

	return undefined;
};

const matchTsconfigAlias = (
	specifier: string,
	aliases: TsconfigPathAlias[],
	baseUrl: string,
	resolveSourceFile: (candidate: string) => string | undefined
) => {
	for (const alias of aliases) {
		const wildcardIndex = alias.pattern.indexOf('*');
		const exactMatch = wildcardIndex === -1;
		if (exactMatch && specifier !== alias.pattern) continue;

		const prefix = exactMatch
			? alias.pattern
			: alias.pattern.slice(0, wildcardIndex);
		const suffix = exactMatch ? '' : alias.pattern.slice(wildcardIndex + 1);
		if (
			!exactMatch &&
			(!specifier.startsWith(prefix) || !specifier.endsWith(suffix))
		)
			continue;

		const wildcardValue = exactMatch
			? ''
			: specifier.slice(prefix.length, specifier.length - suffix.length);
		const resolved = firstResolvedReplacement(
			alias.replacements,
			wildcardValue,
			baseUrl,
			resolveSourceFile
		);
		if (resolved) return resolved;
	}

	return undefined;
};

const resolveSourceFile = (candidate: string) => {
	const candidates = candidate.match(/\.[cm]?[tj]sx?$/)
		? [candidate]
		: [
				`${candidate}.ts`,
				`${candidate}.tsx`,
				`${candidate}.js`,
				`${candidate}.jsx`,
				join(candidate, 'index.ts'),
				join(candidate, 'index.tsx'),
				join(candidate, 'index.js'),
				join(candidate, 'index.jsx')
			];

	return candidates.find((file) => existsSync(file));
};

const createLegacyAngularAnimationUsageResolver = (rootDir: string) => {
	const baseDir = resolve(rootDir);
	const tsconfigAliases = readTsconfigPathAliases();
	const transpiler = new Bun.Transpiler({ loader: 'tsx' });
	const scanCache = new Map<
		string,
		Promise<{ imports: string[]; usesLegacyAnimations: boolean }>
	>();

	const resolveLocalImport = (specifier: string, fromDir: string) => {
		if (specifier.startsWith('.') || specifier.startsWith('/')) {
			return resolveSourceFile(resolve(fromDir, specifier));
		}

		const aliased = matchTsconfigAlias(
			specifier,
			tsconfigAliases.aliases,
			tsconfigAliases.baseUrl,
			resolveSourceFile
		);
		if (aliased) return aliased;

		try {
			const resolved = Bun.resolveSync(specifier, fromDir);
			if (normalizePath(resolved).includes('/node_modules/'))
				return undefined;
			const absolute = resolve(resolved);
			if (!absolute.startsWith(baseDir)) return undefined;

			return resolveSourceFile(absolute);
		} catch {
			return undefined;
		}
	};

	/* What one source file imports, and whether it uses the legacy
	 * animations package. A file that cannot be read or parsed imports
	 * nothing. */
	const scanImportsOf = async (resolved: string) => {
		try {
			const imports = transpiler.scanImports(
				await fs.readFile(resolved, 'utf-8')
			);

			return {
				imports: imports.map((imp) => imp.path),
				usesLegacyAnimations: imports.some(
					(imp) => imp.path === '@angular/animations'
				)
			};
		} catch {
			return { imports: [], usesLegacyAnimations: false };
		}
	};

	const scanFile = (filePath: string) => {
		const actualPath = resolveSourceFile(filePath);
		if (!actualPath) {
			return Promise.resolve({
				imports: [],
				usesLegacyAnimations: false
			});
		}
		const resolved = resolve(actualPath);
		const cached = scanCache.get(resolved);
		if (cached) return cached;

		const promise = scanImportsOf(resolved);
		scanCache.set(resolved, promise);

		return promise;
	};

	const visit = async (
		filePath: string,
		visited = new Set<string>()
	): Promise<boolean> => {
		const actualPath = resolveSourceFile(filePath);
		if (!actualPath) return false;
		const resolved = resolve(actualPath);
		if (visited.has(resolved)) return false;
		visited.add(resolved);

		const scan = await scanFile(resolved);
		if (scan.usesLegacyAnimations) return true;

		// One import at a time, stopping at the first that uses them.
		return scan.imports.reduce<Promise<boolean>>(
			async (found, specifier) => {
				if (await found) return true;
				const importedPath = resolveLocalImport(
					specifier,
					dirname(resolved)
				);

				return importedPath ? visit(importedPath, visited) : false;
			},
			Promise.resolve(false)
		);
	};

	return (entryPath: string) => visit(entryPath);
};

const resolveDevClientDir = () => {
	const projectRoot = process.cwd();
	const fromSource = resolve(import.meta.dir, '../dev/client');

	if (existsSync(fromSource) && fromSource.startsWith(projectRoot)) {
		return fromSource;
	}

	const fromNodeModules = resolve(
		projectRoot,
		'node_modules/@absolutejs/absolute/dist/dev/client'
	);
	if (existsSync(fromNodeModules)) return fromNodeModules;

	return resolve(import.meta.dir, './dev/client');
};

const devClientDir = resolveDevClientDir();

const hmrClientPath = join(devClientDir, 'hmrClient.ts').replace(/\\/g, '/');

/* Removed in favor of SURGICAL_HMR (§3.3 — Tier 0 / Tier 1
 * dispatch). The old proto-swap pipeline registered every
 * Component / Service / Directive / Pipe class on a global
 * `window.__ANGULAR_HMR__` registry so the client could attempt
 * an in-place prototype patch on edits. With surgical
 * `ɵɵreplaceMetadata` covering component edits and re-bootstrap
 * covering structural changes, neither code path consumes the
 * registry anymore — keeping the injection just produces dead
 * `if (window.__ANGULAR_HMR__) ...` blocks. The Bun loader plugin
 * (`src/dev/angular/hmrInjectionPlugin.ts`) is the only place
 * that still appends per-component HMR scaffolding, and it does
 * so for the surgical `__ng_hmr_load` listener instead. */

const diagnosticText = (diagnostic: TS.Diagnostic) => {
	try {
		return ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
	} catch {
		return String(diagnostic.messageText || 'Unknown error');
	}
};

/* With where it is: a message alone ("Type 'any' is not assignable to type
 * 'never'") left a failed build with nothing to go and look at. */
const formatDiagnosticMessage = (diagnostic: TS.Diagnostic) => {
	const text = diagnosticText(diagnostic);
	const { file, start } = diagnostic;
	if (!file || start === undefined) return text;
	const { character, line } = file.getLineAndCharacterOfPosition(start);

	return `${relative(process.cwd(), file.fileName)}:${line + 1}:${character + 1} - ${text}`;
};

const throwOnCompilationErrors = (
	diagnostics: readonly TS.Diagnostic[] | undefined
) => {
	if (!diagnostics?.length) return;

	const errors = diagnostics.filter(
		(diag) => diag.category === ts.DiagnosticCategory.Error
	);
	if (!errors.length) return;

	const fullMessage = errors.map(formatDiagnosticMessage).join('\n');
	console.error('Angular compilation errors:', fullMessage);
	throw new Error(fullMessage);
};

// TypeScript reports emitted paths with `/` even on Windows, where the out
// directory uses backslashes, so compare through path.relative, not a prefix match.
const resolveRelativePath = (fileName: string, resolvedOutDir: string) => {
	const relativePath = relative(resolvedOutDir, resolve(fileName));
	if (relativePath.startsWith('..') || isAbsolute(relativePath))
		return fileName;

	return relativePath;
};

/* Extensions that are valid module-import targets without rewriting.
 * `.json` is included so `import data from './foo.json'` survives the
 * angular compile pipeline's path rewriter — without it, the rewriter
 * would append `.js` to make `./foo.json.js`, which doesn't exist on
 * disk, and the dev module server returns 500 on the resulting URL. */
const hasJsLikeExtension = (path: string) =>
	/\.(js|ts|mjs|cjs|json)$/.test(path);

const splitSpecifierAndQuery = (specifier: string) => {
	const separator = specifier.indexOf('?');
	if (separator === -1) {
		return {
			path: specifier,
			query: ''
		};
	}

	return {
		path: specifier.substring(0, separator),
		query: specifier.substring(separator)
	};
};

const rewriteRelativeJsSpecifier = (
	importerOutputPath: string,
	specifier: string,
	outputFiles?: Set<string>,
	sourceDir?: string
) => {
	// An image, font or other file is loaded by Bun from its source
	// (build/assetImports.ts). JSON keeps its copy beside the output.
	if (
		sourceDir &&
		isAssetImport(specifier, sourceDir) &&
		!/\.json(?:[?#]|$)/.test(specifier)
	)
		return resolveAssetImport(specifier, sourceDir);
	const { path, query } = splitSpecifierAndQuery(specifier);
	if (path.endsWith('.ts')) return `${path.replace(/\.ts$/, '.js')}${query}`;
	if (hasJsLikeExtension(path)) return `${path}${query}`;

	const importerDir = dirname(importerOutputPath);
	const fileCandidate = resolve(importerDir, `${path}.js`);
	if (outputFiles?.has(fileCandidate) || existsSync(fileCandidate)) {
		return `${path}.js${query}`;
	}

	const indexCandidate = resolve(importerDir, path, 'index.js');
	if (outputFiles?.has(indexCandidate) || existsSync(indexCandidate)) {
		return `${path}/index.js${query}`;
	}

	return `${path}.js${query}`;
};

const isRelativeModuleSpecifier = (specifier: string) =>
	specifier.startsWith('./') || specifier.startsWith('../');

const extractLocalImportSpecifiers = (source: string, fileName: string) => {
	const sourceFile = ts.createSourceFile(
		fileName,
		source,
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TS
	);
	const specifiers: string[] = [];
	const addSpecifier = (node: TS.Node | undefined) => {
		if (!node || !ts.isStringLiteralLike(node)) return;
		const specifier = node.text;
		if (isRelativeModuleSpecifier(specifier)) specifiers.push(specifier);
	};

	const visit = (node: TS.Node) => {
		if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
			addSpecifier(node.moduleSpecifier);
		} else if (
			ts.isCallExpression(node) &&
			node.expression.kind === ts.SyntaxKind.ImportKeyword
		) {
			addSpecifier(node.arguments[0]);
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);

	return specifiers;
};

const resolveLocalTsImport = (fromFile: string, specifier: string) => {
	if (!isRelativeModuleSpecifier(specifier)) return null;
	const basePath = resolve(dirname(fromFile), specifier);
	const candidates = /\.(?:[cm]?[tj]sx?|mdx)$/.test(basePath)
		? [basePath]
		: [
				`${basePath}.ts`,
				`${basePath}.tsx`,
				`${basePath}.mts`,
				`${basePath}.cts`,
				join(basePath, 'index.ts'),
				join(basePath, 'index.tsx'),
				join(basePath, 'index.mts'),
				join(basePath, 'index.cts')
			];

	return (
		candidates
			.map((candidate) => resolve(candidate))
			.find(
				(candidate) =>
					existsSync(candidate) && !candidate.endsWith('.d.ts')
			) ?? null
	);
};

const readFileForAotTransform = async (
	fileName: string,
	readFile: SyncReadFile | undefined
) => {
	const hostSource = readFile?.(fileName);
	if (typeof hostSource === 'string') return hostSource;

	return fs.readFile(fileName, 'utf-8');
};

type AotResourceTransformCacheEntry = {
	source: string;
	version: 1;
};

type AotResourceTransformStats = {
	cacheHits: number;
	cacheMisses: number;
	filesVisited: number;
	transformedFiles: number;
};

const safeStableStringify = (value: unknown) => {
	const seen = new WeakSet<object>();

	return JSON.stringify(value, (_key, entry) => {
		if (typeof entry === 'function') return `[Function:${entry.name}]`;
		if (!entry || typeof entry !== 'object') return entry;
		if (seen.has(entry)) return '[Circular]';
		seen.add(entry);

		if (Array.isArray(entry)) return entry;

		return Object.fromEntries(
			Object.entries(entry).sort(([left], [right]) =>
				left.localeCompare(right)
			)
		);
	});
};

const collectAngularResourcePaths = (source: string, fileDir: string) => {
	const paths: string[] = [];
	const templateUrlMatch = findUncommentedMatch(
		source,
		/templateUrl\s*:\s*['"]([^'"]+)['"]/
	);
	if (templateUrlMatch?.[1]) paths.push(join(fileDir, templateUrlMatch[1]));

	const styleUrlMatch = findUncommentedMatch(
		source,
		/styleUrl\s*:\s*['"]([^'"]+)['"]/
	);
	if (styleUrlMatch?.[1]) paths.push(join(fileDir, styleUrlMatch[1]));

	const styleUrlsMatch = findUncommentedMatch(
		source,
		/styleUrls\s*:\s*\[([^\]]+)\]/
	);
	const urlMatches = styleUrlsMatch?.[1]?.match(/['"]([^'"]+)['"]/g);
	for (const urlMatch of urlMatches ?? [])
		paths.push(join(fileDir, urlMatch.replace(/['"]/g, '')));

	return paths.map((path) => resolve(path));
};

const isResourceCacheEntry = (
	value: unknown
): value is AotResourceTransformCacheEntry =>
	isRecord(value) && value.version === 1 && typeof value.source === 'string';

const readResourceCacheFile = async (cachePath: string) => {
	try {
		const entry: unknown = JSON.parse(
			await fs.readFile(cachePath, 'utf-8')
		);

		return isResourceCacheEntry(entry) ? entry : null;
	} catch {
		return null;
	}
};

const writeResourceCacheFile = async (cachePath: string, source: string) => {
	await fs.mkdir(dirname(cachePath), { recursive: true });
	await writeTextFileAtomically(
		cachePath,
		JSON.stringify({
			source,
			version: 1
		} satisfies AotResourceTransformCacheEntry)
	);
};

const resolveResourceTransformCachePath = async (
	filePath: string,
	source: string,
	stylePreprocessors?: StylePreprocessorConfig
) => {
	const resourcePaths = collectAngularResourcePaths(
		source,
		dirname(filePath)
	);
	const resourceContents = await Promise.all(
		resourcePaths.map(async (resourcePath) => {
			const content = await fs.readFile(resourcePath, 'utf-8');

			return `${resourcePath}\0${content}`;
		})
	);
	const cacheInput = [
		'v2',
		filePath,
		source,
		...resourceContents,
		safeStableStringify(stylePreprocessors ?? null)
	].join('\0');
	const cacheKey = Bun.hash(cacheInput).toString(BASE_36_RADIX);

	return join(
		process.cwd(),
		'.absolutejs',
		'cache',
		'angular-resources',
		`${cacheKey}.json`
	);
};

/** How a page imports one of its layouts: a relative, extensionless,
 *  POSIX specifier, which is what the layout resolves as from the page's
 *  own directory whatever the route tree looks like. */
const layoutSpecifier = (pagePath: string, layoutPath: string) => {
	const relativePath = relative(dirname(pagePath), layoutPath)
		.split(sep)
		.join('/')
		.replace(/\.[tj]s$/, '');

	return relativePath.startsWith('.') ? relativePath : `./${relativePath}`;
};

/* The page's source with its layouts wrapped around its template.
 *
 * Everything that can go wrong here is reported rather than skipped: a
 * page that silently renders without its chrome is the failure mode the
 * file router is trying not to have, and a layout is chrome by
 * definition. */
const wrapRouteLayouts = async (
	source: string,
	pagePath: string,
	layoutPaths: readonly string[],
	readFile: SyncReadFile | undefined
) => {
	const layouts = await Promise.all(
		layoutPaths.map(async (layoutPath) => {
			const meta = readAngularLayoutMeta(
				await readFileForAotTransform(layoutPath, readFile)
			);
			if (!meta)
				throw new Error(
					`${relative(process.cwd(), layoutPath)} exports no Angular component, so it cannot be a layout.`
				);
			if (!meta.selector)
				throw new Error(
					`${relative(process.cwd(), layoutPath)} declares no \`selector\`, so it cannot be used in a template. Give its \`@Component\` one.`
				);

			return {
				...meta,
				specifier: layoutSpecifier(pagePath, layoutPath)
			};
		})
	);
	const result = wrapAngularRouteLayouts(source, { layouts });
	if (result.kind === 'problem')
		throw new Error(
			`${relative(process.cwd(), pagePath)} ${result.message}.`
		);

	return result.kind === 'wrapped' ? result.source : source;
};

const precomputeAotResourceTransforms = async (
	inputPaths: string[],
	readFile: SyncReadFile | undefined,
	stylePreprocessors?: StylePreprocessorConfig
) => {
	const transformedSources = new Map<string, string>();
	// `./logo.svg?component` imports, by file name, for their declarations.
	const svgComponentFiles = new Set<string>();
	const visited = new Set<string>();
	const stats: AotResourceTransformStats = {
		cacheHits: 0,
		cacheMisses: 0,
		filesVisited: 0,
		transformedFiles: 0
	};

	const transformFile = async (filePath: string) => {
		const resolvedPath = resolve(filePath);
		if (visited.has(resolvedPath)) return;
		visited.add(resolvedPath);
		if (!existsSync(resolvedPath) || resolvedPath.endsWith('.d.ts')) return;
		stats.filesVisited += 1;

		/* An `.mdx` file is the standalone component it is written as
		 * (build/mdx.ts), given to the compiler as `<file>.mdx.ts`: the
		 * name TypeScript tries for `./file.mdx`. */
		const mdx = resolvedPath.endsWith('.mdx');
		const sourcePath = mdx ? `${resolvedPath}.ts` : resolvedPath;
		const source = mdx
			? await mdxSource(
					resolvedPath,
					readFileSync(resolvedPath, 'utf-8'),
					'angular'
				)
			: await readFileForAotTransform(resolvedPath, readFile);
		svgComponentImportsIn(source).forEach((fileName) =>
			svgComponentFiles.add(fileName)
		);
		const cachePath = await resolveResourceTransformCachePath(
			resolvedPath,
			source,
			stylePreprocessors
		);
		const cached = await readResourceCacheFile(cachePath);
		let transformedSource: string;
		if (cached) {
			stats.cacheHits += 1;
			transformedSource = cached.source;
		} else {
			stats.cacheMisses += 1;
			const transformed = await inlineResources(
				source,
				dirname(resolvedPath),
				stylePreprocessors,
				resolvedPath
			);
			transformedSource = transformed.source;
			await writeResourceCacheFile(cachePath, transformedSource);
		}
		// The router's pages load when first shown (angular/splitRoutePages.ts).
		// After the resource cache, which is keyed by the source as written.
		transformedSource =
			splitAngularRoutePages(transformedSource, resolvedPath) ??
			transformedSource;
		/* A layout's own islands get a derived `persist` key, so they keep
		 * running across the routes under it (build/layoutIslandPersist.ts).
		 * After `inlineResources`, so a `templateUrl` layout is keyed too. */
		transformedSource = withLayoutIslandPersist(
			transformedSource,
			resolvedPath,
			'angular'
		);
		/* A file route's layouts, wrapped around its template here rather
		 * than at render time — after `inlineResources`, because a page
		 * written with `templateUrl` has an inline `template` only once
		 * that has run. The layouts are visited too: this walker follows
		 * the imports of the source as WRITTEN, so the import the wrap
		 * injects would not reach it, and a layout with its own
		 * `templateUrl` would compile un-inlined. */
		const layoutPaths = fileRouteFor(resolvedPath)?.layouts ?? [];
		if (layoutPaths.length > 0) {
			transformedSource = await wrapRouteLayouts(
				transformedSource,
				resolvedPath,
				layoutPaths,
				readFile
			);
			await Promise.all(layoutPaths.map(transformFile));
		}
		if (mdx || transformedSource !== source) {
			stats.transformedFiles += 1;
			transformedSources.set(sourcePath, transformedSource);
		}

		const imports = extractLocalImportSpecifiers(source, sourcePath);
		await Promise.all(
			imports.map(async (specifier) => {
				const resolvedImport = resolveLocalTsImport(
					resolvedPath,
					specifier
				);
				if (resolvedImport) await transformFile(resolvedImport);
			})
		);
	};

	await Promise.all(inputPaths.map((inputPath) => transformFile(inputPath)));

	return { stats, svgComponentFiles, transformedSources };
};

/* Angular's compiler reads an imported component's metadata from its
 * declaration, so each `?component` SVG gets one: a component class with
 * its selector (build/svgComponentModule.ts). Written only when it
 * changes, beside the other generated Angular files. */
const writeSvgComponentDeclarations = (svgComponentFiles: Set<string>) => {
	if (svgComponentFiles.size === 0) return [];
	const path = resolve(
		process.cwd(),
		'.absolutejs',
		'generated',
		'angular-svg-components.d.ts'
	);
	const angular = new Set<SvgFramework>(['angular']);
	const source = svgComponentDeclarations(
		new Map([...svgComponentFiles].map((fileName) => [fileName, angular])),
		'angular'
	);
	if (!existsSync(path) || readFileSync(path, 'utf-8') !== source) {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, source);
	}

	return [path];
};

export const compileAngularFile = async (
	inputPath: string,
	outDir: string,
	stylePreprocessors?: StylePreprocessorConfig
) => compileAngularFiles([inputPath], outDir, stylePreprocessors);
export const compileAngularFiles = async (
	inputPaths: string[],
	outDir: string,
	stylePreprocessors?: StylePreprocessorConfig
) => {
	const islandMetadataByOutputPath = await traceAngularPhase(
		'aot/island-metadata',
		() =>
			new Map(
				inputPaths.map((inputPath) => {
					const outputPath = resolve(
						join(
							outDir,
							relative(process.cwd(), resolve(inputPath)).replace(
								/\.[cm]?[tj]sx?$/,
								'.js'
							)
						)
					);

					return [
						outputPath,
						buildIslandMetadataExports(
							readFileSync(inputPath, 'utf-8')
						)
					] as const;
				})
			),
		{ entries: inputPaths.length }
	);
	// Load `@angular/compiler` BEFORE anything that transitively pulls in
	// `@angular/common` (which `@angular/compiler-cli` does). The compiler's
	// top-level `publishFacade(globalThis)` registers the JIT compiler facade
	// on `globalThis.ng` — without that, partial-AOT chunks like
	// `_platform_location-chunk.mjs` crash on import with
	// "JIT compilation failed for [class PlatformLocation]" because they
	// call `ɵɵngDeclareFactory` at module load time, which requires the
	// facade to be present.
	await traceAngularPhase(
		'aot/preload-compiler',
		() => import('@angular/compiler')
	);
	const { readConfiguration, performCompilation, EmitFlags } =
		await traceAngularPhase(
			'aot/import-compiler-cli',
			() => import('@angular/compiler-cli')
		);

	const tsLibDir = await traceAngularPhase(
		'aot/resolve-typescript-lib',
		() => {
			// Resolve TypeScript lib directory dynamically (prevents hardcoded paths)
			const tsPath = require.resolve('typescript');
			const tsRootDir = dirname(tsPath);

			return tsRootDir.endsWith('lib')
				? tsRootDir
				: resolve(tsRootDir, 'lib');
		}
	);

	// Read configuration from tsconfig.json to get angularCompilerOptions
	const config = await traceAngularPhase('aot/read-configuration', () =>
		readConfiguration('./tsconfig.json')
	);

	// Build options object with newLine FIRST, then spread config.
	// IMPORTANT: target MUST be ES2022 (not ESNext) to avoid hardcoded lib.esnext.full.d.ts path.
	const options: CompilerOptions = {
		emitDecoratorMetadata: true,
		esModuleInterop: true,
		experimentalDecorators: true,
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		newLine: ts.NewLineKind.LineFeed, // Set FIRST - critical for createCompilerHost
		noLib: false,
		outDir,
		skipLibCheck: true,
		target: ts.ScriptTarget.ES2022, // Use ES2022 instead of ESNext to avoid hardcoded lib paths
		...config.options // Spread AFTER to add Angular options
	};

	// CRITICAL: Force target to ES2022 AFTER spread to ensure it's not overwritten.
	// ESNext target causes hardcoded lib.esnext.full.d.ts path issues.
	options.target = ts.ScriptTarget.ES2022;

	// Force TypeScript legacy decorators required by Angular 21's DI system.
	options.experimentalDecorators = true;
	options.emitDecoratorMetadata = true;

	// Force newLine again after spread to ensure it's not overwritten.
	options.newLine = ts.NewLineKind.LineFeed;

	// Force outDir after spread — config.options may contain an absolute "dist" path
	// that overwrites our outDir, causing deeply nested compiled output.
	options.outDir = outDir;

	// Production examples commonly use noEmit=true for editor/typecheck flows.
	// AOT compilation must override that or Angular silently produces no JS.
	options.noEmit = false;

	// AOT emits into a generated directory that may be cleaned between builds.
	// Reusing the project's incremental tsbuildinfo can make TypeScript skip
	// files that need to be emitted again.
	options.incremental = false;
	options.tsBuildInfoFile = undefined;

	// Explicit rootDir prevents TypeScript from computing it from the single entry file,
	// which would cause imports from other directories to get absolute-path-based output.
	options.rootDir = process.cwd();

	// Use TypeScript's createCompilerHost directly. Keep this host local to the
	// current AOT pass because the overrides below mutate host methods.
	const host = await traceAngularPhase('aot/create-compiler-host', () =>
		ts.createCompilerHost(options)
	);

	// Override lib resolution to use dynamic paths.
	const originalGetDefaultLibLocation = host.getDefaultLibLocation;
	host.getDefaultLibLocation = () =>
		tsLibDir ||
		(originalGetDefaultLibLocation ? originalGetDefaultLibLocation() : '');

	const originalGetDefaultLibFileName = host.getDefaultLibFileName;
	host.getDefaultLibFileName = (opts: TS.CompilerOptions) => {
		const fileName = originalGetDefaultLibFileName
			? originalGetDefaultLibFileName(opts)
			: 'lib.d.ts';

		return basename(fileName);
	};

	const originalGetSourceFile = host.getSourceFile;
	host.getSourceFile = (
		fileName: string,
		languageVersion: TS.ScriptTarget,
		onError?: (message: string) => void
	) => {
		if (
			fileName.startsWith('lib.') &&
			fileName.endsWith('.d.ts') &&
			tsLibDir
		) {
			const resolvedPath = join(tsLibDir, fileName);

			return originalGetSourceFile?.call(
				host,
				resolvedPath,
				languageVersion,
				onError
			);
		}

		return originalGetSourceFile?.call(
			host,
			fileName,
			languageVersion,
			onError
		);
	};

	const emitted: Record<string, string> = {};
	const resolvedOutDir = resolve(outDir);
	host.writeFile = (fileName, text) => {
		const relativePath = resolveRelativePath(fileName, resolvedOutDir);
		emitted[relativePath] = text;
	};
	const originalReadFile = host.readFile;
	const {
		stats: aotResourceTransformStats,
		svgComponentFiles,
		transformedSources
	} = await traceAngularPhase(
		'aot/precompute-resources',
		() =>
			precomputeAotResourceTransforms(
				inputPaths,
				originalReadFile?.bind(host),
				stylePreprocessors
			),
		{ entries: inputPaths.length }
	);
	await traceAngularPhase('aot/resource-cache-summary', () => undefined, {
		cacheHits: aotResourceTransformStats.cacheHits,
		cacheMisses: aotResourceTransformStats.cacheMisses,
		filesVisited: aotResourceTransformStats.filesVisited,
		transformedFiles: aotResourceTransformStats.transformedFiles
	});
	/* Every file the compiler actually reads, recorded so the AOT cache can
	 * re-check exactly this set next time. Both hooks are needed: project
	 * sources arrive through `getSourceFile` below and never reach
	 * `readFile` at all, so recording only here would key the cache on
	 * node_modules and serve stale output for a changed component. */
	const programFiles = new Set<string>();
	host.readFile = (fileName: string) => {
		programFiles.add(resolve(fileName));
		const source = originalReadFile
			? originalReadFile.call(host, fileName)
			: undefined;
		if (typeof source !== 'string') return source;
		if (!fileName.endsWith('.ts') || fileName.endsWith('.d.ts')) {
			return source;
		}
		const resolvedPath = resolve(fileName);

		return transformedSources.get(resolvedPath) ?? source;
	};
	/* `<file>.mdx.ts` exists only here (an `.mdx` file's component). */
	const originalFileExists = host.fileExists;
	host.fileExists = (fileName: string) =>
		transformedSources.has(resolve(fileName)) ||
		originalFileExists.call(host, fileName);
	const originalGetSourceFileForCompile = host.getSourceFile;
	host.getSourceFile = (
		fileName: string,
		languageVersion: TS.ScriptTarget,
		onError?: (message: string) => void
	) => {
		programFiles.add(resolve(fileName));
		const source = transformedSources.get(resolve(fileName));
		if (source) {
			return ts.createSourceFile(fileName, source, languageVersion, true);
		}

		return originalGetSourceFileForCompile?.call(
			host,
			fileName,
			languageVersion,
			onError
		);
	};

	/* The cache is consulted here rather than at the top of the function
	 * because the key needs `transformedSources`: the compiler is handed
	 * resource-inlined sources, so a key taken from disk contents would not
	 * change when a template did. */
	const optionsFingerprint = safeStableStringify({
		options,
		stylePreprocessors: stylePreprocessors ?? null,
		tsLibDir,
		// The emitted files are downleveled in zone mode, so a switch
		// between modes must not reuse the other mode's output.
		zoneMode: isAngularZoneMode()
	});
	const cacheKey = aotCacheKey({
		entryPoints: inputPaths,
		optionsFingerprint,
		transformedSources
	});
	const cachedOutputs = await traceAngularPhase('aot/cache-lookup', () =>
		readAotCache(cacheKey, transformedSources)
	);
	if (cachedOutputs) {
		host.readFile = originalReadFile;
		host.getSourceFile = originalGetSourceFileForCompile;
		const cachedTargets = cachedOutputs.map(({ path }) =>
			join(outDir, path)
		);
		await traceAngularPhase(
			'aot/cache-write-output',
			() =>
				Promise.all(
					cachedOutputs.map(async ({ content, path }) => {
						const target = join(outDir, path);
						await fs.mkdir(dirname(target), { recursive: true });
						await writeTextFileAtomically(target, content);
					})
				),
			{ outputs: cachedOutputs.length }
		);

		return cachedTargets;
	}

	let diagnostics: readonly TS.Diagnostic[] | undefined;
	try {
		// Pages, islands and conventions can each create a TypeScript program.
		// Collect the previous program before allocating another one. Cache
		// hits return above and the HMR transpiler never enters this path.
		Bun.gc(true);
		({ diagnostics } = await traceAngularPhase(
			'aot/perform-compilation',
			() =>
				performCompilation({
					emitFlags: EmitFlags.Default,
					host,
					options,
					// `import logo from './logo.png'` types as its URL.
					rootNames: [
						...inputPaths.map((inputPath) =>
							inputPath.endsWith('.mdx')
								? `${inputPath}.ts`
								: inputPath
						),
						resolveAbsoluteTypeFile('asset-module-shim.d.ts'),
						...writeSvgComponentDeclarations(svgComponentFiles)
					]
				}),
			{ entries: inputPaths.length }
		));
	} finally {
		host.readFile = originalReadFile;
		host.getSourceFile = originalGetSourceFileForCompile;
	}

	await traceAngularPhase('aot/check-diagnostics', () =>
		throwOnCompilationErrors(diagnostics)
	);

	const entries = await traceAngularPhase(
		'aot/postprocess-emitted-js',
		() => {
			const rawEntries = Object.entries(emitted)
				.filter(([fileName]) => fileName.endsWith('.js'))
				.map(([fileName, content]) => ({
					content,
					target: join(outDir, fileName)
				}));
			const outputFiles = new Set(
				rawEntries.map(({ target }) => resolve(target))
			);

			return rawEntries.map(({ content, target }) => {
				// Post-process the compiled output:
				// 1. Add .js extensions to imports
				let processedContent = content.replace(
					/from\s+(['"])(\.\.?\/[^'"]+)(\1)/g,
					(match, quote, path) => {
						const rewritten = rewriteRelativeJsSpecifier(
							target,
							path,
							outputFiles,
							// The output mirrors the source from rootDir.
							dirname(
								resolve(process.cwd(), relative(outDir, target))
							)
						);
						if (rewritten !== path) {
							return `from ${quote}${rewritten}${quote}`;
						}

						return match;
					}
				);

				// 2. Fix Angular ɵɵdom* functions to standard ɵɵ* functions
				processedContent = processedContent
					.replace(/ɵɵdomElementStart/g, 'ɵɵelementStart')
					.replace(/ɵɵdomElementEnd/g, 'ɵɵelementEnd')
					.replace(/ɵɵdomElement\(/g, 'ɵɵelement(')
					.replace(/ɵɵdomProperty/g, 'ɵɵproperty')
					.replace(/ɵɵdomListener/g, 'ɵɵlistener');

				// 3. Fix InjectFlags -> InternalInjectFlags (Angular 21+ compatibility)
				// Replace in import statements
				processedContent = processedContent.replace(
					/import\s*{\s*([^}]*)\bInjectFlags\b([^}]*)\s*}\s*from\s*['"]@angular\/core['"]/g,
					(match, before, after) => {
						const cleaned = (before + after)
							.replace(/,\s*,/g, ',')
							.replace(/^\s*,\s*/, '')
							.replace(/,\s*$/, '');

						return cleaned
							? `import { ${cleaned}, InternalInjectFlags } from '@angular/core'`
							: `import { InternalInjectFlags } from '@angular/core'`;
					}
				);
				// Replace usage of InjectFlags
				processedContent = processedContent.replace(
					/\b(?<!Internal)InjectFlags\b/g,
					'InternalInjectFlags'
				);
				processedContent +=
					islandMetadataByOutputPath.get(resolve(target)) ?? '';
				processedContent = downlevelAsyncForZone(
					processedContent,
					target
				);

				return { content: processedContent, target };
			});
		}
	);

	await traceAngularPhase(
		'aot/write-output',
		() =>
			Promise.all(
				entries.map(async ({ target, content }) => {
					await fs.mkdir(dirname(target), { recursive: true });
					await writeTextFileAtomically(target, content);
				})
			),
		{ outputs: entries.length }
	);

	await traceAngularPhase(
		'aot/cache-store',
		() =>
			writeAotCache(
				cacheKey,
				programFiles,
				transformedSources,
				entries.map(({ content, target }) => ({
					content,
					path: relative(outDir, target)
				}))
			),
		{ files: programFiles.size, outputs: entries.length }
	);

	return traceAngularPhase(
		'aot/collect-output-paths',
		() => entries.map(({ target }) => target),
		{ outputs: entries.length }
	);
};

// Module-level cache: source content hash → compiled output path.
// Skips re-transpilation of unchanged files during HMR, preventing
// bun --hot from re-evaluating the growing module graph on each change.
const jitContentCache = new Map<string, string>();

/* Drop the content-hash entry for a single file so the next
 * `compileAngularFileJIT` call re-writes it even if the source
 * .ts hasn't changed. Used by the HMR disk-refresh path when an
 * inlined resource (template/style) changed underneath a stable
 * component .ts — the cache would otherwise short-circuit the
 * rewrite and leave a stale on-disk component.
 *
 * Preferred over passing a `cacheBuster` to compileAngularFileJIT
 * for that case, because cacheBuster has a *second* effect —
 * appending `?t=…` to every import specifier in the emitted
 * file — that wedges any later bundle pass that doesn't know
 * the cacheBuster value (Bun.build can't resolve
 * `../components/Foo.js?t=…`). */
export const invalidateAngularJitCache = (filePath: string) => {
	jitContentCache.delete(resolve(filePath));
};

// Angular HMR Optimization — Cache the wrapper output (server file content
// + index file content) so we can skip re-reading, rewriting, and index
// generation when only transpilation changed but the wrapper output is identical.
const wrapperOutputCache = new Map<
	string,
	{ serverHash: string; indexHash: string }
>();

const escapeTemplateContent = (content: string) =>
	content
		.replace(/\\/g, '\\\\')
		.replace(/`/g, '\\`')
		.replace(/\$\{/g, '\\${');

/** Find the next templateUrl/styleUrl/styleUrls property reference in `source`
 *  whose line is not commented out with a leading `//`. Returns the match data
 *  in the same shape RegExp.exec produces, or null if none. Catches the most
 *  common case where users prefix the line with `//` to disable inlining
 *  (otherwise our regex-based replacement would inline the template inside the
 *  comment and the rest of the HTML would leak into source). */
const findUncommentedMatch = (source: string, pattern: RegExp) => {
	const matcher = new RegExp(
		pattern.source,
		pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
	);
	let match: RegExpExecArray | null;
	while ((match = matcher.exec(source)) !== null) {
		const lineStart = source.lastIndexOf('\n', match.index - 1) + 1;
		const beforeMatch = source.slice(lineStart, match.index);
		if (!/^\s*\/\//.test(beforeMatch)) return match;
	}

	return null;
};

const resolveAngularDeferImportSpecifier = () => {
	const sourceEntry = resolve(
		import.meta.dir,
		'../angular/components/index.ts'
	);
	if (existsSync(sourceEntry)) {
		return sourceEntry.replace(/\\/g, '/');
	}

	return '@absolutejs/absolute/angular/components';
};

const ensureDeferSlotImport = (
	source: string,
	importSpecifier = '@absolutejs/absolute/angular/components'
) => {
	if (source.includes('DeferSlotComponent')) return source;
	const resolvedImportSpecifier = JSON.stringify(importSpecifier);
	const importLine = `import { DeferErrorTemplateDirective, DeferFallbackTemplateDirective, DeferResolvedTemplateDirective, DeferSlotComponent } from ${resolvedImportSpecifier};\n`;
	const lastImportMatch = [...source.matchAll(/^import[\s\S]*?;$/gm)].pop();
	if (!lastImportMatch || lastImportMatch.index === undefined) {
		return importLine + source;
	}
	const insertAt = lastImportMatch.index + lastImportMatch[0].length;

	return `${source.slice(0, insertAt)}\n${importLine}${source.slice(insertAt)}`;
};

const ensureComponentImportsHasDeferSlot = (source: string) => {
	const importListMatch = source.match(/imports\s*:\s*\[([\s\S]*?)\]/);
	if (importListMatch) {
		if (
			/\bDeferSlotComponent\b/.test(importListMatch[1] ?? '') &&
			/\bDeferResolvedTemplateDirective\b/.test(
				importListMatch[1] ?? ''
			) &&
			/\bDeferFallbackTemplateDirective\b/.test(
				importListMatch[1] ?? ''
			) &&
			/\bDeferErrorTemplateDirective\b/.test(importListMatch[1] ?? '')
		) {
			return source;
		}

		return source.replace(
			/imports\s*:\s*\[([\s\S]*?)\]/,
			(match, importsContent: string) => {
				const trimmed = importsContent.trim();
				const entries = trimmed
					.split(',')
					.map((entry) => entry.trim())
					.filter(Boolean);
				for (const requiredImport of [
					'DeferSlotComponent',
					'DeferResolvedTemplateDirective',
					'DeferFallbackTemplateDirective',
					'DeferErrorTemplateDirective'
				]) {
					if (!entries.includes(requiredImport))
						entries.push(requiredImport);
				}
				const nextContent = entries.join(', ');

				return `imports: [${nextContent}]`;
			}
		);
	}

	return source.replace(
		/@Component\(\s*{/,
		'@Component({\n\timports: [DeferSlotComponent, DeferResolvedTemplateDirective, DeferFallbackTemplateDirective, DeferErrorTemplateDirective],'
	);
};

const escapeTemplateLiteralValue = (value: string) =>
	value.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');

const skipInterpolatedExpression = (value: string, start: number) => {
	const cursor = start + 2;
	while (cursor < value.length - 1) {
		const end = value.indexOf('}}', cursor);
		if (end < 0) {
			return value.length;
		}

		return end + 2;
	}

	return value.length;
};

/* The next piece of a template literal, from `cursor`: the text up to
 * the next `{{ … }}` and the expression inside it, or the rest of the
 * string when there is no further interpolation or the one found is not
 * followed by anything. `cursor` comes back as where to go on from. */
const nextResolverTemplatePart = (value: string, cursor: number) => {
	const interpolationStart = value.indexOf('{{', cursor);
	if (interpolationStart < 0)
		return {
			cursor: value.length,
			parts: [escapeTemplateLiteralValue(value.slice(cursor))]
		};

	const before = escapeTemplateLiteralValue(
		value.slice(cursor, interpolationStart)
	);
	const nextCursor = skipInterpolatedExpression(value, interpolationStart);
	if (nextCursor >= value.length)
		return {
			cursor: value.length,
			parts: [
				before,
				escapeTemplateLiteralValue(value.slice(interpolationStart))
			]
		};

	const rawExpression = value
		.slice(interpolationStart + 2, nextCursor - 2)
		.trim();
	const expression = rawExpression.length === 0 ? "''" : rawExpression;
	const expressionLiteral = JSON.stringify(expression);

	// The payload `html` is only measured (size limit + slot metrics),
	// never inserted, but escape each interpolated value the way Angular
	// escapes {{ }} text so the string is never live markup.
	return {
		cursor: nextCursor,
		parts: [
			before,
			`\${this.__absoluteDeferEscapeHtml(this.__absoluteDeferResolveTemplateExpression(${expressionLiteral}))}`
		]
	};
};

const buildResolverTemplateLiteral = (value: string) => {
	const parts: string[] = [];
	let cursor = 0;

	while (cursor < value.length) {
		const next = nextResolverTemplatePart(value, cursor);
		parts.push(...next.parts);
		({ cursor } = next);
	}

	return parts.join('');
};

const buildDeferSlotTemplateResolver = () =>
	'\t__absoluteDeferTemplateExpressionCache = new Map<string, string>();\n' +
	'\t__absoluteDeferResolveTemplateExpression(expression: string) {\n' +
	'\t\tconst cached = this.__absoluteDeferTemplateExpressionCache.get(expression);\n' +
	'\t\tif (cached !== undefined) return cached;\n' +
	'\n' +
	'\t\tconst scope = new Proxy(this, {\n' +
	'\t\t\tget: (_target, property) => {\n' +
	'\t\t\t\tconst value = (this as Record<PropertyKey, unknown>)[property];\n' +
	'\t\t\t\treturn typeof value === "function" ? value.bind(this) : value;\n' +
	'\t\t\t}\n' +
	'\t\t});\n' +
	"\t\tlet value = '';\n" +
	'\t\ttry {\n' +
	'\t\t\tconst evaluate = new Function(\n' +
	"\t\t\t\t'scope',\n" +
	'\t\t\t\t"with (scope) { return (" + expression + "); }"\n' +
	'\t\t\t);\n' +
	'\n' +
	'\t\t\tconst resolvedValue = evaluate(scope);\n' +
	"\t\t\tvalue = resolvedValue == null ? '' : String(resolvedValue);\n" +
	'\t\t} catch (_error) {\n' +
	"\t\t\tvalue = '';\n" +
	'\t\t}\n' +
	'\t\tthis.__absoluteDeferTemplateExpressionCache.set(expression, value);\n' +
	'\t\treturn value;\n' +
	'\t}\n\n' +
	'\t__absoluteDeferEscapeHtml(value: string) {\n' +
	"\t\treturn value.replace(/[&<>\"']/g, (char) => char === '&' ? '&amp;' : char === '<' ? '&lt;' : char === '>' ? '&gt;' : char === '\"' ? '&quot;' : '&#39;');\n" +
	'\t}\n\n';

const buildDeferSlotFields = (slots: LoweredAngularDeferSlot[]) =>
	[
		buildDeferSlotTemplateResolver(),
		...slots.map((slot, index) => {
			const htmlField = `\t__absoluteDeferHtml${index} = () => \`${buildResolverTemplateLiteral(slot.resolvedHtml)}\`;\n`;
			const dataField =
				slot.resolvedBindings.length > 0
					? `\t__absoluteDeferData${index} = () => ({\n${slot.resolvedBindings
							.map(
								(binding) =>
									`\t\t"${binding.key}": this.__absoluteDeferResolveTemplateExpression(${JSON.stringify(binding.expression)})`
							)
							.join(',\n')}\n\t});\n`
					: `\t__absoluteDeferData${index} = () => ({});\n`;

			return (
				`${
					htmlField + dataField
				}\t__absoluteDeferResolvePayload${index} = () => new Promise<any>((resolve) => {\n` +
				`\t\tsetTimeout(() => resolve({ kind: 'angular-defer', state: 'resolved', html: this.__absoluteDeferHtml${index}(), data: this.__absoluteDeferData${index}() }), ${slot.delayMs});\n` +
				`\t});\n`
			);
		})
	].join('\n');

/* `@defer (hydrate never)` blocks come out of lowering wrapped in
 * `<absolute-region>` (lowerDeferSyntax.ts); the component that renders
 * it has to be in the page component's imports. */
const REGION_COMPONENT = 'HydrateRegionComponent';

const ensureRegionComponent = (source: string, importSpecifier: string) => {
	if (
		!source.includes('<absolute-region>') ||
		source.includes(REGION_COMPONENT)
	)
		return source;
	const importLine = `import { ${REGION_COMPONENT} } from ${JSON.stringify(importSpecifier)};\n`;
	const lastImportMatch = [...source.matchAll(/^import[\s\S]*?;$/gm)].pop();
	const withImport =
		!lastImportMatch || lastImportMatch.index === undefined
			? importLine + source
			: `${source.slice(0, lastImportMatch.index + lastImportMatch[0].length)}\n${importLine}${source.slice(lastImportMatch.index + lastImportMatch[0].length)}`;
	if (/imports\s*:\s*\[/.test(withImport))
		return withImport.replace(
			/imports\s*:\s*\[/,
			(match) => `${match}${REGION_COMPONENT}, `
		);

	return withImport.replace(
		/@Component\(\s*{/,
		`@Component({\n\timports: [${REGION_COMPONENT}],`
	);
};

const injectDeferSlotFields = (
	source: string,
	slots: LoweredAngularDeferSlot[],
	importSpecifier = '@absolutejs/absolute/angular'
) => {
	const withRegions = ensureRegionComponent(source, importSpecifier);
	if (slots.length === 0) return withRegions;
	let rewritten = ensureDeferSlotImport(withRegions, importSpecifier);
	rewritten = ensureComponentImportsHasDeferSlot(rewritten);
	const fields = buildDeferSlotFields(slots);

	return rewritten.replace(
		/export(?:\s+default)?\s+class\s+([A-Za-z_$][\w$]*)\s*{/,
		(match) => `${match}\n${fields}\n`
	);
};

const readAndEscapeFile = async (
	filePath: string,
	stylePreprocessors?: StylePreprocessorConfig
) => {
	if (!existsSync(filePath)) {
		throw new Error(
			`Unable to inline Angular style resource: file not found at ${filePath}`
		);
	}
	const content = await compileStyleFileIfNeeded(
		filePath,
		stylePreprocessors
	);

	return escapeTemplateContent(content);
};

const inlineTemplateAndLowerDefer = async (
	source: string,
	fileDir: string,
	filePath?: string
) => {
	const templateUrlMatch = findUncommentedMatch(
		source,
		/templateUrl\s*:\s*['"]([^'"]+)['"]/
	);
	if (templateUrlMatch?.[1]) {
		const templatePath = join(fileDir, templateUrlMatch[1]);
		if (!existsSync(templatePath)) {
			throw new Error(
				`Unable to inline Angular templateUrl "${templateUrlMatch[1]}": file not found at ${templatePath}`
			);
		}
		const templateRaw = await fs.readFile(templatePath, 'utf-8');
		const lowered = lowerAngularDeferSyntax(templateRaw, { filePath });
		const escaped = escapeTemplateContent(lowered.template);
		const replacedSource = `${source.slice(
			0,
			templateUrlMatch.index
		)}template: \`${escaped}\`${source.slice(
			templateUrlMatch.index + templateUrlMatch[0].length
		)}`;

		return {
			deferSlots: lowered.slots,
			source: injectDeferSlotFields(
				replacedSource,
				lowered.slots,
				resolveAngularDeferImportSpecifier()
			)
		};
	}

	const inlineTemplateMatch = findUncommentedMatch(
		source,
		/template\s*:\s*(`([\s\S]*?)`|'([^']*)'|"([^"]*)")/
	);
	if (!inlineTemplateMatch) {
		const deferSlots: LoweredAngularDeferSlot[] = [];

		return { deferSlots, source };
	}
	const templateRaw =
		inlineTemplateMatch[2] ??
		inlineTemplateMatch[3] ??
		inlineTemplateMatch[4] ??
		'';
	const lowered = lowerAngularDeferSyntax(templateRaw, { filePath });
	if (lowered.slots.length === 0 && lowered.template === templateRaw) {
		return { deferSlots: lowered.slots, source };
	}
	const escaped = escapeTemplateContent(lowered.template);
	const replacedSource = `${source.slice(
		0,
		inlineTemplateMatch.index
	)}template: \`${escaped}\`${source.slice(
		inlineTemplateMatch.index + inlineTemplateMatch[0].length
	)}`;

	return {
		deferSlots: lowered.slots,
		source: injectDeferSlotFields(
			replacedSource,
			lowered.slots,
			resolveAngularDeferImportSpecifier()
		)
	};
};

const inlineTemplateAndLowerDeferSync = (
	source: string,
	fileDir: string,
	filePath?: string
) => {
	const templateUrlMatch = findUncommentedMatch(
		source,
		/templateUrl\s*:\s*['"]([^'"]+)['"]/
	);
	if (templateUrlMatch?.[1]) {
		const templatePath = join(fileDir, templateUrlMatch[1]);
		if (!existsSync(templatePath)) {
			throw new Error(
				`Unable to inline Angular templateUrl "${templateUrlMatch[1]}": file not found at ${templatePath}`
			);
		}
		const templateRaw = readFileSync(templatePath, 'utf-8');
		const lowered = lowerAngularDeferSyntax(templateRaw, { filePath });
		const escaped = escapeTemplateContent(lowered.template);
		const replacedSource = `${source.slice(
			0,
			templateUrlMatch.index
		)}template: \`${escaped}\`${source.slice(
			templateUrlMatch.index + templateUrlMatch[0].length
		)}`;

		return {
			deferSlots: lowered.slots,
			source: injectDeferSlotFields(
				replacedSource,
				lowered.slots,
				resolveAngularDeferImportSpecifier()
			)
		};
	}

	const inlineTemplateMatch = findUncommentedMatch(
		source,
		/template\s*:\s*(`([\s\S]*?)`|'([^']*)'|"([^"]*)")/
	);
	if (!inlineTemplateMatch) {
		const deferSlots: LoweredAngularDeferSlot[] = [];

		return { deferSlots, source };
	}
	const templateRaw =
		inlineTemplateMatch[2] ??
		inlineTemplateMatch[3] ??
		inlineTemplateMatch[4] ??
		'';
	const lowered = lowerAngularDeferSyntax(templateRaw, { filePath });
	if (lowered.slots.length === 0 && lowered.template === templateRaw) {
		return { deferSlots: lowered.slots, source };
	}
	const escaped = escapeTemplateContent(lowered.template);
	const replacedSource = `${source.slice(
		0,
		inlineTemplateMatch.index
	)}template: \`${escaped}\`${source.slice(
		inlineTemplateMatch.index + inlineTemplateMatch[0].length
	)}`;

	return {
		deferSlots: lowered.slots,
		source: injectDeferSlotFields(
			replacedSource,
			lowered.slots,
			resolveAngularDeferImportSpecifier()
		)
	};
};

const inlineStyleUrls = async (
	source: string,
	fileDir: string,
	stylePreprocessors?: StylePreprocessorConfig
) => {
	const styleUrlsMatch = findUncommentedMatch(
		source,
		/styleUrls\s*:\s*\[([^\]]+)\]/
	);
	if (!styleUrlsMatch?.[1]) return source;

	const urlMatches = styleUrlsMatch[1].match(/['"]([^'"]+)['"]/g);
	if (!urlMatches) return source;

	const stylePromises = urlMatches.map((urlMatch) => {
		const styleUrl = urlMatch.replace(/['"]/g, '');

		return readAndEscapeFile(join(fileDir, styleUrl), stylePreprocessors);
	});
	const results = await Promise.all(stylePromises);
	const inlinedStyles = results
		.filter(Boolean)
		.map((escaped) => `\`${escaped}\``);
	if (inlinedStyles.length === 0) return source;

	return `${source.slice(
		0,
		styleUrlsMatch.index
	)}styles: [${inlinedStyles.join(', ')}]${source.slice(
		styleUrlsMatch.index + styleUrlsMatch[0].length
	)}`;
};

const inlineSingleStyleUrl = async (
	source: string,
	fileDir: string,
	stylePreprocessors?: StylePreprocessorConfig
) => {
	const styleUrlMatch = findUncommentedMatch(
		source,
		/styleUrl\s*:\s*['"]([^'"]+)['"]/
	);
	if (!styleUrlMatch?.[1]) return source;

	const escaped = await readAndEscapeFile(
		join(fileDir, styleUrlMatch[1]),
		stylePreprocessors
	);
	if (!escaped) return source;

	return `${source.slice(
		0,
		styleUrlMatch.index
	)}styles: [\`${escaped}\`]${source.slice(
		styleUrlMatch.index + styleUrlMatch[0].length
	)}`;
};

/** Inline templateUrl and styleUrls/styleUrl from external files */
const inlineResources = async (
	source: string,
	fileDir: string,
	stylePreprocessors?: StylePreprocessorConfig,
	filePath?: string
) => {
	const inlinedTemplate = await inlineTemplateAndLowerDefer(
		source,
		fileDir,
		filePath
	);
	let result = inlinedTemplate.source;
	result = await inlineStyleUrls(result, fileDir, stylePreprocessors);
	result = await inlineSingleStyleUrl(result, fileDir, stylePreprocessors);

	return {
		deferSlots: inlinedTemplate.deferSlots,
		source: result
	};
};

const CLASS_KEYWORD = 'class';

const isIdentifierChar = (char: string | undefined) =>
	char !== undefined && /[A-Za-z0-9_$]/.test(char);

/** Index just past the string/template literal that opens at `start`. */
const skipStringLiteral = (source: string, start: number) => {
	const quote = source[start];
	let index = start + 1;
	while (index < source.length) {
		const char = source[index];
		if (char === quote) return index + 1;
		// An escaped character is skipped with its backslash.
		index += char === '\\' ? 2 : 1;
	}

	return index;
};

/** From the decorator at `start`, scan past stacked decorators (skipping
 *  balanced brackets and strings in their argument lists) to the top-level
 *  `class` keyword they apply to. Returns its index, or -1 if not found. */
const findDecoratedClassKeyword = (source: string, start: number) => {
	let index = start;
	let depth = 0;
	while (index < source.length) {
		const char = source[index];
		const opensString = char === '"' || char === "'" || char === '`';
		if (opensString) index = skipStringLiteral(source, index);
		if (opensString) continue;
		const isOpen = char === '(' || char === '[' || char === '{';
		const isClose = char === ')' || char === ']' || char === '}';
		const atClass =
			depth === 0 &&
			source.startsWith(CLASS_KEYWORD, index) &&
			!isIdentifierChar(source[index - 1]) &&
			!isIdentifierChar(source[index + CLASS_KEYWORD.length]);
		if (atClass) return index;
		if (isOpen) depth += 1;
		else if (isClose) depth -= 1;
		index += 1;
	}

	return -1;
};

/** Bun's transpiler rejects the `export @Decorator class X {}` form with
 *  "Unexpected @", though TypeScript accepts it — and it DOES accept the
 *  equivalent `@Decorator export class X {}`. Rewrite the former to the latter
 *  so legacy-decorator classes exported this way (common for Angular page
 *  components) compile. Matches only a real `export` keyword followed by a
 *  decorator; decorator argument lists are balanced-scanned so braces, parens
 *  and strings inside them never break the rewrite. */
const hoistExportPastDecorators = (source: string) => {
	const exportBeforeDecorator = /\bexport\s+(?=@)/g;
	let result = '';
	let lastIndex = 0;
	for (
		let match = exportBeforeDecorator.exec(source);
		match !== null;
		match = exportBeforeDecorator.exec(source)
	) {
		const decoratorStart = match.index + match[0].length;
		const classIndex = findDecoratedClassKeyword(source, decoratorStart);
		if (classIndex === -1) continue;
		result += source.slice(lastIndex, match.index);
		result += source.slice(decoratorStart, classIndex);
		result += `export ${CLASS_KEYWORD}`;
		lastIndex = classIndex + CLASS_KEYWORD.length;
		exportBeforeDecorator.lastIndex = lastIndex;
	}
	result += source.slice(lastIndex);

	return result;
};

/** Angular HMR Runtime Layer (Level 3) — JIT-mode compilation for dev/HMR builds.
 *  Uses ts.transpileModule() instead of Angular AOT performCompilation().
 *  Inlines templateUrl → template and styleUrls → styles from disk.
 *  Recursively transpiles all local imports so Bun's bundler can resolve them.
 *
 *  Re-measured on this repository, because the numbers this comment used
 *  to quote ("~50-100ms for a tree of ~10 files vs ~500-700ms for AOT")
 *  were wrong in both directions once the AOT cache landed in beta.323.
 *  Per EDIT — one file changed, which is what a dev tick does:
 *
 *    tree size      AOT        JIT
 *    5 components   515 ms     1 ms
 *    25 components  637 ms     3 ms
 *    50 components  743 ms     4 ms
 *
 *  Unchanged, with the cache warm, AOT is 43-59 ms; cold it is 1.1-1.4 s.
 *  The warm number is the one that misleads: dev never re-compiles an
 *  UNCHANGED tree, and the moment a file changes the cache cannot help,
 *  because AOT has no per-file path — it compiles a PROGRAM.
 *
 *  That is the real reason for the split, and it is not only speed: the
 *  per-component HMR path (`compileAngularFileJIT`, 8-56 ms of server
 *  work plus 5-13 ms to apply in the browser) exists because a single
 *  file can be compiled on its own. AOT cannot do that, so adopting it
 *  in dev would cost the tier-0 remount path as well as the time.
 *
 *  The cost of the split is that a bug can live in one compiler and not
 *  the other. tests/unit/angular/jitAotParity.test.ts is that seam. */
/* Matches the sentinel-bracketed providers block that `compileAngular`'s
 * injection step appends to page server outputs. Non-global on purpose —
 * a shared global regex is stateful across `exec` calls. */
const PROVIDERS_INJECTION_BLOCK_RE =
	/\n\/\* __ABS_PROVIDERS_INJECTION_START \*\/[\s\S]*?\/\* __ABS_PROVIDERS_INJECTION_END \*\/\n?/;

const readPreservedInjection = async (targetPath: string) => {
	try {
		const existing = await fs.readFile(targetPath, 'utf-8');

		return PROVIDERS_INJECTION_BLOCK_RE.exec(existing)?.[0] ?? '';
	} catch {
		return '';
	}
};

export const compileAngularFileJIT = async (
	inputPath: string,
	outDir: string,
	rootDir?: string,
	stylePreprocessors?: StylePreprocessorConfig,
	cacheBuster?: string
) => {
	const entryPath = resolve(inputPath);
	const allOutputs: string[] = [];
	const visited = new Set<string>();
	const baseDir = resolve(rootDir ?? process.cwd());
	let usesLegacyAnimations = false;

	const transpileAngularSource = createAngularJitTranspiler(
		JSON.stringify({
			compilerOptions: {
				emitDecoratorMetadata: true,
				experimentalDecorators: true
			}
		})
	);
	const tsconfigAliases = readTsconfigPathAliases();

	const resolveJitSourceFile = (candidate: string) => {
		const candidates = candidate.match(/\.(?:[cm]?[tj]sx?|json|mdx)$/)
			? [candidate]
			: [
					`${candidate}.ts`,
					`${candidate}.tsx`,
					`${candidate}.js`,
					`${candidate}.jsx`,
					`${candidate}.json`,
					join(candidate, 'index.ts'),
					join(candidate, 'index.tsx'),
					join(candidate, 'index.js'),
					join(candidate, 'index.jsx')
				];

		return candidates.find((file) => existsSync(file));
	};

	const resolveLocalImport = (specifier: string, fromDir: string) => {
		if (specifier.startsWith('.') || specifier.startsWith('/')) {
			return resolveJitSourceFile(resolve(fromDir, specifier));
		}

		const aliased = matchTsconfigAlias(
			specifier,
			tsconfigAliases.aliases,
			tsconfigAliases.baseUrl,
			resolveJitSourceFile
		);
		if (aliased) return aliased;

		try {
			const resolved = Bun.resolveSync(specifier, fromDir);
			if (normalizePath(resolved).includes('/node_modules/'))
				return undefined;
			const absolute = resolve(resolved);
			if (!absolute.startsWith(baseDir)) return undefined;

			return resolveJitSourceFile(absolute);
		} catch {
			return undefined;
		}
	};

	const toOutputPath = (sourcePath: string) => {
		const inputDir = dirname(sourcePath);
		// `.ts/.tsx/.js/.jsx` → `.js`. `.json` is preserved
		// (the angular generated tree mirrors the source layout for
		// JSON imports so `import x from './x.json'` resolves).
		const fileBase = basename(sourcePath)
			.replace(/\.[cm]?[tj]sx?$/, '.js')
			.replace(/\.mdx$/, '.mdx.js');

		// In-place output when the source already lives under `outDir`.
		// Defensive — none of the current entrypoints feed a file from
		// inside the generated tree through `compileAngularFileJIT`, but
		// the default `baseDir + relativeDir` math would double-nest
		// the path if any future caller did, so handle it here.
		if (inputDir === outDir || inputDir.startsWith(`${outDir}${sep}`)) {
			return join(inputDir, fileBase);
		}

		const relativeDir = inputDir.startsWith(baseDir)
			? inputDir.substring(baseDir.length + 1)
			: inputDir;

		return join(outDir, relativeDir, fileBase);
	};

	const withCacheBuster = (specifier: string) => {
		if (!cacheBuster) return specifier;

		return specifier.includes('?')
			? `${specifier}&t=${cacheBuster}`
			: `${specifier}?t=${cacheBuster}`;
	};

	const transpileAndRewrite = (
		sourceCode: string,
		relativeDir: string,
		actualPath: string,
		importRewrites: Map<string, string>
	) => {
		const transpiled = transpileAngularSource(
			hoistExportPastDecorators(sourceCode)
		);
		let processedContent = downlevelAsyncForZone(
			transpiled.code,
			actualPath
		);
		// The zone downlevel re-emits the file, so the transpiler's map no
		// longer describes it; such a file keeps its unmapped output.
		const map =
			processedContent === transpiled.code ? transpiled.map : null;
		const outputPath = toOutputPath(actualPath);
		const rewriteBareImport = (
			prefix: string,
			specifier: string,
			suffix: string
		) => {
			const rewritten = importRewrites.get(specifier);
			if (rewritten) {
				return `${prefix}${withCacheBuster(rewritten)}${suffix}`;
			}
			if (specifier.startsWith('.') || specifier.startsWith('/')) {
				return `${prefix}${specifier}${suffix}`;
			}

			return `${prefix}${specifier}${suffix}`;
		};

		processedContent = processedContent.replace(
			/(from\s+['"])([^'"]+)(['"])/g,
			(_, prefix, specifier, suffix) =>
				rewriteBareImport(prefix, specifier, suffix)
		);
		processedContent = processedContent.replace(
			/(import\s+['"])([^'"]+)(['"])/g,
			(_, prefix, specifier, suffix) =>
				rewriteBareImport(prefix, specifier, suffix)
		);
		processedContent = processedContent.replace(
			/(import\(\s*['"])([^'"]+)(['"]\s*\))/g,
			(_, prefix, specifier, suffix) =>
				rewriteBareImport(prefix, specifier, suffix)
		);

		processedContent = processedContent.replace(
			/from\s+(['"])(\.\.?\/[^'"]+)(\1)/g,
			(match, quote, path) => {
				const rewritten = rewriteRelativeJsSpecifier(
					outputPath,
					path,
					undefined,
					dirname(actualPath)
				);
				if (rewritten !== path) {
					return `from ${quote}${rewritten}${quote}`;
				}

				return match;
			}
		);

		const relDepth =
			relativeDir === '' || relativeDir === '.'
				? 0
				: relativeDir.split('/').length;
		processedContent = processedContent.replace(
			/(from\s+['"])(\.\.\/(?:\.\.\/)*)/g,
			(_, prefix, dots) => {
				const upCount = dots.split('/').length - 1;
				if (upCount <= relDepth) return `${prefix}${dots}`;

				return `${prefix}../${dots}`;
			}
		);
		if (resolve(actualPath) === entryPath) {
			processedContent += buildIslandMetadataExports(sourceCode);
		}

		return { code: processedContent, map };
	};

	/** Transpile a single .ts file and recursively process its local imports */
	const transpileFile = async (filePath: string) => {
		const resolved = resolve(filePath);
		if (visited.has(resolved)) return;
		visited.add(resolved);

		// JSON files: copy to the generated tree unchanged so a
		// consumer's `import x from './x.json'` can resolve relative
		// to its compiled `.js` location at SSR / module-server time.
		// No imports inside JSON, so no recursion.
		if (resolved.endsWith('.json') && existsSync(resolved)) {
			const inputDir = dirname(resolved);
			const relativeDir = inputDir.startsWith(baseDir)
				? inputDir.substring(baseDir.length + 1)
				: inputDir;
			const targetDir = join(outDir, relativeDir);
			const targetPath = join(targetDir, basename(resolved));
			await fs.mkdir(targetDir, { recursive: true });
			await fs.copyFile(resolved, targetPath);
			allOutputs.push(targetPath);

			return;
		}

		// Only transpile .ts files that exist. An `.mdx` file is the
		// component it is written as, under its AOT name (`<file>.mdx.ts`).
		const mdx = resolved.endsWith('.mdx');
		let actualPath = resolved;
		if (!actualPath.endsWith('.ts')) actualPath += '.ts';
		if (!existsSync(mdx ? resolved : actualPath)) return;

		const diskSource = mdx
			? await mdxSource(
					resolved,
					await fs.readFile(resolved, 'utf-8'),
					'angular'
				)
			: await fs.readFile(actualPath, 'utf-8');

		// Angular HMR Runtime Layer (Level 3) — Inline templateUrl and styleUrls
		// This resolves external resources at transpile time so Angular JIT
		// doesn't try to fetch them via HTTP (which fails on the server)
		const inlined = await inlineResources(
			diskSource,
			dirname(actualPath),
			stylePreprocessors,
			actualPath
		);
		let sourceCode = inlineTemplateAndLowerDeferSync(
			inlined.source,
			dirname(actualPath),
			actualPath
		).source;
		// The router's pages load when first shown, as in the AOT build
		// (angular/splitRoutePages.ts).
		sourceCode =
			splitAngularRoutePages(sourceCode, actualPath) ?? sourceCode;
		// A layout's islands, keyed to persist as in the AOT build.
		sourceCode = withLayoutIslandPersist(sourceCode, actualPath, 'angular');
		/* A file route's layouts, as in the AOT build. Nothing has to
		 * visit the layouts here: the import scan below reads the source
		 * AFTER this transform, so the injected import is followed like
		 * any other — which is why dev needed its own call rather than
		 * one shared place, and why the two can drift. The build test
		 * asserts the wrap through BOTH servers for that reason. */
		const layoutPaths = fileRouteFor(actualPath)?.layouts ?? [];
		if (layoutPaths.length > 0)
			sourceCode = await wrapRouteLayouts(
				sourceCode,
				actualPath,
				layoutPaths,
				undefined
			);

		// Compute output path preserving directory structure. `toOutputPath`
		// is the single source of truth — it handles the in-place branch
		// for inputs already under `outDir`. Derive `targetDir` and
		// `relativeDir` from the resolved `targetPath` so the rewrite math
		// below stays consistent with where the file actually lands.
		const inputDir = dirname(actualPath);
		const targetPath = toOutputPath(actualPath);
		const targetDir = dirname(targetPath);
		const relativeDir = relative(outDir, targetDir).replace(/\\/g, '/');

		// Find all relative imports to process recursively (needed
		// even when skipping transpilation for cache-hit files).
		// Catches: import/export ... from './x', export * from './x',
		// import './x' (side-effect), and dynamic import('./x').
		const localImports: string[] = [];
		const importRewrites = new Map<string, string>();
		const fromRegex =
			/(?:from|import)\s+['"]([^'".][^'"]*|\.\.?\/[^'"]+)['"]/g;
		const dynamicImportRegex =
			/import\(\s*['"]([^'".][^'"]*|\.\.?\/[^'"]+)['"]\s*\)/g;
		let importMatch;
		while ((importMatch = fromRegex.exec(sourceCode)) !== null) {
			if (importMatch[1]) localImports.push(importMatch[1]);
		}
		while ((importMatch = dynamicImportRegex.exec(sourceCode)) !== null) {
			if (importMatch[1]) localImports.push(importMatch[1]);
		}
		if (localImports.includes('@angular/animations')) {
			usesLegacyAnimations = true;
		}
		const localImportPaths = localImports
			.map((specifier) => {
				const importedSource = resolveLocalImport(specifier, inputDir);
				if (!importedSource) return null;
				// `x.mdx.js` keeps its `.js`: without it the import names
				// the `.mdx` file again.
				const relativeOutput = relative(
					targetDir,
					toOutputPath(importedSource)
				).replace(/\\/g, '/');
				const relativeImport = importedSource.endsWith('.mdx')
					? relativeOutput
					: relativeOutput.replace(/\.js$/, '');
				const relativeRewrite = relativeImport.startsWith('.')
					? relativeImport
					: `./${relativeImport}`;
				importRewrites.set(specifier, relativeRewrite);

				return importedSource;
			})
			.filter((path): path is string => Boolean(path));

		// Skip transpilation if source content hasn't changed — the
		// compiled output on disk is already up-to-date. This avoids
		// unnecessary disk writes that trigger bun --hot re-evaluation
		// and cause progressively slower compile times.
		//
		// `cacheBuster` only forces rewrite of the *entry* file, not
		// recursively-traversed imports. The HMR disk-refresh path
		// uses it when an HTML/CSS resource changed without a TS edit
		// (so the TS hash is stale on the inlined-template view); we
		// don't want it to invalidate the whole import graph too.
		const isEntry = resolve(actualPath) === resolve(entryPath);
		const contentHash = Bun.hash(sourceCode).toString(BASE_36_RADIX);
		const cacheKey = actualPath;
		const shouldWriteFile =
			cacheBuster && isEntry
				? true
				: jitContentCache.get(cacheKey) !== contentHash ||
					!existsSync(targetPath);
		if (shouldWriteFile) {
			const transpiled = transpileAndRewrite(
				// Signal inputs, models, outputs and queries, made
				// visible to JIT (build/angularSignalJit.ts).
				await addAngularSignalMetadata(actualPath, sourceCode),
				relativeDir,
				actualPath,
				importRewrites
			);
			// On a Bun whose transpiler returns a source map, the
			// intermediate carries one naming this `.ts`, so a server
			// stack frame points at the line the developer wrote. On any
			// other Bun there is no map and the frame names the on-disk
			// intermediate under `.absolutejs/generated/angular/...`, as
			// it always has. See ./angularJitSourcemap.ts.
			const processedContent = withAngularJitSourcemap({
				...transpiled,
				diskSource,
				sourcePath: actualPath,
				targetPath,
				transformInput: hoistExportPastDecorators(sourceCode)
			});

			// Preserve a providers-injection block that the bundle pass
			// appended to the previous output. The JIT transpile only
			// sees the user's source, so a plain rewrite would strip
			// `export const providers = [...]` from a page's server
			// module — SSR then bootstraps without its DI graph until
			// the next full compile. Every `compileAngular` pass strips
			// and re-derives the block, so a carried-over copy is at
			// most one debounced bundle rebuild behind.
			const preservedInjection = await readPreservedInjection(targetPath);
			await fs.mkdir(targetDir, { recursive: true });
			await writeTextFileAtomically(
				targetPath,
				finishAngularJitOutput(processedContent + preservedInjection)
			);
			jitContentCache.set(cacheKey, contentHash);
		}

		allOutputs.push(targetPath);

		// Recursively transpile local imports
		await Promise.all(
			localImportPaths.map((importPath) => transpileFile(importPath))
		);
	};

	await transpileFile(inputPath);

	const entryOutputPath = toOutputPath(entryPath);
	if (existsSync(entryOutputPath)) {
		const entryOutput = await fs.readFile(entryOutputPath, 'utf-8');
		const withoutLegacyFlag = entryOutput.replace(
			/\nexport const __ABSOLUTE_PAGE_USES_LEGACY_ANIMATIONS__ = true;\n?/g,
			'\n'
		);
		const nextEntryOutput = finishAngularJitOutput(
			usesLegacyAnimations
				? `${withoutLegacyFlag}\nexport const __ABSOLUTE_PAGE_USES_LEGACY_ANIMATIONS__ = true;\n`
				: withoutLegacyFlag
		);
		if (nextEntryOutput !== entryOutput)
			await writeTextFileAtomically(entryOutputPath, nextEntryOutput);
	}

	return allOutputs;
};

/** Build-time providers info threaded down from `runAngularHandlerScan`.
 *  When present, `compileAngular` injects an `export const providers = [...]`
 *  declaration directly into each page's compiled server output instead
 *  of relying on a sibling `.providers.ts` file. Injecting in-place
 *  avoids the circular ESM dependency that arises when a router page
 *  exports `routes` (`.providers.ts` would import `routes` from the
 *  page, the page server output would re-export `providers` from
 *  `.providers.ts` — circular; `provideRouter(undefined, ...)` then
 *  throws NG04014 at SSR bootstrap). */
export type AngularProvidersInjection = {
	/** Source `.ts` path of the user's `angular.providers` binding, or null
	 *  when no global binding is configured. Router pages still get
	 *  `provideRouter(routes)` + `APP_BASE_HREF` injected without it — the
	 *  global `appProviders` spread is simply omitted. */
	appProvidersSource: string | null;
	/** Source `.ts` path → page metadata for every page the scanner saw. */
	pagesByFile: Map<string, { hasRoutes: boolean; basePath: string | null }>;
	/** How the injected router should behave. */
	router?: AngularRouterConfig;
};

const ROUTER_OUTLET_PATTERN = /router-outlet|\bRouterOutlet\b/;
const COMPONENT_MARKER_PATTERN = /ɵcmp|ɵɵngDeclareComponent|\bComponent\s*\(/;

const isExportedClass = (statement: TS.Statement) =>
	ts.isClassDeclaration(statement) &&
	statement.name !== undefined &&
	(ts.getModifiers(statement) ?? []).some(
		(modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword
	);

const statementReferencesClass = (
	statement: TS.Statement,
	className: string,
	sourceFile: TS.SourceFile
) => {
	if (!ts.isExpressionStatement(statement)) return false;
	const text = statement.getText(sourceFile);

	// JIT/transpiled decorators: `Name = __decorate([Component({...})], Name)`.
	// AOT metadata: `ɵsetClassMetadata(Name, [...])` inside an IIFE.
	return (
		new RegExp(`^\\s*${className}\\s*=`).test(text) ||
		new RegExp(`ɵsetClassMetadata\\(\\s*${className}\\b`).test(text)
	);
};

type PageInjection = { basePath: string | null; hasRoutes: boolean };

const readProvidersSource = (appProvidersSource: string | null) => {
	if (!appProvidersSource) return '';
	try {
		return readFileSync(appProvidersSource, 'utf-8');
	} catch {
		/* missing source — treat as empty */
		return '';
	}
};

/* What the injected providers of a page depend on, as text to hash. */
const providersHashInputOf = (
	injection: AngularProvidersInjection | undefined,
	page: PageInjection | undefined
) =>
	injection
		? JSON.stringify({
				basePath: page?.basePath ?? null,
				hasRoutes: page?.hasRoutes ?? false,
				source: readProvidersSource(injection.appProvidersSource)
			})
		: 'no-providers';

type InjectionPaths = {
	compiledParent: string;
	outRoot: string;
	rawServerFile: string;
};

/* The specifier a page's server output imports the compiled global
 * providers by: relative, from where that output is written. */
const appProvidersSpecifier = (
	appProvidersSource: string,
	{ compiledParent, outRoot, rawServerFile }: InjectionPaths
) => {
	const sourceRel = relative(
		resolve(outRoot),
		resolve(appProvidersSource)
	).replace(/\\/g, '/');
	const compiledAppProvidersPath = join(compiledParent, sourceRel).replace(
		/\.[cm]?[tj]sx?$/,
		'.js'
	);
	const rel = relative(
		dirname(rawServerFile),
		compiledAppProvidersPath
	).replace(/\\/g, '/');

	return rel.startsWith('.') ? rel : `./${rel}`;
};

/* The `provideRouter(routes, …)` a router page gets, and the import it
 * needs. */
const routerProvidersInjection = (router: AngularRouterConfig | undefined) => {
	/* Angular's router restores no scroll position and
	 * ignores a `#fragment` unless told to, so an in-page
	 * navigation landed wherever the previous view happened
	 * to be scrolled to. This framework's own cross-framework
	 * navigation layer has always restored scroll, which made
	 * Angular pages the odd ones out. On unless asked
	 * otherwise. */
	const scrollRestoration = router?.scrollRestoration !== false;
	/* Preloading every lazy route spends bandwidth a visitor
	 * may never use, so it stays opt-in. */
	const preloadAll = router?.preloading === 'all';
	const routerImports = [
		'provideRouter as __abs_provideRouter',
		'withComponentInputBinding as __abs_withComponentInputBinding',
		'withNavigationErrorHandler as __abs_withNavigationErrorHandler',
		'withViewTransitions as __abs_withViewTransitions',
		...(scrollRestoration
			? ['withInMemoryScrolling as __abs_withInMemoryScrolling']
			: []),
		...(preloadAll
			? [
					'withPreloading as __abs_withPreloading',
					'PreloadAllModules as __abs_PreloadAllModules'
				]
			: [])
	];
	/* A `routerLink` to a URL this table does not match is a
	 * dead link in Angular (NG04002: no navigation, no URL
	 * change, a console error). On a page that sits beside
	 * pages of other frameworks it is more likely a link out
	 * than a mistake, so the handler hands that URL to
	 * cross-framework document navigation. Only NG04002 — see
	 * src/angular/components/router-handoff.ts.
	 *
	 * Read off a global the page's hydration index sets,
	 * rather than imported here: this file is loaded by the
	 * server unbundled, from wherever the generated directory
	 * is, so a `@absolutejs/absolute/...` specifier in it has
	 * to resolve at runtime — and does not when a page is
	 * compiled into a temp directory and rendered (CI caught
	 * exactly that). Unset on the server, where a hand-off
	 * would mean nothing anyway. */
	const routerFeatures = [
		'__abs_withComponentInputBinding()',
		'__abs_withViewTransitions()',
		...(scrollRestoration
			? [
					'__abs_withInMemoryScrolling({ anchorScrolling: "enabled", scrollPositionRestoration: "enabled" })'
				]
			: []),
		...(preloadAll
			? ['__abs_withPreloading(__abs_PreloadAllModules)']
			: []),
		'__abs_withNavigationErrorHandler((event) => { const handler = Reflect.get(globalThis, Symbol.for("absolutejs.angular.routerHandoff")); return typeof handler === "function" ? handler(event) : undefined; })'
	];

	return {
		fragment: `__abs_provideRouter(routes, ${routerFeatures.join(', ')})`,
		importLine: `import { ${routerImports.join(', ')} } from "@angular/router";`
	};
};

/* The block appended to a page's server output that exports its
 * providers, or nothing when there is nothing to inject. */
const providersInjectionBlock = (
	injection: AngularProvidersInjection,
	page: PageInjection,
	paths: InjectionPaths
) => {
	const importLines: string[] = [];
	const fragments: string[] = [];
	// Spread the user's global `appProviders` only when a binding is
	// configured. Router pages with no global binding still get their
	// `provideRouter` + `APP_BASE_HREF` injected below.
	if (injection.appProvidersSource) {
		importLines.push(
			`import { appProviders as __abs_globalProviders } from "${appProvidersSpecifier(injection.appProvidersSource, paths)}";`
		);
		fragments.push('...__abs_globalProviders');
	}
	if (page.hasRoutes) {
		const router = routerProvidersInjection(injection.router);
		importLines.push(router.importLine);
		fragments.push(router.fragment);
	}
	if (page.basePath !== null) {
		importLines.push(
			`import { APP_BASE_HREF as __abs_APP_BASE_HREF } from "@angular/common";`
		);
		fragments.push(
			`{ provide: __abs_APP_BASE_HREF, useValue: ${JSON.stringify(page.basePath)} }`
		);
	}

	// Nothing to inject (no global providers, no routes, no base
	// href) — skip emitting an empty `export const providers = []`.
	return fragments.length > 0
		? `\n/* __ABS_PROVIDERS_INJECTION_START */\n${importLines.join('\n')}\nexport const providers = [${fragments.join(', ')}];\n/* __ABS_PROVIDERS_INJECTION_END */\n`
		: '';
};

/** Picks the class the generated `export default` (and the client
 *  bootstrap wrappers) should point at in a compiled Angular page module.
 *
 *  - An explicit `export default Name;` always wins.
 *  - Otherwise, among the exported component classes, the last one that
 *    hosts `<router-outlet>` is the page root. Pages that declare their routed
 *    children in the same file (`export const routes = [...]`) export
 *    several components, and the routed children come first because the
 *    routes table references them.
 *  - Otherwise the last-declared exported component, since components a
 *    page uses must be declared before the page that references them.
 *
 *  Works on both the AOT output (`static ɵcmp = ɵɵdefineComponent(...)`)
 *  and the JIT output (`Name = __decorate([Component({...})], Name)`). */
export const compileAngular = async (
	entryPoints: string[],
	outRoot: string,
	hmr = false,
	stylePreprocessors?: StylePreprocessorConfig,
	providersInjection?: AngularProvidersInjection
) => {
	// Compile to <projectRoot>/.absolutejs/generated/angular/. The
	// previous layout wrote into <angularDir>/generated/, leaking into
	// the user's source tree. Path math inside this function keeps
	// using `outRoot` (the user's angular source dir) for relative
	// computations — only the *destination root* moves.
	const compiledParent = getFrameworkGeneratedDir('angular');

	if (entryPoints.length === 0) {
		const emptyPaths: string[] = [];

		return { clientPaths: [...emptyPaths], serverPaths: [...emptyPaths] };
	}

	// In dev/HMR a fixed path is required: different file paths produce
	// different ESM cache entries in Bun, which would split Angular into
	// duplicate module instances and trip NG0201/NG0203 token-identity
	// mismatches. Pinning to the gitignored `.absolutejs/generated/`
	// satisfies the constraint while keeping `src/` clean.
	const compiledRoot = compiledParent;
	const indexesDir = join(compiledParent, 'indexes');

	await traceAngularPhase('setup/create-indexes-dir', () =>
		fs.mkdir(indexesDir, { recursive: true })
	);

	const aotOutputs = hmr
		? []
		: await traceAngularPhase(
				'aot/compile-files',
				() =>
					compileAngularFiles(
						entryPoints.map((entry) => resolve(entry)),
						compiledRoot,
						stylePreprocessors
					),
				{ entries: entryPoints.length }
			);
	// AOT mirrors the source tree under `compiledRoot/<rel-from-cwd>/`, so
	// `import x from '../data/foo.json'` from a compiled component must
	// resolve a copy of the JSON in the same relative location. The JIT
	// path copies these inline (see `transpileFile` below); AOT skipped
	// them and the prod server bundle then failed with
	// `Could not resolve: "../data/labels.json"`. Walk the user's angular
	// source dir and mirror every `.json` to the AOT tree.
	if (!hmr) {
		await traceAngularPhase('aot/copy-json-resources', async () => {
			const cwd = process.cwd();
			const angularSrcDir = resolve(outRoot);
			if (!existsSync(angularSrcDir)) return;
			const jsonGlob = new Glob('**/*.json');
			const jsonFiles = [
				...jsonGlob.scanSync({ absolute: false, cwd: angularSrcDir })
			];
			await Promise.all(
				jsonFiles.map(async (rel) => {
					const sourcePath = join(angularSrcDir, rel);
					const targetPath = join(
						compiledRoot,
						relative(cwd, sourcePath)
					);
					await fs.mkdir(dirname(targetPath), { recursive: true });
					await fs.copyFile(sourcePath, targetPath);
				})
			);
		});
	}
	const usesLegacyAngularAnimations = await traceAngularPhase(
		'setup/legacy-animation-resolver',
		() => createLegacyAngularAnimationUsageResolver(outRoot)
	);

	const compileTasks = entryPoints.map(async (entry) => {
		const resolvedEntry = resolve(entry);
		const relativeEntry = relative(outRoot, resolvedEntry)
			.replace(/\.[tj]s$/, '.js')
			.replace(/\.mdx$/, '.mdx.js');
		const compileEntry = () =>
			compileAngularFileJIT(
				resolvedEntry,
				compiledRoot,
				outRoot,
				stylePreprocessors
			);

		// Angular HMR Runtime Layer (Level 3) — Use JIT compilation for dev/HMR
		// builds. Measured per edit: 1-4 ms (JIT) against 515-743 ms (AOT),
		// which does not shrink with the AOT cache because a changed file
		// invalidates the program. See compileAngularFileJIT above.
		let outputs = hmr
			? await traceAngularPhase('jit/compile-entry', compileEntry, {
					entry: resolvedEntry
				})
			: aotOutputs;
		/* A file route is named after the route, not after its source
		 * file. Manifest keys come from an output's file NAME, so a route
		 * at `routes/blog/[slug].ts` would otherwise be keyed from
		 * `[slug]` and collide with every other `[slug]` in the app. Only
		 * the emitted names change; `relativeEntry` below still matches the
		 * Angular compiler's own output, which is keyed on the source. */
		const fileRoute = fileRouteFor(resolvedEntry);
		const fileBase =
			fileRoute?.name ??
			basename(resolvedEntry).replace(/\.(?:[tj]s|mdx)$/, '');
		const jsName = `${fileBase}.js`;
		const compiledFallbackPaths = [
			join(compiledRoot, relativeEntry),
			join(compiledRoot, 'pages', jsName),
			join(compiledRoot, jsName)
		].map((file) => resolve(file));
		const resolveRawServerFile = (candidatePaths: string[]) => {
			const normalizedCandidates = [
				...candidatePaths.map((file) => resolve(file)),
				...compiledFallbackPaths
			];
			// Match by the page's full source-relative path (e.g.
			// `src/frontend/pages/admin/admin.js`). Required for the
			// folder-per-page layout, where basename-only matching can
			// collide with same-named files elsewhere in the project
			// (e.g. `src/types/admin/admin.ts`).
			let candidate = normalizedCandidates.find(
				(file) =>
					existsSync(file) && file.endsWith(`${sep}${relativeEntry}`)
			);
			if (!candidate) {
				candidate = normalizedCandidates.find(
					(file) =>
						existsSync(file) &&
						file.endsWith(`${sep}pages${sep}${jsName}`)
				);
			}
			if (!candidate) {
				candidate = normalizedCandidates.find(
					(file) =>
						existsSync(file) && file.endsWith(`${sep}${jsName}`)
				);
			}
			if (!candidate) {
				candidate = normalizedCandidates.find((file) =>
					existsSync(file)
				);
			}

			return candidate;
		};

		let rawServerFile = await traceAngularPhase(
			'wrapper/resolve-server-output',
			() => resolveRawServerFile(outputs),
			{ entry: resolvedEntry }
		);
		if (!rawServerFile) {
			rawServerFile = await traceAngularPhase(
				'wrapper/resolve-server-output-fallback',
				() => resolveRawServerFile([]),
				{ entry: resolvedEntry }
			);
		}
		if (rawServerFile && !existsSync(rawServerFile)) {
			outputs = hmr ? await compileEntry() : aotOutputs;
			rawServerFile = await traceAngularPhase(
				'wrapper/resolve-server-output-retry',
				() => resolveRawServerFile(outputs),
				{ entry: resolvedEntry }
			);
		}

		if (!rawServerFile || !existsSync(rawServerFile)) {
			throw new Error(
				`Compiled output not found for ${entry}. Looking for: ${jsName}. Available: ${[
					...outputs,
					...compiledFallbackPaths
				].join(', ')}`
			);
		}

		const original = await traceAngularPhase(
			'wrapper/read-server-output',
			() => fs.readFile(rawServerFile, 'utf-8'),
			{ entry: resolvedEntry }
		);

		/* Where the rewritten server module is written. The Angular
		 * compiler emits under the SOURCE name, which is how
		 * `resolveRawServerFile` finds it; a file route's rewritten module
		 * is then written beside it under the route's name, because the
		 * server bundle's output name becomes the page's manifest key.
		 * Same directory, so every relative specifier computed from
		 * `dirname(rawServerFile)` below is unaffected. */
		const serverOutputFile = fileRoute
			? join(dirname(rawServerFile), jsName)
			: rawServerFile;

		// Detect the actual exported class so the generated `export default`
		// (and the client-bundle wrappers below) reference a real symbol.
		// Without this, files whose class name doesn't follow the
		// `<Pascal(filename)>Component` convention (e.g. resources.ts
		// exporting `ContentComponent`, admin-debug.ts exporting
		// `AdminLogsComponent`) get a dangling `export default
		// ResourcesComponent` appended, which throws
		// `ReferenceError: <X> is not defined` at module-evaluation time.
		// Router pages with co-located routed children resolve to the
		// `<router-outlet>` host, not the first routed child.
		const detectedClassName = await traceAngularPhase(
			'wrapper/detect-component-class',
			() => detectAngularPageComponentClass(original),
			{ entry: resolvedEntry }
		);
		// `not-found.ts` and similar convention pages export a render
		// function (`renderNotFound`/`renderError`/etc.) instead of a
		// component class. Falling back to a guessed `<Pascal>Component`
		// name when nothing is detected emits a dangling
		// `export default NotFoundComponent;` and the bundle throws
		// `ReferenceError: NotFoundComponent is not defined` at module
		// evaluation. Use the fallback ONLY for the bundle-internal
		// references that need *some* placeholder symbol — and skip the
		// trailing default-export append entirely when nothing real was
		// found.
		const componentClassName =
			detectedClassName ?? `${toPascal(fileBase)}Component`;
		const usesLegacyAnimations = await traceAngularPhase(
			'wrapper/detect-legacy-animations',
			() => usesLegacyAngularAnimations(resolvedEntry),
			{ entry: resolvedEntry }
		);

		// Angular HMR Optimization — Hash the compiled server file content.
		// If it hasn't changed since last HMR cycle, skip all the rewriting,
		// HMR registration injection, SSR deps writing, and index regeneration.
		// This eliminates ~100-500ms of wrapper overhead on cache hits.
		// Also fold the providers-injection signature into the hash: a
		// page's compiled `.ts → .js` output is unchanged when *only* the
		// `appProviders` source (or a per-page `routes`/`basePath`
		// scan result) changed, but the injected `export const providers`
		// declaration needs to re-emit. Without this the cache short-
		// circuits and the rebuilt page module ships a stale providers
		// array on the next request.
		const pageInjectionForHash =
			providersInjection?.pagesByFile.get(resolvedEntry);
		const providersHashInput = providersHashInputOf(
			providersInjection,
			pageInjectionForHash
		);
		const serverContentHash = `${Bun.hash(original).toString(BASE_36_RADIX)}.${Bun.hash(providersHashInput).toString(BASE_36_RADIX)}`;
		const cachedWrapper = wrapperOutputCache.get(resolvedEntry);
		const clientFile = join(indexesDir, jsName);
		if (
			hmr &&
			cachedWrapper &&
			cachedWrapper.serverHash === serverContentHash &&
			existsSync(clientFile) &&
			(usesLegacyAnimations ||
				!original.includes(
					'__ABSOLUTE_PAGE_USES_LEGACY_ANIMATIONS__'
				)) &&
			(!usesLegacyAnimations ||
				original.includes('__ABSOLUTE_PAGE_USES_LEGACY_ANIMATIONS__'))
		) {
			return {
				clientPath: clientFile,
				indexUnchanged: true,
				serverPath: serverOutputFile
			};
		}

		// Ensure the JIT compiler side effect runs before any Angular package
		// imports in generated page modules. Consumer pages usually import
		// @angular/common first, which otherwise trips partial-compile JIT mode.
		let rewritten = original;
		rewritten = rewritten.replace(
			/\nexport const __ABSOLUTE_PAGE_USES_LEGACY_ANIMATIONS__ = true;\n?/g,
			'\n'
		);
		if (!rewritten.includes(`import '@angular/compiler';`)) {
			rewritten = `import '@angular/compiler';\n${rewritten}`;
		}

		// Only add default export if one doesn't already exist AND we
		// actually detected a real class to point it at — convention
		// pages that export a render function (e.g. not-found.ts's
		// `renderNotFound`) intentionally have no default class export.
		if (detectedClassName && !rewritten.includes('export default')) {
			rewritten += `\nexport default ${componentClassName};\n`;
		}
		if (usesLegacyAnimations) {
			rewritten +=
				'\nexport const __ABSOLUTE_PAGE_USES_LEGACY_ANIMATIONS__ = true;\n';
		}

		// Inject the page's `providers` array directly into the compiled
		// server output. The build's scan over `absolute.config.ts >
		// angular.providers` + per-page `export const routes` + Elysia
		// mount paths gives us everything needed to construct the
		// providers array inline:
		//   - `...appProviders` from the user's global binding
		//   - `provideRouter(routes, ...)` when the page exports routes
		//   - `{ provide: APP_BASE_HREF, useValue: "/portal/" }` when
		//     the page is mounted under a sub-router pattern
		// Direct injection (versus emitting a separate `.providers.ts`
		// that the page server output re-exports from) avoids the
		// circular ESM evaluation that broke router pages: the
		// re-export module would import `routes` from the page, but
		// the page module's evaluation is suspended on its own
		// providers re-export, so `routes` was `undefined` when
		// `provideRouter` captured it. The inline form runs *after*
		// the page's `export const routes` declaration and references
		// the live binding directly. */
		const pageInjection =
			providersInjection?.pagesByFile.get(resolvedEntry);
		// Strip any providers-injection block left over from a previous
		// compile cycle before appending the fresh one. The injection
		// is bracketed by sentinel comments so the regex match is
		// unambiguous — without this, every HMR rebuild stacks another
		// `export const providers = [...]` on the end of the file,
		// producing a duplicate-export syntax error on the next
		// `Bun.build` over the page entry.
		rewritten = rewritten.replace(
			/\n\/\* __ABS_PROVIDERS_INJECTION_START \*\/[\s\S]*?\/\* __ABS_PROVIDERS_INJECTION_END \*\/\n?/g,
			''
		);
		if (providersInjection && pageInjection)
			rewritten += providersInjectionBlock(
				providersInjection,
				pageInjection,
				{ compiledParent, outRoot, rawServerFile }
			);

		// Note: proto-swap registration was here. SURGICAL_HMR §3.3
		// replaced it with `hmrInjectionPlugin.ts`, which appends a
		// per-component `__ng_hmr_load` listener at bundle time.

		await traceAngularPhase(
			'wrapper/write-server-output',
			() =>
				writeTextFileAtomically(
					serverOutputFile,
					finishAngularJitOutput(rewritten)
				),
			{ entry: resolvedEntry }
		);

		// Calculate relative path from indexes directory to the server file
		// This handles deeply nested paths that Angular compiler may create
		const relativePath = relative(indexesDir, serverOutputFile).replace(
			/\\/g,
			'/'
		);
		// Ensure it starts with ./ or ../ for relative imports
		const normalizedImportPath = relativePath.startsWith('.')
			? relativePath
			: `./${relativePath}`;

		// Angular HMR Runtime Layer (Level 3) — Import runtime before HMR client
		const hmrPreamble = hmr
			? `window.__HMR_FRAMEWORK__ = "angular";\nimport "${hmrClientPath}";\n`
			: '';
		// Zone mode: zone.js must patch the browser before anything else
		// runs, and every page bootstraps with zone change detection.
		const zoneMode = isAngularZoneMode();
		const zoneImport = zoneMode ? `import 'zone.js';\n` : '';
		const changeDetectionImport = zoneMode
			? 'provideZoneChangeDetection'
			: 'provideZonelessChangeDetection';
		const changeDetectionProvider = zoneMode
			? 'provideZoneChangeDetection({ eventCoalescing: true })'
			: 'provideZonelessChangeDetection()';
		// `angular.localize`: `$localize` and the page's translations
		// before the page module runs (it can call `$localize` at module
		// level), loaded again before bootstrap for a page a navigation
		// swapped in, and `i18n` blocks hydrated rather than re-rendered.
		const localize = isAngularLocalizeEnabled();
		const localizeImport = localize
			? `import { loadAngularLocalizePayload as __abs_loadLocalize } from '@absolutejs/absolute/angular/localize';\n`
			: '';
		const localizeLoad = localize ? '__abs_loadLocalize();\n' : '';
		const i18nHydration = localize ? ', withI18nSupport()' : '';
		const i18nHydrationImport = localize ? ', withI18nSupport' : '';
		const hydrationSource = hmr
			? `${zoneImport}${hmrPreamble}${localizeImport}
import '@angular/compiler';
import { bootstrapApplication } from '@angular/platform-browser';
import { provideClientHydration, withEventReplay, withIncrementalHydration${i18nHydrationImport} } from '@angular/platform-browser';
import { withHttpTransferCacheOptions } from '@angular/platform-browser';
import { ${changeDetectionImport}, CSP_NONCE, REQUEST_CONTEXT } from '@angular/core';
import { APP_BASE_HREF as __abs_APP_BASE_HREF } from '@angular/common';
import { signal as __abs_signal } from '@angular/core';
import { prepareBrowserTranslationHydration } from '@absolutejs/absolute/client';
import * as pageModule from '${normalizedImportPath}';
var ${componentClassName} = pageModule.default;
// REQUEST_CONTEXT is hydrated from the SSR-serialized payload so client-side
// \`inject(REQUEST_CONTEXT)\` (or \`usePageContext<T>()\`) returns the same
// object the server rendered with — no second round-trip, no transferState
// dance for callers.
var requestContext = Object.prototype.hasOwnProperty.call(window, '__ABS_ANGULAR_REQUEST_CONTEXT__')
    ? window.__ABS_ANGULAR_REQUEST_CONTEXT__
    : null;
var pageHasIslands = Boolean(pageModule.__ABSOLUTE_PAGE_HAS_ISLANDS__) || Boolean(document.querySelector('[data-island="true"]'));
var pageHasStreamingSlots = Boolean(document.querySelector('[data-absolute-slot="true"]'));
var isClientRender = window.__ABSOLUTE_PAGE_RENDER_MODE__ === 'client';
// The page's data, two ways (angular/composables/usePageData.ts).
//
// As a signal, for \`usePageData()\`: a refresh sets it, and Angular
// re-renders what read it. And as the plain object \`usePageContext()\`
// and \`inject(REQUEST_CONTEXT)\` have always returned — through a
// factory, so this entry knows whether anything asked for it. A page
// that did may have copied values out of it that nothing can update,
// and is refreshed whole instead of in place.
var pageData = __abs_signal(requestContext);
window[Symbol.for('absolutejs.angularPageData')] = pageData.asReadonly();
var plainContextRead = false;
var contextProviders = [{
    provide: REQUEST_CONTEXT,
    useFactory: function () {
        plainContextRead = true;
        return requestContext;
    }
}];
// Under secureHeaders() the policy only allows <style> elements that carry
// the page's nonce. Angular adds one for every component it renders or
// hot-updates in the browser, so hand it the nonce the server put on the
// page (browsers hide the attribute's value; the property keeps it).
var cspNonce = (document.querySelector('script[nonce], style[nonce]') || {}).nonce;
if (cspNonce) contextProviders.push({ provide: CSP_NONCE, useValue: cspNonce });
// Page-level providers are injected directly into the page module's
// server output by \`compileAngular\`'s providers-injection step
// (\`...appProviders, provideRouter(routes), { APP_BASE_HREF }\`),
// so the page module always exports its own ready-to-use \`providers\`
// array. Same module, same \`@angular/core\` instance on both server
// and client bundle.
var pageProvidersExport = Reflect.get(pageModule, 'providers');
var pageProviders = Array.isArray(pageProvidersExport) ? pageProvidersExport : [];
// The server derives APP_BASE_HREF from the matched route at request time
// (\`/portal/*\` → \`/portal/\`) and ships it here, so it overrides the
// build-time inferred value and works for handlers called from helpers.
var runtimeBaseHref = typeof window.__ABS_ANGULAR_BASE_HREF__ === 'string'
    ? window.__ABS_ANGULAR_BASE_HREF__
    : null;
if (runtimeBaseHref) {
    pageProviders = pageProviders.concat([{ provide: __abs_APP_BASE_HREF, useValue: runtimeBaseHref }]);
}
var absoluteHttpTransferCacheOptions = {
    includePostRequests: false,
    includeRequestsWithAuthHeaders: false,
    filter: function(request) {
        return !request.headers.has('x-skip-transfer-cache');
    }
};

// SURGICAL_HMR Tier 1 — Re-bootstrap hook. The dev client invokes
// \`window.__ABS_ANGULAR_REBOOTSTRAP__()\` when it receives an
// \`angular:rebootstrap\` WS message; the hook looks up this page's
// freshly-built bundle URL (the rebuild already broadcast its
// updated manifest, so window.__HMR_MANIFEST__ is current) and
// dynamic-imports it. Re-importing the chunk re-runs the
// destroy+bootstrap block below — no special path needed because
// chunk eval is the bootstrap.
window.__ABS_ANGULAR_PAGE_BUNDLE_ID__ = '${toPascal(fileBase)}Index';
window.__ABS_ANGULAR_REBOOTSTRAP__ = async function() {
    var id = window.__ABS_ANGULAR_PAGE_BUNDLE_ID__;
    var manifest = window.__HMR_MANIFEST__ || {};
    var newUrl = manifest[id];
    if (!newUrl) {
        console.warn('[absolutejs] no bundle URL in manifest for', id, '— full reload');
        window.location.reload();
        return;
    }
    await import(newUrl + '?t=' + Date.now());
};

if (window.__ANGULAR_APP__) {
    try { window.__ANGULAR_APP__.destroy(); } catch (_err) { /* ignore */ }
    window.__ANGULAR_APP__ = null;
}

// Ensure root element exists after destroy (Angular removes it)
var _sel = ${componentClassName}.ɵcmp?.selectors?.[0]?.[0] || 'ng-app';
if (!document.querySelector(_sel)) {
    (document.getElementById('root') || document.body).appendChild(document.createElement(_sel));
}

${localizeLoad}var providers = [${changeDetectionProvider}];
var restoreTranslation = function() {};
if (!isClientRender && !window.__HMR_SKIP_HYDRATION__ && !pageHasIslands) {
    providers.push(provideClientHydration(withEventReplay(), withIncrementalHydration(), withHttpTransferCacheOptions(absoluteHttpTransferCacheOptions)${i18nHydration}));
    restoreTranslation = prepareBrowserTranslationHydration(document.querySelector(_sel));
}
delete window.__HMR_SKIP_HYDRATION__;
providers.push.apply(providers, pageProviders);
providers.push.apply(providers, contextProviders);
// Streamed slot content that arrives before the app has hydrated waits
// in the swap runtime (the server's inline script set the flag); the
// StreamSlot takes it once it mounts, and the flush below hands over the
// rest. Patching it into the DOM first would be undone by hydration.
window.__ABS_SLOT_HYDRATION_PENDING__ = true;
var releaseSlots = function() {
    window.__ABS_SLOT_HYDRATION_PENDING__ = false;
    if (typeof window.__ABS_SLOT_FLUSH__ === 'function') {
        requestAnimationFrame(function() {
            window.__ABS_SLOT_FLUSH__();
        });
    }
};
var absolutePageReady = bootstrapApplication(${componentClassName}, {
    providers: providers
}).then(function (appRef) {
    window.__ANGULAR_APP__ = appRef;
    return appRef;
}).finally(function() {
    releaseSlots();
    restoreTranslation();
});
window.__ABSOLUTE_PAGE_READY__ = absolutePageReady;
window.__ABSOLUTE_PAGE_DISPOSE__ = async function() {
    await absolutePageReady;
    if (window.__ANGULAR_APP__) {
        window.__ANGULAR_APP__.destroy();
        window.__ANGULAR_APP__ = null;
    }
    window.__ABSOLUTE_PAGE_UPDATE__ = undefined;
    delete window[Symbol.for('absolutejs.angularPageData')];
};
// New data for the page that is already mounted
// (client/refreshInPlace.ts). Only for a page that reads its data as a
// signal: \`false\` sends the caller to the whole-page refresh.
window.__ABSOLUTE_PAGE_UPDATE__ = function(nextContext) {
    if (plainContextRead || !window.__ANGULAR_APP__) return false;
    requestContext = nextContext;
    window.__ABS_ANGULAR_REQUEST_CONTEXT__ = nextContext;
    pageData.set(nextContext);
    return true;
};
window.__ABSOLUTE_PAGE_UPDATE__.index = import.meta.url;
`.trim()
			: `
${zoneImport}${localizeImport}import '@angular/compiler';
import { bootstrapApplication } from '@angular/platform-browser';
import { provideClientHydration, withEventReplay, withIncrementalHydration${i18nHydrationImport} } from '@angular/platform-browser';
import { withHttpTransferCacheOptions } from '@angular/platform-browser';
import { enableProdMode, ${changeDetectionImport}, CSP_NONCE, REQUEST_CONTEXT } from '@angular/core';
import { APP_BASE_HREF as __abs_APP_BASE_HREF } from '@angular/common';
import { signal as __abs_signal } from '@angular/core';
import { prepareBrowserTranslationHydration } from '@absolutejs/absolute/client';
import * as pageModule from '${normalizedImportPath}';
var ${componentClassName} = pageModule.default;
// REQUEST_CONTEXT is hydrated from the SSR-serialized payload so client-side
// \`inject(REQUEST_CONTEXT)\` (or \`usePageContext<T>()\`) returns the same
// object the server rendered with — no second round-trip, no transferState
// dance for callers.
var requestContext = Object.prototype.hasOwnProperty.call(window, '__ABS_ANGULAR_REQUEST_CONTEXT__')
    ? window.__ABS_ANGULAR_REQUEST_CONTEXT__
    : null;
var pageHasIslands = Boolean(pageModule.__ABSOLUTE_PAGE_HAS_ISLANDS__) || Boolean(document.querySelector('[data-island="true"]'));
var pageHasStreamingSlots = Boolean(document.querySelector('[data-absolute-slot="true"]'));
var isClientRender = window.__ABSOLUTE_PAGE_RENDER_MODE__ === 'client';
// The page's data, two ways (angular/composables/usePageData.ts).
//
// As a signal, for \`usePageData()\`: a refresh sets it, and Angular
// re-renders what read it. And as the plain object \`usePageContext()\`
// and \`inject(REQUEST_CONTEXT)\` have always returned — through a
// factory, so this entry knows whether anything asked for it. A page
// that did may have copied values out of it that nothing can update,
// and is refreshed whole instead of in place.
var pageData = __abs_signal(requestContext);
window[Symbol.for('absolutejs.angularPageData')] = pageData.asReadonly();
var plainContextRead = false;
var contextProviders = [{
    provide: REQUEST_CONTEXT,
    useFactory: function () {
        plainContextRead = true;
        return requestContext;
    }
}];
// Under secureHeaders() the policy only allows <style> elements that carry
// the page's nonce. Angular adds one for every component it renders or
// hot-updates in the browser, so hand it the nonce the server put on the
// page (browsers hide the attribute's value; the property keeps it).
var cspNonce = (document.querySelector('script[nonce], style[nonce]') || {}).nonce;
if (cspNonce) contextProviders.push({ provide: CSP_NONCE, useValue: cspNonce });
// Page-level providers are injected directly into the page module's
// server output by \`compileAngular\`'s providers-injection step
// (\`...appProviders, provideRouter(routes), { APP_BASE_HREF }\`),
// so the page module always exports its own ready-to-use \`providers\`
// array. Same module, same \`@angular/core\` instance on both server
// and client bundle.
var pageProvidersExport = Reflect.get(pageModule, 'providers');
var pageProviders = Array.isArray(pageProvidersExport) ? pageProvidersExport : [];
// The server derives APP_BASE_HREF from the matched route at request time
// (\`/portal/*\` → \`/portal/\`) and ships it here, so it overrides the
// build-time inferred value and works for handlers called from helpers.
var runtimeBaseHref = typeof window.__ABS_ANGULAR_BASE_HREF__ === 'string'
    ? window.__ABS_ANGULAR_BASE_HREF__
    : null;
if (runtimeBaseHref) {
    pageProviders = pageProviders.concat([{ provide: __abs_APP_BASE_HREF, useValue: runtimeBaseHref }]);
}
var absoluteHttpTransferCacheOptions = {
    includePostRequests: false,
    includeRequestsWithAuthHeaders: false,
    filter: function(request) {
        return !request.headers.has('x-skip-transfer-cache');
    }
};

enableProdMode();

// Production mobile/client-only activation starts from AbsoluteJS's empty
// #root shell rather than server-rendered Angular markup. Create the page's
// actual Angular host from its compiled selector so application authors do
// not need framework-specific mobile configuration.
var _sel = ${componentClassName}.ɵcmp?.selectors?.[0]?.[0] || 'ng-app';
if (!document.querySelector(_sel)) {
    (document.getElementById('root') || document.body).appendChild(document.createElement(_sel));
}

${localizeLoad}var providers = [${changeDetectionProvider}].concat(pageProviders).concat(contextProviders);
var restoreTranslation = function() {};
if (!isClientRender && !pageHasIslands) {
    providers.unshift(provideClientHydration(withEventReplay(), withIncrementalHydration(), withHttpTransferCacheOptions(absoluteHttpTransferCacheOptions)${i18nHydration}));
    restoreTranslation = prepareBrowserTranslationHydration(document.querySelector(_sel));
}
// Streamed slot content that arrives before the app has hydrated waits
// in the swap runtime (the server's inline script set the flag); the
// StreamSlot takes it once it mounts, and the flush below hands over the
// rest. Patching it into the DOM first would be undone by hydration.
window.__ABS_SLOT_HYDRATION_PENDING__ = true;
var releaseSlots = function() {
    window.__ABS_SLOT_HYDRATION_PENDING__ = false;
    if (typeof window.__ABS_SLOT_FLUSH__ === 'function') {
        requestAnimationFrame(function() {
            window.__ABS_SLOT_FLUSH__();
        });
    }
};
var absolutePageReady = bootstrapApplication(${componentClassName}, {
    providers: providers
}).then(function (appRef) {
    window.__ANGULAR_APP__ = appRef;
    return appRef;
}).finally(function() {
    releaseSlots();
    restoreTranslation();
});
window.__ABSOLUTE_PAGE_READY__ = absolutePageReady;
window.__ABSOLUTE_PAGE_DISPOSE__ = async function() {
    await absolutePageReady;
    if (window.__ANGULAR_APP__) {
        window.__ANGULAR_APP__.destroy();
        window.__ANGULAR_APP__ = null;
    }
    window.__ABSOLUTE_PAGE_UPDATE__ = undefined;
    delete window[Symbol.for('absolutejs.angularPageData')];
};
// New data for the page that is already mounted
// (client/refreshInPlace.ts). Only for a page that reads its data as a
// signal: \`false\` sends the caller to the whole-page refresh.
window.__ABSOLUTE_PAGE_UPDATE__ = function(nextContext) {
    if (plainContextRead || !window.__ANGULAR_APP__) return false;
    requestContext = nextContext;
    window.__ABS_ANGULAR_REQUEST_CONTEXT__ = nextContext;
    pageData.set(nextContext);
    return true;
};
window.__ABSOLUTE_PAGE_UPDATE__.index = import.meta.url;
`.trim();
		/* The index is where `absoluteRouterHandoff` is resolved, because
		 * the index is bundled: the specifier is resolved once at build
		 * time, while the page module it serves is loaded unbundled by the
		 * server and cannot count on resolving anything. It publishes the
		 * handler on the global the injected `provideRouter(...)` reads.
		 * Only for a page with colocated routes — a page with no router
		 * has no navigation to fail.
		 *
		 * Appended rather than prepended, the way the navigation
		 * auto-enable snippet is: in zone mode the index opens with
		 * `import 'zone.js'`, which has to patch the browser before
		 * anything touches `@angular/core`. Import declarations evaluate in
		 * source order, so an import added at the top would evaluate the
		 * Angular components barrel first. The registration statement then
		 * runs after `bootstrapApplication`, which is soon enough: it is
		 * read when a navigation fails, not when one starts. */
		const pageInjectionForIndex =
			providersInjection?.pagesByFile.get(resolvedEntry);
		const routerHandoffSource = pageInjectionForIndex?.hasRoutes
			? `
import { absoluteRouterHandoff as __abs_routerHandoff, ROUTER_HANDOFF_KEY as __abs_routerHandoffKey } from '@absolutejs/absolute/angular/components';
Reflect.set(globalThis, __abs_routerHandoffKey, __abs_routerHandoff);
`
			: '';
		/* `navigation: true` installs the cross-framework layer from the
		 * index rather than from every page's ngOnInit. Wrapped BEFORE the
		 * hash below, which decides whether bundling can be skipped — a
		 * hash of the unwrapped source would let a stale index survive the
		 * config being switched on. See build/navigationAutoEnable.ts. */
		const hydration = withNavigationAutoEnable(
			`${hydrationSource}${routerHandoffSource}`
		);

		// Angular HMR Optimization — Hash index content to detect if bundling
		// can be skipped (index content is deterministic for a given import path).
		const indexHash = Bun.hash(hydration).toString(BASE_36_RADIX);
		const indexUnchanged = cachedWrapper?.indexHash === indexHash;

		await traceAngularPhase(
			'wrapper/write-client-index',
			() => writeTextFileAtomically(clientFile, hydration),
			{ entry: resolvedEntry }
		);

		// Update wrapper cache
		wrapperOutputCache.set(resolvedEntry, {
			indexHash,
			serverHash: serverContentHash
		});

		return {
			clientPath: clientFile,
			indexUnchanged,
			serverPath: serverOutputFile
		};
	});

	const results = await traceAngularPhase(
		'wrapper/process-entries',
		() => Promise.all(compileTasks),
		{ entries: entryPoints.length }
	);
	const { clientPaths, serverPaths } = await traceAngularPhase(
		'wrapper/collect-paths',
		() => ({
			clientPaths: results.map((r) => r.clientPath),
			serverPaths: results.map((r) => r.serverPath)
		}),
		{ entries: results.length }
	);

	return {
		// Angular HMR Optimization — Signal to rebuildTrigger that bundling
		// can be skipped when all index files are unchanged.
		allIndexesUnchanged: hmr && results.every((r) => r.indexUnchanged),
		clientPaths,
		serverPaths
	};
};
/** Angular island components, compiled as components (not as pages): the
 *  module each island's client entry imports. Ahead of time for a
 *  production build, as pages are; JIT for dev, as pages are, with the
 *  signal APIs made visible to it (build/angularSignalJit.ts). Either way
 *  the island no longer depends on how the project's tsconfig sets up
 *  decorators. Maps each source to its compiled module. */
export const compileAngularIslandModules = async (
	sources: readonly string[],
	outDir: string,
	hmr: boolean,
	stylePreprocessors?: StylePreprocessorConfig
) => {
	const resolved = sources.map((source) => resolve(source));
	const cwd = process.cwd();
	if (hmr)
		await Promise.all(
			resolved.map((source) =>
				compileAngularFileJIT(source, outDir, cwd, stylePreprocessors)
			)
		);
	else await compileAngularFiles(resolved, outDir, stylePreprocessors);

	return new Map(
		resolved.map((source) => [
			source,
			join(
				outDir,
				relative(cwd, source).replace(/\.[cm]?[tj]sx?$/, '.js')
			)
		])
	);
};

export const detectAngularPageComponentClass = (source: string) => {
	const defaultMatch = source.match(
		/export\s+default\s+([A-Za-z_$][\w$]*)\s*;/
	);
	if (defaultMatch) return defaultMatch[1] ?? null;

	const sourceFile = ts.createSourceFile(
		'page.js',
		source,
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.JS
	);
	const exportedNames = new Set<string>();
	for (const statement of sourceFile.statements) {
		if (
			!ts.isExportDeclaration(statement) ||
			statement.moduleSpecifier ||
			!statement.exportClause ||
			!ts.isNamedExports(statement.exportClause)
		)
			continue;
		for (const element of statement.exportClause.elements)
			exportedNames.add((element.propertyName ?? element.name).text);
	}

	const candidates = sourceFile.statements
		.filter(ts.isClassDeclaration)
		.filter(
			(statement) =>
				isExportedClass(statement) ||
				exportedNames.has(statement.name?.text ?? '')
		)
		.map((statement) => {
			const className = statement.name?.text ?? '';
			const related = sourceFile.statements
				.filter((other) =>
					statementReferencesClass(other, className, sourceFile)
				)
				.map((other) => other.getText(sourceFile));
			const text = [statement.getText(sourceFile), ...related].join('\n');

			return {
				className,
				hostsOutlet: ROUTER_OUTLET_PATTERN.test(text),
				isComponent: COMPONENT_MARKER_PATTERN.test(text)
			};
		})
		.filter((candidate) => candidate.className.length > 0);

	const components = candidates.filter((candidate) => candidate.isComponent);
	const outletHosts = components.filter((candidate) => candidate.hostsOutlet);
	// Nested routed children can host their own outlet; they are declared
	// before the page root that references them, so the last host wins.
	const outletHost = outletHosts.at(-1);
	if (outletHost) return outletHost.className;

	return components.at(-1)?.className ?? candidates[0]?.className ?? null;
};
