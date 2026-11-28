/* Build-time static analysis pass that walks project source looking for
 * page handler calls flagged `client: 'none'` — `handleVuePageRequest`,
 * `handleSveltePageRequest`, `handleAngularPageRequest` and
 * `handleReactPageRequest` — and returns, per framework, the set of page
 * names the build should treat as server-only.
 *
 * Server-only pages keep their server bundle (used by the request handler)
 * and their CSS, but skip the client hydration index and the page client
 * bundle — no `<script type="module">` ships, no manifest entry is
 * emitted, and the client pass never sees them.
 *
 * Heuristic: a CallExpression naming one of those handlers (bare or via
 * property access) whose first argument is an ObjectLiteralExpression
 * containing `client: 'none'` and the page's name:
 *   - Vue, Svelte, Angular: `pagePath: asset(manifest, '<Name>')`.
 *   - React: `index: asset(manifest, '<Name>Index')`, or, since a page that
 *     does not hydrate needs no index, `Page: <Component>`, named after the
 *     file the component is imported from (the build names a React page's
 *     index after its file).
 * Each string may be a literal or a `const` declared in the same file
 * (`const CLIENT = 'none'`, `as const` and `satisfies` included, and the
 * shorthand `{ client }`). Anything else (an import, a function call, a
 * `let`) can't be known at build time; that page keeps its client bundle,
 * which still works, it just isn't trimmed.
 *
 * Names are the manifest keys: the PascalCased basename of the page's
 * source for Vue, Svelte and Angular, the file's basename for React. */

import { readdirSync, readFileSync, type Dirent } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type TS from 'typescript';
import { ts } from '../utils/lazyTypescript';
import { createStampedFileCache } from './stampedFileCache';

const SKIP_DIRS = new Set([
	'.absolutejs',
	'.generated',
	'.git',
	'.next',
	'.svelte-kit',
	'.vercel',
	'build',
	'compiled',
	'dist',
	'node_modules'
]);

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts']);

const getScriptKind = (filePath: string) => {
	if (filePath.endsWith('.tsx')) return ts.ScriptKind.TSX;

	return ts.ScriptKind.TS;
};

const hasSourceExtension = (filePath: string) => {
	const idx = filePath.lastIndexOf('.');
	if (idx === -1) return false;

	return SOURCE_EXTENSIONS.has(filePath.slice(idx));
};

const readEntries = (dir: string) => {
	try {
		return readdirSync(dir, { encoding: 'utf-8', withFileTypes: true });
	} catch {
		return [];
	}
};

const isScannedDirectory = (entry: Dirent) =>
	entry.isDirectory() &&
	!SKIP_DIRS.has(entry.name) &&
	!entry.name.startsWith('.');

const collectSourceFiles = (root: string) => {
	const out: string[] = [];
	const stack: string[] = [root];

	while (stack.length > 0) {
		const dir = stack.pop();
		if (!dir) continue;
		const entries = readEntries(dir);
		entries
			.filter(isScannedDirectory)
			.forEach((entry) => stack.push(join(dir, entry.name)));
		entries
			.filter(
				(entry) =>
					!entry.isDirectory() &&
					entry.isFile() &&
					hasSourceExtension(entry.name)
			)
			.forEach((entry) => out.push(join(dir, entry.name)));
	}

	return out;
};

type ServerOnlyFramework = 'angular' | 'react' | 'svelte' | 'vue';

const HANDLER_FRAMEWORKS: Record<string, ServerOnlyFramework> = {
	handleAngularPageRequest: 'angular',
	handleReactPageRequest: 'react',
	handleSveltePageRequest: 'svelte',
	handleVuePageRequest: 'vue'
};

const HANDLER_NAMES = Object.keys(HANDLER_FRAMEWORKS);

const isServerOnlyFramework = (value: string): value is ServerOnlyFramework =>
	Object.values(HANDLER_FRAMEWORKS).some((framework) => framework === value);

const fileMayContainHandler = (source: string) =>
	HANDLER_NAMES.some((name) => source.includes(name));

/* The framework a page handler call is for, when `expression` names one. */
const handlerFrameworkOf = (expression: TS.Expression) => {
	if (ts.isIdentifier(expression)) return HANDLER_FRAMEWORKS[expression.text];
	if (
		ts.isPropertyAccessExpression(expression) &&
		ts.isIdentifier(expression.name)
	)
		return HANDLER_FRAMEWORKS[expression.name.text];

	return undefined;
};

const getPropertyName = (name: TS.PropertyName) => {
	if (ts.isIdentifier(name) || ts.isStringLiteral(name)) {
		return name.text;
	}

	return null;
};

/** Same-file `const NAME = '<string>'` bindings. A name declared more than
 *  once with different values (shadowing) maps to null: unknown. */
type ConstStrings = Map<string, string | null>;

