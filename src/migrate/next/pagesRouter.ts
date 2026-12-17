/* The Pages Router conversion (docs/NEXTJS_MIGRATION_PLAN.md).
 *
 * `pages/` becomes the file router's `routes/`, `pages/api/` becomes
 * `server/api/`, and `_app`/`_document` move to `shell/`. Each lands at the
 * depth it left, so most relative imports read the same; the rest are
 * rebased (imports.ts). A page's `getStaticProps`/`getServerSideProps`/
 * `getStaticPaths`, and what only they use, move to the route's
 * `.server.ts`, where the runtime adapters run them unchanged. The page's
 * default export is wrapped in `withNextPage` so `useRouter` knows its
 * route. API routes are registered in the generated server entry through
 * `nextApiRoute`.
 *
 * Pure: files in, a plan out. */

import { posix } from 'node:path';
import type TypeScript from 'typescript';
import { ts } from '../../utils/lazyTypescript';
import { convertNextConfig, type NextI18n, nextI18nOf } from './config';
import {
	pathAliasesOf,
	type RebaseEntry,
	rebaseImports,
	svgrImportsAsComponents,
	usesNextMdx,
	usesSvgr
} from './imports';
import { importsNextModule, rewriteNextSource } from './jsx';
import {
	declaredNames,
	fullRange,
	hasDefaultModifier,
	hasExportModifier,
	identifiersIn,
	type NextFinding,
	parseSource,
	type TextEdit,
	applyEdits
} from './source';

export const NEXT = '@absolutejs/absolute/next';
export const SCRIPT_RE = /\.(?:[cm]?[jt]sx?)$/;
const DATA_FUNCTIONS = [
	'getServerSideProps',
	'getStaticPaths',
	'getStaticProps'
] as const;

export type NextPlan = {
	/** Files that move as they are (not text: images, fonts), old path → new path. */
	copies: Record<string, string>;
	/** Repo-relative paths to remove (moved files' old paths included). */
	deletes: string[];
	findings: NextFinding[];
	/** What the conversion found, for the summary line. */
	summary: { apiRoutes: number; dataFunctions: number; pages: number };
	/** Repo-relative path → full new contents. */
	writes: Record<string, string>;
};

type RouteFile = {
	/** Next params that were `[...name]` or `[[...name]]`. */
	catchAll: string[];
	kind: 'api' | 'app' | 'document' | 'error' | 'not-found' | 'page';
	/** Optional catch-all: also serve the route's own path. */
	optional: boolean;
	/** The Next path, `/blog/[slug]`. */
	pattern: string;
	source: string;
	target: string;
};

export const join = (...parts: string[]) =>
	parts.filter((part) => part && part !== '.').join('/');

export const stripExtension = (path: string) => path.replace(SCRIPT_RE, '');

const patternOf = (relative: string) => {
	const segments = stripExtension(relative).split('/');
	if (segments[segments.length - 1] === 'index') segments.pop();

	return `/${segments.join('/')}`;
};

export const catchAllOf = (pattern: string) =>
	[...pattern.matchAll(/\[\[?\.\.\.([^\]]+)\]\]?/g)].map(
		(match) => match[1] ?? ''
	);

/* Route files keep JSX extensions: the file router reads .tsx and .jsx. */
const pageExtension = (path: string) =>
	/\.tsx?$/.test(path) ? '.tsx' : '.jsx';

const classify = (base: string, path: string): RouteFile | undefined => {
	const pagesDir = join(base, 'pages');
	if (!path.startsWith(`${pagesDir}/`) || !SCRIPT_RE.test(path))
		return undefined;
	const relative = path.slice(pagesDir.length + 1);
	const stem = stripExtension(relative);
	const pattern = patternOf(relative);
	const catchAll = catchAllOf(pattern);
	const optional = /\[\[\.\.\./.test(pattern);
	const routes = join(base, 'routes');
	if (relative.startsWith('api/')) {
		return {
			catchAll,
			kind: 'api',
			optional,
			pattern,
			source: path,
			target: join(base, 'server', relative)
		};
	}
	const special: Record<string, RouteFile['kind']> = {
		_app: 'app',
		_document: 'document',
		_error: 'error',
		'404': 'not-found',
		'500': 'error'
	};
	const kind = special[stem];
	if (kind === 'app' || kind === 'document') {
		return {
			catchAll,
			kind,
			optional,
			pattern,
			source: path,
			target: join(base, 'shell', `${stem}${pageExtension(path)}`)
		};
	}
	if (kind) {
		return {
			catchAll,
			kind,
			optional,
			pattern,
			source: path,
			target: join(routes, `${kind}${pageExtension(path)}`)
		};
	}
	const targetStem = stem.replace(/\[\[\.\.\.([^\]]+)\]\]/g, '[...$1]');

	return {
		catchAll,
		kind: 'page',
		optional,
		pattern,
		source: path,
		target: join(routes, `${targetStem}${pageExtension(path)}`)
	};
};

/* ---- Data functions: what moves to the route's `.server.ts`. ---- */

export type Split = { page: string; server?: string; dataFunctions: string[] };

const statementDeclaresData = (
	statement: TypeScript.Statement,
	names: readonly string[]
) =>
	hasExportModifier(statement) &&
	declaredNames(statement).some((name) => names.includes(name));

/* The names the kept statements use, each statement's own declarations aside. */
const namesUsedByOthers = (
	statements: readonly TypeScript.Statement[],
	removed: ReadonlySet<TypeScript.Statement>
) => {
	const used = new Set<string>();
	for (const statement of statements) {
		if (removed.has(statement) || ts.isImportDeclaration(statement))
			continue;
		const own = new Set(declaredNames(statement));
		for (const name of identifiersIn(statement))
			if (!own.has(name)) used.add(name);
	}

	return used;
};

/** Moves the named exports (the data functions), and what only they use,
 *  out of a page into its server module's text. */
export const splitDataFunctions = (
	path: string,
	text: string,
	findings: NextFinding[],
	names: readonly string[] = DATA_FUNCTIONS
): Split => {
	const source = parseSource(path, text);
	const statements = [...source.statements];
	const declaring = new Map<string, TypeScript.Statement>();
	for (const statement of statements) {
		if (ts.isImportDeclaration(statement)) continue;
		for (const name of declaredNames(statement))
			declaring.set(name, statement);
	}
	const dataStatements = new Set(
		statements.filter((statement) =>
			statementDeclaresData(statement, names)
		)
	);
	// `export { getStaticProps } from '../lib/posts'` re-exports.
	const reExports: {
		clause: TypeScript.NamedExports;
		names: string[];
		statement: TypeScript.ExportDeclaration;
	}[] = [];
	for (const statement of statements) {
		if (
			!ts.isExportDeclaration(statement) ||
			!statement.exportClause ||
			!ts.isNamedExports(statement.exportClause)
		)
			continue;
		const clause = statement.exportClause;
		const exported = clause.elements
			.map((element) => element.name.text)
			.filter((name) => names.includes(name));
		if (exported.length > 0)
			reExports.push({ clause, names: exported, statement });
	}
	if (dataStatements.size === 0 && reExports.length === 0)
		return { dataFunctions: [], page: text };
	/* `export { getStaticProps }` with no module names a local binding:
	   declared here (its declaration moves, as an exported one does) or
	   imported (the import goes with it, as another page's
	   `import Page, { getStaticProps } from './[...slug]'` does). */
	const localExports = reExports.filter(
		({ statement }) => !statement.moduleSpecifier
	);
	const importedData = new Set<string>();
	for (const { names: exported } of localExports)
		for (const name of exported) {
			const declaration = declaring.get(name);
			if (declaration) dataStatements.add(declaration);
			else importedData.add(name);
		}

	// Everything the data functions reach, transitively.
	const closure = new Set<TypeScript.Statement>(dataStatements);
	const pending = [...dataStatements];
	while (pending.length > 0) {
		const statement = pending.pop();
		if (!statement) break;
		identifiersIn(statement).forEach((name) => {
			const declaration = declaring.get(name);
			if (
				!declaration ||
				closure.has(declaration) ||
				hasDefaultModifier(declaration)
			)
				return;
			closure.add(declaration);
			pending.push(declaration);
		});
	}
	const serverNames = new Set<string>(importedData);
	for (const statement of closure)
		for (const name of identifiersIn(statement)) serverNames.add(name);

	const dataFunctions = [
		...new Set([
			...[...dataStatements]
				.flatMap(declaredNames)
				.filter((name) => names.includes(name)),
			...reExports.flatMap(({ names: exported }) => exported)
		])
	];

	// The server module: the imports it uses, then its statements in order.
	const serverParts: string[] = [];
	for (const statement of statements) {
		const imported = ts.isImportDeclaration(statement)
			? importForNames(statement, source, serverNames)
			: undefined;
		if (imported) serverParts.push(imported);
	}
	for (const { names: exported, statement } of reExports) {
		const from = statement.moduleSpecifier?.getText(source);
		serverParts.push(
			from
				? `import { ${exported.join(', ')} } from ${from};\nexport { ${exported.join(', ')} };`
				: `export { ${exported.join(', ')} };`
		);
	}
	for (const statement of statements)
		if (closure.has(statement))
			serverParts.push(
				statement.getFullText(source).replace(/^\s*\n/, '')
			);

	// The page: the data functions go, then what only they used.
	const removed = new Set<TypeScript.Statement>(dataStatements);
	const edits: TextEdit[] = [];
	for (const { clause, names: exported, statement } of reExports) {
		const { elements } = clause;
		const rest = elements.filter(
			(element) => !exported.includes(element.name.text)
		);
		if (rest.length === 0) removed.add(statement);
		else
			edits.push({
				end: statement.getEnd(),
				start: statement.getStart(source),
				text: `export { ${rest.map((element) => element.getText(source)).join(', ')} }${statement.moduleSpecifier ? ` from ${statement.moduleSpecifier.getText(source)}` : ''};`
			});
	}
	let changed = true;
	while (changed) {
		const used = namesUsedByOthers(statements, removed);
		const unused = [...closure].filter(
			(statement) =>
				!removed.has(statement) &&
				!hasExportModifier(statement) &&
				declaredNames(statement).every((name) => !used.has(name))
		);
		unused.forEach((statement) => removed.add(statement));
		changed = unused.length > 0;
	}
	const pageUses = new Set<string>();
	for (const statement of statements) {
		if (removed.has(statement) || ts.isImportDeclaration(statement))
			continue;
		for (const name of identifiersIn(statement)) pageUses.add(name);
	}
	for (const statement of removed)
		edits.push({ ...fullRange(statement), text: '' });
	for (const statement of statements) {
		if (!ts.isImportDeclaration(statement)) continue;
		const pruned = pruneImport(
			statement,
			source,
			(name) => serverNames.has(name) && !pageUses.has(name)
		);
		if (pruned !== undefined)
			edits.push({ ...fullRange(statement), text: pruned });
	}

	const stem = path.replace(/^.*\//, '').replace(SCRIPT_RE, '');
	const typeUses = dataFunctions.filter((name) => pageUses.has(name));
	let page = applyEdits(text, edits);
	if (typeUses.length > 0) {
		// `InferGetStaticPropsType<typeof getStaticProps>` still needs the name.
		page = insertAfterImports(
			path,
			page,
			`import type { ${typeUses.join(', ')} } from './${stem}.server';`
		);
	}
	if (names === DATA_FUNCTIONS && /\bgetInitialProps\b/.test(page)) {
		findings.push({
			file: path,
			message:
				'`getInitialProps` is not run; move it into a `getServerSideProps`.',
			severity: 'manual'
		});
	}

	return { dataFunctions, page, server: serverParts.join('\n') };
};

/** The import declaration restricted to `names`, or nothing if it gives none. */
const importForNames = (
	statement: TypeScript.ImportDeclaration,
	source: TypeScript.SourceFile,
	names: Set<string>
) => {
	const clause = statement.importClause;
	if (!clause) return undefined;
	const from = statement.moduleSpecifier.getText(source);
	const typeOnly = clause.isTypeOnly ? 'type ' : '';
	const parts: string[] = [];
	const defaultName =
		clause.name && names.has(clause.name.text)
			? clause.name.text
			: undefined;
	const bindings = clause.namedBindings;
	if (bindings && ts.isNamespaceImport(bindings)) {
		if (!names.has(bindings.name.text))
			return defaultName
				? `import ${typeOnly}${defaultName} from ${from};`
				: undefined;
		parts.push(`* as ${bindings.name.text}`);
	} else if (bindings && ts.isNamedImports(bindings)) {
		const kept = bindings.elements
			.filter((element) => names.has(element.name.text))
			.map((element) => element.getText(source));
		if (kept.length > 0) parts.push(`{ ${kept.join(', ')} }`);
	}
	if (!defaultName && parts.length === 0) return undefined;

	return `import ${typeOnly}${[defaultName, ...parts].filter(Boolean).join(', ')} from ${from};`;
};

/** The import without the names `drop` picks: undefined when unchanged, '' when it goes. */
const pruneImport = (
	statement: TypeScript.ImportDeclaration,
	source: TypeScript.SourceFile,
	drop: (name: string) => boolean
) => {
	const clause = statement.importClause;
	if (!clause) return undefined;
	const names = new Set<string>();
	if (clause.name) names.add(clause.name.text);
	const bindings = clause.namedBindings;
	if (bindings && ts.isNamespaceImport(bindings))
		names.add(bindings.name.text);
	if (bindings && ts.isNamedImports(bindings))
		for (const element of bindings.elements) names.add(element.name.text);
	const kept = new Set([...names].filter((name) => !drop(name)));
	if (kept.size === names.size) return undefined;
	if (kept.size === 0) return '';

	return `\n${importForNames(statement, source, kept) ?? ''}`;
};

export const insertAfterImports = (
	path: string,
	text: string,
	line: string
) => {
	const source = parseSource(path, text);
	const imports = source.statements.filter(ts.isImportDeclaration);
	const last = imports[imports.length - 1];
	if (!last) return `${line}\n${text}`;
	const end = last.getEnd();

	return `${text.slice(0, end)}\n${line}${text.slice(end)}`;
};

/* ---- The default export, wrapped so `useRouter` knows the route. ---- */

/* Where an anonymous `export default function` gets its name: after
 * `function` (or its `*`) or `class`. */
const nameAnchor = (
	statement: TypeScript.ClassDeclaration | TypeScript.FunctionDeclaration,
	source: TypeScript.SourceFile
) => {
	const keyword = statement
		.getChildren(source)
		.find(
			(child) =>
				child.kind === ts.SyntaxKind.FunctionKeyword ||
				child.kind === ts.SyntaxKind.ClassKeyword
		);
	const asterisk = ts.isFunctionDeclaration(statement)
		? statement.asteriskToken
		: undefined;

	return asterisk ?? keyword;
};

/* `export default function Page` → `function Page` and `export default withNextPage(Page…)`. */
const defaultDeclarationEdits = (
	statement: TypeScript.ClassDeclaration | TypeScript.FunctionDeclaration,
	source: TypeScript.SourceFile,
	text: string,
	call: (expression: string) => string
) => {
	const modifiers = (ts.getModifiers(statement) ?? []).filter(
		(modifier) =>
			modifier.kind === ts.SyntaxKind.ExportKeyword ||
			modifier.kind === ts.SyntaxKind.DefaultKeyword
	);
	const [first] = modifiers;
	const last = modifiers[modifiers.length - 1];
	if (!first || !last) return undefined;
	const name = statement.name?.text ?? 'NextPage';
	// The modifiers and the space after them.
	const end = /\s/.test(text[last.getEnd()] ?? '')
		? last.getEnd() + 1
		: last.getEnd();
	const edits: TextEdit[] = [
		{ end, start: first.getStart(source), text: '' }
	];
	const after = statement.name ? undefined : nameAnchor(statement, source);
	if (after)
		edits.push({
			end: after.getEnd(),
			start: after.getEnd(),
			text: ` ${name}`
		});
	edits.push({
		end: statement.getEnd(),
		start: statement.getEnd(),
		text: `\n\nexport default ${call(name)};`
	});

	return edits;
};

/* The edits that wrap a statement's default export, or undefined when it has none. */
const defaultExportEdits = (
	statement: TypeScript.Statement,
	source: TypeScript.SourceFile,
	text: string,
	call: (expression: string) => string
) => {
	if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
		const { expression } = statement;
		const edits: TextEdit[] = [
			{
				end: expression.getEnd(),
				start: expression.getStart(source),
				text: call(expression.getText(source))
			}
		];

		return edits;
	}
	if (!(
		(ts.isFunctionDeclaration(statement) ||
			ts.isClassDeclaration(statement)) &&
		hasDefaultModifier(statement)
	))
		return undefined;

	return defaultDeclarationEdits(statement, source, text, call);
};

/** `app`: the import specifier of the moved `_app`, from this page.
 *  `i18n`: next.config's, for `useRouter()`'s locales on a page with no
 *  data function to bring them. */
export const wrapDefaultExport = (
	path: string,
	text: string,
	pattern: string,
	findings: NextFinding[],
	app?: string,
	i18n?: NextI18n
) => {
	const source = parseSource(path, text);
	const appArgument = app ? ', NextApp' : '';
	const i18nArgument = i18n
		? `${app ? '' : ', undefined'}, ${JSON.stringify(i18n)}`
		: '';
	const call = (expression: string) =>
		`withNextPage(${expression}, ${JSON.stringify(pattern)}${appArgument}${i18nArgument})`;
	const edits: TextEdit[] = [];
	let wrapped = false;
	for (const statement of source.statements) {
		const statementEdits = defaultExportEdits(
			statement,
			source,
			text,
			call
		);
		if (!statementEdits) continue;
		edits.push(...statementEdits);
		wrapped = true;
	}
	if (!wrapped) {
		findings.push({
			file: path,
			message: 'No default export found to serve as the page.',
			severity: 'manual'
		});

		return text;
	}
	const imports = [
		`import { withNextPage } from '${NEXT}/router';`,
		...(app ? [`import NextApp from '${app}';`] : [])
	];

	return insertAfterImports(
		path,
		applyEdits(text, edits),
		imports.join('\n')
	);
};

/* ---- The whole project. ---- */

const routeInfo = (route: RouteFile, i18n?: NextI18n) => {
	const fields = [
		...(route.catchAll.length > 0
			? [`catchAll: ${JSON.stringify(route.catchAll)}`]
			: []),
		...(i18n ? [`i18n: ${JSON.stringify(i18n)}`] : []),
		`pattern: ${JSON.stringify(route.pattern)}`
	];

	return `{ ${fields.join(', ')} }`;
};

/* The route's server module keeps the page's language, and JSX if its
   data functions render any. */
export const serverExtension = (pagePath: string, serverText: string) => {
	const typed = /\.tsx?$/.test(pagePath);
	const jsx =
		/<[A-Za-z][\w.]*[\s/>]/.test(serverText) &&
		/\/>|<\/[A-Za-z]/.test(serverText);

	return `.server.${typed ? 'ts' : 'js'}${jsx ? 'x' : ''}`;
};

/* A server module importing another page (`import { getStaticProps }
   from './[...slug]'`) wants what moved to that page's server module. */
const pointAtServerModules = (
	writes: Record<string, string>,
	serverPaths: string[]
) => {
	const serverOfPage = new Map(
		serverPaths.map((path) => [path.replace(/\.server\.[jt]s$/, ''), path])
	);
	for (const serverPath of serverPaths) {
		const text = writes[serverPath];
		if (text === undefined) continue;
		const dir = posix.dirname(serverPath);
		writes[serverPath] = text.replace(
			/(\bfrom\s*)(['"])(\.{1,2}\/[^'"]+)\2/g,
			(whole, lead: string, quote: string, specifier: string) => {
				const bare = specifier.replace(/\.[jt]sx?$/, '');
				const page = posix.join(dir, bare);

				return serverOfPage.has(page) && !bare.endsWith('.server')
					? `${lead}${quote}${bare}.server${quote}`
					: whole;
			}
		);
	}
};

const serverModule = (route: RouteFile, split: Split, i18n?: NextI18n) => {
	const lines: string[] = [];
	const adapters: string[] = [];
	const exports: string[] = [];
	const has = (name: string) => split.dataFunctions.includes(name);
	if (has('getServerSideProps')) {
		adapters.push('fromGetServerSideProps');
		exports.push(
			'export const load = fromGetServerSideProps(getServerSideProps, ROUTE);'
		);
	} else if (has('getStaticProps')) {
		adapters.push('fromGetStaticProps');
		exports.push(
			'export const load = fromGetStaticProps(getStaticProps, ROUTE);'
		);
	} else {
		adapters.push('nextRouteLoad');
		exports.push('export const load = nextRouteLoad(ROUTE);');
	}
	if (has('getStaticPaths')) {
		adapters.push('fromGetStaticPaths');
		exports.push(
			'export const entries = fromGetStaticPaths(getStaticPaths, ROUTE);'
		);
	}
	lines.push(`import { ${adapters.join(', ')} } from '${NEXT}';`);
	if (split.server) lines.push(split.server.trimEnd());
	lines.push('', `const ROUTE = ${routeInfo(route, i18n)};`, ...exports, '');

	return lines.join('\n');
};

export const elysiaPath = (pattern: string) =>
	pattern
		.replace(/\/\[\[\.\.\.[^\]]+\]\]$/, '/*')
		.replace(/\[\.\.\.[^\]]+\]/g, '*')
		.replace(/\[([^\]]+)\]/g, ':$1');