const unwrapExpression = (node: TS.Expression): TS.Expression => {
	if (
		ts.isAsExpression(node) ||
		ts.isSatisfiesExpression(node) ||
		ts.isParenthesizedExpression(node) ||
		ts.isTypeAssertionExpression(node)
	) {
		return unwrapExpression(node.expression);
	}

	return node;
};

const readLiteral = (node: TS.Expression) => {
	const inner = unwrapExpression(node);
	if (
		ts.isStringLiteral(inner) ||
		ts.isNoSubstitutionTemplateLiteral(inner)
	) {
		return inner.text;
	}

	return null;
};

const isConstDeclaration = (declaration: TS.VariableDeclaration) =>
	ts.isVariableDeclarationList(declaration.parent) &&
	(declaration.parent.flags & ts.NodeFlags.Const) !== 0;

const collectConstStrings = (sourceFile: TS.SourceFile) => {
	const constants: ConstStrings = new Map();
	const visit = (node: TS.Node) => {
		if (
			ts.isVariableDeclaration(node) &&
			ts.isIdentifier(node.name) &&
			node.initializer &&
			isConstDeclaration(node)
		) {
			const name = node.name.text;
			const value = readLiteral(node.initializer);
			const known = constants.has(name);
			constants.set(
				name,
				known && constants.get(name) !== value ? null : value
			);
		}
		ts.forEachChild(node, visit);
	};
	ts.forEachChild(sourceFile, visit);

	return constants;
};

/** Same-file import bindings: local name → module specifier. */
type ImportSources = Map<string, string>;

const collectImportSources = (sourceFile: TS.SourceFile) => {
	const sources: ImportSources = new Map();
	for (const statement of sourceFile.statements) {
		if (
			!ts.isImportDeclaration(statement) ||
			!ts.isStringLiteral(statement.moduleSpecifier)
		)
			continue;
		const specifier = statement.moduleSpecifier.text;
		const clause = statement.importClause;
		if (clause?.name) sources.set(clause.name.text, specifier);
		const bindings = clause?.namedBindings;
		if (bindings && ts.isNamedImports(bindings))
			bindings.elements.forEach((element) =>
				sources.set(element.name.text, specifier)
			);
	}

	return sources;
};

/* A React page is named after its file: the module its component is
 * imported from, without the extension. */
const reactPageNameOf = (value: TS.Expression, imports: ImportSources) => {
	const inner = unwrapExpression(value);
	if (!ts.isIdentifier(inner)) return null;
	const specifier = imports.get(inner.text);
	if (!specifier) return null;
	const file = basename(specifier);

	return file.slice(0, file.length - extname(file).length) || file;
};

const readStringValue = (node: TS.Expression, constants: ConstStrings) => {
	const inner = unwrapExpression(node);
	if (ts.isIdentifier(inner)) return constants.get(inner.text) ?? null;

	return readLiteral(inner);
};

const isAssetCall = (node: TS.Expression) => {
	if (!ts.isCallExpression(node)) return false;
	if (!ts.isIdentifier(node.expression)) return false;

	return node.expression.text === 'asset';
};

/* `asset(manifest, '<Name>')` is the convention — the second argument
 *  is the literal manifest key. We deliberately accept any first arg
 *  (typically `manifest`, but a user could rename it) and only read
 *  the literal second arg. Non-literal second args make the page
 *  un-resolvable at build time; fall back to keeping the client bundle. */
const extractAssetLiteralKey = (
	call: TS.CallExpression,
	constants: ConstStrings
) => {
	if (call.arguments.length < 2) return null;
	const [, keyArg] = call.arguments;
	if (!keyArg) return null;

	return readStringValue(keyArg, constants);
};

const extractPagePathAssetKey = (
	initializer: TS.Expression,
	constants: ConstStrings
) => {
	if (!isAssetCall(initializer)) return null;
	if (!ts.isCallExpression(initializer)) return null;

	return extractAssetLiteralKey(initializer, constants);
};

/** The property's name and value expression; `{ client }` reads the
 *  same-file binding named `client`. */
const readProperty = (property: TS.ObjectLiteralElementLike) => {
	if (ts.isShorthandPropertyAssignment(property)) {
		return { name: property.name.text, value: property.name };
	}
	if (!ts.isPropertyAssignment(property)) return null;
	const name = getPropertyName(property.name);

	return name ? { name, value: property.initializer } : null;
};

type FileBindings = { constants: ConstStrings; imports: ImportSources };

const INDEX_SUFFIX = 'Index';

/* The page name in a React handler's `index: asset(manifest, '<Name>Index')`. */
const reactIndexName = (key: string | null) =>
	key?.endsWith(INDEX_SUFFIX) ? key.slice(0, -INDEX_SUFFIX.length) : null;