/* `_document` renders on the server only, as in Next, when the browser
 * can hydrate the page without it: `<Main />` opens `<body>`, so the
 * browser half of `nextRootLayout` (next/app.browser.tsx) matches the
 * server's markup with `<body><div id="__next">`. Anything else in front
 * of it (a wrapper, a `<noscript>`) keeps the Document in the browser. */
const MAIN_OPENS_BODY = /<body\b[^>]*>\s*<Main\s*\/>/;

const mainOpensBody = (source: string) => MAIN_OPENS_BODY.test(source);

const rootLayoutSource = (
	layoutPath: string,
	document: { serverOnly: boolean; target: string } | undefined
) => {
	if (document === undefined)
		return [
			`import { nextRootLayout } from '${NEXT}/app';`,
			'',
			'export default nextRootLayout();',
			''
		].join('\n');
	const specifier = relativeSpecifier(layoutPath, document.target);
	if (document.serverOnly)
		return [
			`import { nextRootLayout } from '${NEXT}/app';`,
			'',
			'// Rendered on the server only, as in Next: the browser never loads it.',
			`export default nextRootLayout({ document: () => import('${specifier}') });`,
			''
		].join('\n');

	return [
		`import { nextRootLayout } from '${NEXT}/app';`,
		`import Document from '${specifier}';`,
		'',
		'export default nextRootLayout({ Document });',
		''
	].join('\n');
};

export const relativeSpecifier = (fromFile: string, toFile: string) => {
	const from = fromFile.split('/').slice(0, -1);
	const to = stripExtension(toFile).split('/');
	let common = 0;
	while (
		common < from.length &&
		common < to.length - 1 &&
		from[common] === to[common]
	)
		common += 1;
	const levelsUp = from.length - common;
	const rest = to.slice(common).join('/');

	return levelsUp === 0 ? `./${rest}` : `${'../'.repeat(levelsUp)}${rest}`;
};

const serverEntry = (entryPath: string, apis: RouteFile[]) => {
	const imports = apis.map(
		(route, index) =>
			`import api${index} from '${relativeSpecifier(entryPath, route.target)}';`
	);
	const mounts = apis.flatMap((route, index) => {
		const info = routeInfo(route);
		const paths = [elysiaPath(route.pattern)];
		if (route.optional)
			paths.unshift(
				route.pattern.replace(/\/\[\[\.\.\.[^\]]+\]\]$/, '') || '/'
			);

		return paths.map(
			(path) =>
				`\t.all(${JSON.stringify(path)}, nextApiRoute(api${index}, ${info}))`
		);
	});

	return [
		`import { fileRoutes, networking, prepare } from '@absolutejs/absolute';`,
		...(apis.length > 0 ? [`import { nextApiRoute } from '${NEXT}';`] : []),
		`import { Elysia } from 'elysia';`,
		`import { routeTree } from '${relativeSpecifier(entryPath, 'src/routes.gen.ts')}';`,
		...imports,
		'',
		'const { absolutejs, manifest } = await prepare();',
		'',
		'export const server = new Elysia()',
		'\t.use(absolutejs)',
		...mounts,
		'\t.use(fileRoutes(routeTree, manifest))',
		'\t.use(networking);',
		''
	].join('\n');
};