const extractPageRegistration = (
	framework: ServerOnlyFramework,
	objectLiteral: TS.ObjectLiteralExpression,
	{ constants, imports }: FileBindings
) => {
	let hasClientNone = false;
	let pageName: string | null = null;
	let reactComponentName: string | null = null;

	for (const element of objectLiteral.properties) {
		const property = readProperty(element);
		if (!property) continue;

		if (property.name === 'client')
			hasClientNone =
				readStringValue(property.value, constants) === 'none';
		if (property.name === 'pagePath' && framework !== 'react')
			pageName = extractPagePathAssetKey(property.value, constants);
		if (property.name === 'index' && framework === 'react')
			pageName = reactIndexName(
				extractPagePathAssetKey(property.value, constants)
			);
		if (property.name === 'Page' && framework === 'react')
			reactComponentName = reactPageNameOf(property.value, imports);
	}

	return { name: pageName ?? reactComponentName, serverOnly: hasClientNone };
};

/* A page that cannot be named: a registration the scan cannot read. */
const UNKNOWN_PAGE = '*';

/* Every page handler call, as `<none|auto>:<framework>:<name>`: whether it
 * says `client: 'none'`, and the page it names (`*` when the scan cannot
 * tell which). A page is server-only only if no call renders it with a
 * client, so the calls that do are recorded too: the same page served
 * hydrated on one route and not on another keeps its bundle. */
const pageOfCall = (node: TS.Node, bindings: FileBindings) => {
	if (!ts.isCallExpression(node)) return null;
	const framework = handlerFrameworkOf(node.expression);
	if (!framework) return null;
	const [firstArg] = node.arguments;
	const page =
		firstArg && ts.isObjectLiteralExpression(firstArg)
			? extractPageRegistration(framework, firstArg, bindings)
			: { name: null, serverOnly: false };
	if (page.serverOnly && !page.name) return null;

	return `${page.serverOnly ? 'none' : 'auto'}:${framework}:${page.name ?? UNKNOWN_PAGE}`;
};

const extractFromFile = (filePath: string) => {
	const out = new Set<string>();
	let source: string;
	try {
		source = readFileSync(filePath, 'utf-8');
	} catch {
		return [];
	}

	if (!fileMayContainHandler(source)) return [];

	const sourceFile = ts.createSourceFile(
		filePath,
		source,
		ts.ScriptTarget.Latest,
		true,
		getScriptKind(filePath)
	);

	const bindings: FileBindings = {
		constants: collectConstStrings(sourceFile),
		imports: collectImportSources(sourceFile)
	};
	const visit = (node: TS.Node) => {
		const page = pageOfCall(node, bindings);
		if (page) out.add(page);
		ts.forEachChild(node, visit);
	};

	ts.forEachChild(sourceFile, visit);

	return [...out];
};

/* Dev builds pages on demand, so this whole-project walk reruns on every
 * page open against an unchanged tree. The walk stays (it is a few
 * milliseconds and it is what makes the memo sound); only the per-file
 * read + `ts.createSourceFile` is reused while a file's `(mtimeMs, size)`
 * stamp holds. Each cached value is purely content-derived, so the union
 * below is identical to an uncached scan. See `stampedFileCache.ts`. */
const ssrOnlyNameCache = createStampedFileCache<string[]>();

/** The pages a project registers with `client: 'none'`, by framework, as
 *  manifest names. Walks every TypeScript source file under
 *  `projectRoot`.
 *
 *  `memoise` is set for dev builds only; a production build scans once and
 *  opts out so it pays no stat pass. */
export const scanServerOnlyPages = (projectRoot: string, memoise = false) => {
	const files = collectSourceFiles(projectRoot);
	const pages: Record<ServerOnlyFramework, Set<string>> = {
		angular: new Set(),
		react: new Set(),
		svelte: new Set(),
		vue: new Set()
	};

	const hydrated: Record<ServerOnlyFramework, Set<string>> = {
		angular: new Set(),
		react: new Set(),
		svelte: new Set(),
		vue: new Set()
	};

	const record = (registration: string) => {
		const [mode = '', framework = '', ...rest] = registration.split(':');
		if (!isServerOnlyFramework(framework)) return;
		(mode === 'none' ? pages : hydrated)[framework].add(rest.join(':'));
	};

	for (const file of files) {
		const found = memoise
			? ssrOnlyNameCache.read(file, () => extractFromFile(file))
			: extractFromFile(file);
		found.forEach(record);
	}
	if (memoise) ssrOnlyNameCache.endPass();

	// A page also rendered with a client keeps its bundle; a hydrated
	// registration the scan could not name might be any page, so then the
	// framework's pages all keep theirs.
	for (const framework of Object.keys(pages))
		if (isServerOnlyFramework(framework)) {
			const rendered = hydrated[framework];
			pages[framework] = rendered.has(UNKNOWN_PAGE)
				? new Set()
				: new Set(
						[...pages[framework]].filter(
							(name) => !rendered.has(name)
						)
					);
		}

	return pages;
};