export type PagesRouterInput = {
	/** Every file of the project, repo-relative, node_modules excluded:
	 *  text files with their contents, others (images, fonts) with ''. */
	files: ReadonlyMap<string, string>;
	/** The framework version new dependencies are pinned to. */
	frameworkVersion: string;
	/** The Elysia version the framework expects. */
	elysiaVersion: string;
};

export const planPagesRouterConversion = ({
	elysiaVersion,
	files,
	frameworkVersion
}: PagesRouterInput): NextPlan => {
	const findings: NextFinding[] = [];
	const writes: Record<string, string> = {};
	const deletes: string[] = [];
	const base = [...files.keys()].some((path) => path.startsWith('src/pages/'))
		? 'src'
		: '.';
	const nextConfigPath = [...files.keys()].find((path) =>
		/^next\.config\.(?:[cm]?js|ts)$/.test(path)
	);
	const i18n = nextConfigPath
		? nextI18nOf(nextConfigPath, files.get(nextConfigPath) ?? '')
		: undefined;
	const routes = [...files.keys()].flatMap(
		(path) => classify(base, path) ?? []
	);
	const moved = new Map(routes.map((route) => [route.source, route.target]));
	let dataFunctions = 0;

	// Non-script files under pages/ (CSS beside a page) move with it. An
	// MDX page under `@next/mdx` is an MDX route here (`.md` too, as
	// `@next/mdx` reads it); Nextra's are its theme's, and stay.
	const copies: Record<string, string> = {};
	const fontFiles: Record<string, string> = {};
	const pagesDir = join(base, 'pages');
	const moveBesidePage = (path: string) => {
		const target = join(
			base,
			'routes',
			path.slice(pagesDir.length + 1).replace(/\.md$/, '.mdx')
		);
		moved.set(path, target);
		copies[path] = target;
	};
	const nextMdx = usesNextMdx(
		[...files].find(([path]) =>
			/^next\.config\.(?:[cm]?js|ts)$/.test(path)
		)?.[1]
	);
	for (const path of files.keys()) {
		if (!path.startsWith(`${pagesDir}/`) || SCRIPT_RE.test(path)) continue;
		if (/\.mdx?$/.test(path) && !nextMdx)
			findings.push({
				file: path,
				message:
					'An MDX page outside `@next/mdx` (Nextra) was not converted; move it under `routes/` as an `.mdx` route.',
				severity: 'manual'
			});
		else moveBesidePage(path);
	}

	// Generated server modules read their imports as the page did.
	const serverOf = new Map<string, string>();
	const app = routes.find((route) => route.kind === 'app');
	const appFrom = (target: string) =>
		app ? relativeSpecifier(target, app.target) : undefined;
	const errorCount = routes.filter((route) => route.kind === 'error').length;
	/* An optional catch-all page (`[[...slug]]`) also answers its parent folder. */
	const addOptionalCatchAllIndex = (route: RouteFile) => {
		const dir = route.target.slice(0, route.target.lastIndexOf('/'));
		const index = `${dir}/index${pageExtension(route.target)}`;
		if (routes.some((other) => other.target === index)) {
			findings.push({
				file: route.source,
				message: `An optional catch-all and an index page both serve \`${route.pattern.replace(/\/\[\[.*$/, '') || '/'}\`; the index page wins.`,
				severity: 'manual'
			});

			return;
		}
		const stem = route.target
			.slice(dir.length + 1)
			.replace(/\.[jt]sx$/, '');
		writes[index] = `export { default } from './${stem}';\n`;
		writes[index.replace(/\.[jt]sx$/, serverExtension(route.source, ''))] =
			`export * from './${stem}.server';\n`;
	};

	/* A page: its data functions move to the route's server module. */
	const convertPage = (route: RouteFile, rewrittenText: string) => {
		const split = splitDataFunctions(route.source, rewrittenText, findings);
		dataFunctions += split.dataFunctions.length;
		const text = wrapDefaultExport(
			route.source,
			split.page,
			route.pattern,
			findings,
			appFrom(route.target),
			i18n
		);
		const dynamic = route.pattern.includes('[');
		if (split.dataFunctions.length > 0 || dynamic) {
			const serverPath = route.target.replace(
				/\.[jt]sx$/,
				serverExtension(route.source, split.server ?? '')
			);
			writes[serverPath] = serverModule(route, split, i18n);
			serverOf.set(serverPath, route.source);
		}
		if (
			split.dataFunctions.includes('getStaticProps') &&
			/\brevalidate\s*:/.test(split.server ?? '')
		)
			findings.push({
				file: route.source,
				message:
					'`revalidate` (ISR) is not applied: the page renders on each request.',
				severity: 'converted'
			});
		if (route.optional) addOptionalCatchAllIndex(route);

		return text;
	};

	const convertRoute = (route: RouteFile) => {
		const original = files.get(route.source) ?? '';
		const rewritten = rewriteNextSource(route.source, original);
		findings.push(...rewritten.findings);
		Object.assign(fontFiles, rewritten.fontFiles);
		let { text } = rewritten;
		if (
			route.kind === 'error' &&
			errorCount > 1 &&
			route.source.includes('_error')
		) {
			findings.push({
				file: route.source,
				message:
					'`_error` and `500` both exist; `500` became `routes/error`, `_error` was left out.',
				severity: 'manual'
			});

			return;
		}
		if (route.kind === 'page') text = convertPage(route, text);
		if (route.kind === 'not-found')
			text = wrapDefaultExport(
				route.source,
				text,
				'/404',
				findings,
				appFrom(route.target)
			);
		if (route.kind === 'app' && /\bgetInitialProps\b/.test(text))
			findings.push({
				file: route.source,
				message:
					'`App.getInitialProps` is not run: pages get their data from their own `load`.',
				severity: 'manual'
			});
		if (route.kind === 'document' && /\bgetInitialProps\b/.test(text))
			findings.push({
				file: route.source,
				message:
					'`Document.getInitialProps` is not run (styled-components/emotion server styles need their framework setup).',
				severity: 'manual'
			});
		if (route.kind === 'api' && /export\s+const\s+config\b/.test(text))
			findings.push({
				file: route.source,
				message:
					"The API route's `config` (bodyParser, runtime) is not read: the body arrives parsed by content type.",
				severity: 'manual'
			});
		writes[route.target] = text;
	};
	for (const route of routes) convertRoute(route);

	// The root layout: the document (`_app` wraps each page instead).
	const document = routes.find((route) => route.kind === 'document');
	const layoutPath = join(base, 'routes', 'layout.tsx');
	writes[layoutPath] = rootLayoutSource(
		layoutPath,
		document && {
			serverOnly: mainOpensBody(writes[document.target] ?? ''),
			target: document.target
		}
	);

	const apis = routes.filter((route) => route.kind === 'api');
	const entryPath = 'src/backend/server.ts';
	if (files.has(entryPath))
		findings.push({
			file: entryPath,
			message:
				'A server entry already exists; the generated one was not written. Mount `fileRoutes` and the API routes in it.',
			severity: 'manual'
		});
	else writes[entryPath] = serverEntry(entryPath, apis);

	// Everything else in the project: rewrite next/* imports.
	for (const [path, text] of files) {
		if (
			moved.has(path) ||
			!SCRIPT_RE.test(path) ||
			path.startsWith('node_modules/') ||
			/(^|\/)next\.config\./.test(path)
		)
			continue;
		if (!importsNextModule(text)) continue;
		const rewritten = rewriteNextSource(path, text);
		findings.push(...rewritten.findings);
		Object.assign(fontFiles, rewritten.fontFiles);
		if (rewritten.changed) writes[path] = rewritten.text;
	}

	// Relative imports that crossed a move.
	const entries: RebaseEntry[] = [];
	for (const [source, target] of moved) {
		if (SCRIPT_RE.test(source))
			entries.push({
				newPath: target,
				oldPath: source,
				text: writes[target] ?? files.get(source) ?? ''
			});
	}
	for (const [serverPath, source] of serverOf)
		entries.push({
			newPath: serverPath,
			oldPath: source,
			text: writes[serverPath] ?? ''
		});
	for (const [path, text] of files) {
		if (
			moved.has(path) ||
			!SCRIPT_RE.test(path) ||
			path.startsWith('node_modules/')
		)
			continue;
		entries.push({
			newPath: path,
			oldPath: path,
			text: writes[path] ?? text
		});
	}
	for (const [path, text] of rebaseImports(
		entries,
		new Set(files.keys()),
		moved,
		pathAliasesOf(files.get('tsconfig.json') ?? files.get('jsconfig.json'))
	))
		writes[path] = text;
	// `@svgr` made each `.svg` import a component: `?component` here.
	const svgrConfig = [...files].find(([path]) =>
		/^next\.config\.(?:[cm]?js|ts)$/.test(path)
	)?.[1];
	if (usesSvgr(svgrConfig))
		entries.forEach(({ newPath, text }) => {
			const current = writes[newPath] ?? text;
			const converted = svgrImportsAsComponents(current);
			if (converted === current) return;
			writes[newPath] = converted;
			findings.push({
				file: newPath,
				message:
					'`.svg` imports were `@svgr` components; they import as `./file.svg?component`.',
				severity: 'converted'
			});
		});
	pointAtServerModules(writes, [...serverOf.keys()]);
	for (const [source, target] of moved) {
		if (!(target in writes) && !(source in copies))
			writes[target] = files.get(source) ?? '';
		deletes.push(source);
	}

	for (const [fontPath, publicPath] of Object.entries(fontFiles))
		copies[fontPath] = `public${publicPath}`;
	const project = projectFiles({
		base,
		elysiaVersion,
		files,
		findings,
		frameworkVersion,
		hasPublic: Object.keys(fontFiles).length > 0
	});
	Object.assign(writes, project.writes);
	deletes.push(...project.deletes);
	for (const path of ['next-env.d.ts'])
		if (files.has(path)) deletes.push(path);

	return {
		copies,
		deletes,
		findings,
		summary: {
			apiRoutes: apis.length,
			dataFunctions,
			pages: routes.filter((route) => route.kind === 'page').length
		},
		writes
	};
};

/* ---- package.json, tsconfig, absolute.config.ts, next.config. ---- */

const NEXT_PACKAGES = /^(next|eslint-config-next|@next\/.*)$/;

const indentOf = (text: string) => text.match(/^\{\s*\n([ \t]+)/)?.[1] ?? '  ';

const PLUGIN_PACKAGES =
	/^(nextra|nextra-theme-.*|next-auth|next-intl|@auth0\/nextjs-auth0|@sentry\/nextjs|@clerk\/nextjs|next-i18next|next-seo|next-themes|next-mdx-remote|@next-auth\/.*|next-sitemap|next-pwa|next-translate|@vercel\/.*)$/;
const SCRIPT_COMMANDS: Record<string, string> = {
	build: 'build',
	dev: 'dev',
	export: 'export',
	lint: 'eslint',
	start: 'start'
};

/* package.json with Next's packages out, the framework's in, and `next` scripts as `absolute`. */
const convertPackageJson = (
	pkgText: string,
	elysiaVersion: string,
	frameworkVersion: string,
	findings: NextFinding[],
	mdx = false
) => {
	const pkg: Record<string, Record<string, string> | undefined> =
		JSON.parse(pkgText);
	const dependencies: Record<string, string> = {
		...(pkg.dependencies ?? {})
	};
	const devDependencies: Record<string, string> = {
		...(pkg.devDependencies ?? {})
	};
	for (const group of [dependencies, devDependencies])
		for (const name of Object.keys(group))
			if (NEXT_PACKAGES.test(name)) Reflect.deleteProperty(group, name);
	dependencies['@absolutejs/absolute'] = frameworkVersion;
	dependencies.elysia = elysiaVersion;
	// MDX files compile with the project's own @mdx-js/mdx.
	if (mdx && !dependencies['@mdx-js/mdx'])
		devDependencies['@mdx-js/mdx'] = '^3.1.0';
	// React 19: `<title>`/`<meta>`/`<link>` hoisting replaces next/head.
	for (const name of ['react', 'react-dom']) dependencies[name] = '^19.2.0';
	for (const name of ['@types/react', '@types/react-dom']) {
		if (dependencies[name]) dependencies[name] = '^19.2.0';
		else if (devDependencies[name]) devDependencies[name] = '^19.2.0';
	}
	const scripts: Record<string, string> = { ...(pkg.scripts ?? {}) };
	for (const [name, command] of Object.entries(scripts)) {
		scripts[name] = command
			.replace(
				/(^|&&\s*|;\s*|\|\|\s*)next(?:\s+(build|dev|export|lint|start))?(?=\s|$)([^&;|]*)/g,
				(_match, lead: string, sub: string | undefined) =>
					`${lead}absolute ${SCRIPT_COMMANDS[sub ?? 'dev']}`
			)
			.trim();
	}
	const plugins = Object.keys({ ...dependencies, ...devDependencies }).filter(
		(name) => PLUGIN_PACKAGES.test(name)
	);
	if (plugins.length > 0) {
		findings.push({
			file: 'package.json',
			message: `Next-specific packages to replace or check: ${plugins.map((name) => `\`${name}\``).join(', ')}.`,
			severity: 'manual'
		});
	}
	const next: Record<string, Record<string, string> | undefined> = {
		...pkg,
		dependencies,
		devDependencies,
		scripts
	};
	if (Object.keys(devDependencies).length === 0)
		Reflect.deleteProperty(next, 'devDependencies');

	return `${JSON.stringify(next, null, indentOf(pkgText))}\n`;
};

const BABEL_CONFIGS = [
	'.babelrc',
	'.babelrc.json',
	'.babelrc.js',
	'.babelrc.cjs',
	'babel.config.js',
	'babel.config.json',
	'babel.config.cjs',
	'babel.config.mjs'
];

/* Bun builds the app and never runs Babel. A config holding only Next's
   own preset did what Bun does anyway, so it goes; any other preset or
   plugin (a syntax proposal, a CSS-in-JS transform, a macro) did something
   the converted app no longer gets, so it is left for a person to redo. */
const babelConfig = (
	files: ReadonlyMap<string, string>,
	findings: NextFinding[],
	deletes: string[]
) => {
	for (const path of BABEL_CONFIGS) {
		const text = files.get(path);
		if (text === undefined) continue;
		const named = [
			...new Set(
				[...text.matchAll(/['"]([@\w][^'"\s]*)['"]/g)]
					.map((match) => match[1] ?? '')
					.filter(
						(name) =>
							name !== 'presets' &&
							name !== 'plugins' &&
							name !== 'next/babel'
					)
			)
		];
		if (named.length === 0) deletes.push(path);
		else
			findings.push({
				file: path,
				message: `Babel does not run: Bun builds the app. Redo what these did (as a Bun plugin, or by rewriting the code that needs them): ${named.map((name) => `\`${name}\``).join(', ')}.`,
				severity: 'manual'
			});
	}
};

export const projectFiles = ({
	base,
	elysiaVersion,
	files,
	findings,
	frameworkVersion,
	hasPublic: needsPublic = false,
	islandRegistry
}: {
	hasPublic?: boolean;
	/** The island registry the App Router fallback wrote. */
	islandRegistry?: string;
	base: string;
	elysiaVersion: string;
	files: ReadonlyMap<string, string>;
	findings: NextFinding[];
	frameworkVersion: string;
}) => {
	const writes: Record<string, string> = {};
	const deletes: string[] = [];
	babelConfig(files, findings, deletes);
	const pkgText = files.get('package.json');
	if (pkgText)
		writes['package.json'] = convertPackageJson(
			pkgText,
			elysiaVersion,
			frameworkVersion,
			findings,
			[...files].some(
				([path, text]) =>
					(path.endsWith('.mdx') &&
						!path.includes('node_modules/')) ||
					(/^next\.config\.(?:[cm]?js|ts)$/.test(path) &&
						usesNextMdx(text))
			)
		);

	const tsconfigText = files.get('tsconfig.json');
	if (tsconfigText) {
		const parsed = ts.parseConfigFileTextToJson(
			'tsconfig.json',
			tsconfigText
		);
		const config: {
			compilerOptions?: Record<string, unknown>;
			include?: string[];
		} = parsed.config ?? {};
		const options: Record<string, unknown> = {
			...(config.compilerOptions ?? {})
		};
		options.jsx = 'react-jsx';
		Reflect.deleteProperty(options, 'plugins');
		if (options.incremental) Reflect.deleteProperty(options, 'incremental');
		const include = (config.include ?? []).filter(
			(entry) =>
				!entry.includes('next-env.d.ts') && !entry.includes('.next/')
		);
		writes['tsconfig.json'] =
			`${JSON.stringify({ ...config, compilerOptions: options, include }, null, indentOf(tsconfigText))}\n`;
	}

	const configPath = [...files.keys()].find((path) =>
		/^next\.config\.(?:[cm]?js|ts)$/.test(path)
	);
	const configText = configPath ? files.get(configPath) : undefined;
	const config =
		configPath && configText !== undefined
			? convertNextConfig(configPath, configText)
			: { complete: true, entries: [], findings: [] };
	findings.push(...config.findings);
	if (configPath && config.complete) deletes.push(configPath);

	const hasPublic =
		needsPublic ||
		[...files.keys()].some((path) => path.startsWith('public/'));
	// Next runs postcss.config by itself (Tailwind v3 needs it).
	const postcssPath = [...files.keys()].find((path) =>
		/^postcss\.config\.(?:[cm]?js|ts)$/.test(path)
	);
	/* Tailwind v3's `content` and Panda's `include` name the files to scan
	 * for class names, and pages/ and app/ moved: scanning the old folders
	 * found no classes, so the styles were never generated (panda-css
	 * rendered unstyled). app/ stays in the glob for what is left there. */
	for (const scannerPath of [...files.keys()].filter((path) =>
		/^(?:tailwind|panda)\.config\.(?:[cm]?js|ts)$/.test(path)
	)) {
		const scannerText = files.get(scannerPath) ?? '';
		const moved = scannerText
			.replace(/(['"`])(\.\/)?(src\/)?pages\//g, '$1$2$3{routes,shell}/')
			.replace(/(['"`])(\.\/)?(src\/)?app\//g, '$1$2$3{app,routes}/');
		if (moved !== scannerText) writes[scannerPath] = moved;
	}
	const entries = [
		"buildDirectory: 'build'",
		'fileRoutes: true',
		...config.entries,
		...(islandRegistry
			? [`islands: { registry: '${islandRegistry}' }`]
			: []),
		...(postcssPath ? [`postcss: { config: './${postcssPath}' }`] : []),
		...(hasPublic ? ["publicDirectory: 'public'"] : []),
		// Next inlines NEXT_PUBLIC_* into browser code; other variables read as undefined there.
		"publicEnv: 'NEXT_PUBLIC_'",
		`reactDirectory: '${base}'`
	];
	writes['absolute.config.ts'] = [
		"import { defineConfig } from '@absolutejs/absolute';",
		'',
		'export default defineConfig({',
		entries.map((entry) => `\t${entry}`).join(',\n'),
		'});',
		''
	].join('\n');

	return { deletes, writes };
};
