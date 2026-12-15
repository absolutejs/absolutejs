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

import type TypeScript from 'typescript';
import { ts } from '../../utils/lazyTypescript';
import { type RebaseEntry, rebaseImports } from './imports';
import { rewriteNextSource } from './jsx';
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

const NEXT = '@absolutejs/absolute/next';
const SCRIPT_RE = /\.(?:[cm]?[jt]sx?)$/;
const DATA_FUNCTIONS = ['getServerSideProps', 'getStaticPaths', 'getStaticProps'] as const;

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

const join = (...parts: string[]) => parts.filter((part) => part && part !== '.').join('/');

const stripExtension = (path: string) => path.replace(SCRIPT_RE, '');

const patternOf = (relative: string) => {
	const segments = stripExtension(relative).split('/');
	if (segments[segments.length - 1] === 'index') segments.pop();

	return `/${segments.join('/')}`;
};

const catchAllOf = (pattern: string) => [...pattern.matchAll(/\[\[?\.\.\.([^\]]+)\]\]?/g)].map((match) => match[1] ?? '');

/* Route files keep JSX extensions: the file router reads .tsx and .jsx. */
const pageExtension = (path: string) => (/\.tsx?$/.test(path) ? '.tsx' : '.jsx');

const classify = (base: string, path: string): RouteFile | undefined => {
	const pagesDir = join(base, 'pages');
	if (!path.startsWith(`${pagesDir}/`) || !SCRIPT_RE.test(path)) return undefined;
	const relative = path.slice(pagesDir.length + 1);
	const stem = stripExtension(relative);
	const pattern = patternOf(relative);
	const catchAll = catchAllOf(pattern);
	const optional = /\[\[\.\.\./.test(pattern);
	const routes = join(base, 'routes');
	if (relative.startsWith('api/')) {
		return { catchAll, kind: 'api', optional, pattern, source: path, target: join(base, 'server', relative) };
	}
	const special: Record<string, RouteFile['kind']> = { '404': 'not-found', '500': 'error', _app: 'app', _document: 'document', _error: 'error' };
	const kind = special[stem];
	if (kind === 'app' || kind === 'document') {
		return { catchAll, kind, optional, pattern, source: path, target: join(base, 'shell', `${stem}${pageExtension(path)}`) };
	}
	if (kind) {
		return { catchAll, kind, optional, pattern, source: path, target: join(routes, `${kind}${pageExtension(path)}`) };
	}
	const targetStem = stem.replace(/\[\[\.\.\.([^\]]+)\]\]/g, '[...$1]');

	return { catchAll, kind: 'page', optional, pattern, source: path, target: join(routes, `${targetStem}${pageExtension(path)}`) };
};

/* ---- Data functions: what moves to the route's `.server.ts`. ---- */

type Split = { page: string; server?: string; dataFunctions: string[] };

const statementDeclaresData = (statement: TypeScript.Statement) =>
	hasExportModifier(statement) && declaredNames(statement).some((name) => (DATA_FUNCTIONS as readonly string[]).includes(name));

const splitDataFunctions = (path: string, text: string, findings: NextFinding[]): Split => {
	const source = parseSource(path, text);
	const statements = [...source.statements];
	const declaring = new Map<string, TypeScript.Statement>();
	for (const statement of statements) {
		if (ts.isImportDeclaration(statement)) continue;
		for (const name of declaredNames(statement)) declaring.set(name, statement);
	}
	const dataStatements = new Set(statements.filter(statementDeclaresData));
	// `export { getStaticProps } from '../lib/posts'` re-exports.
	const reExports: { names: string[]; statement: TypeScript.ExportDeclaration }[] = [];
	for (const statement of statements) {
		if (!ts.isExportDeclaration(statement) || !statement.exportClause || !ts.isNamedExports(statement.exportClause)) continue;
		const names = statement.exportClause.elements
			.map((element) => element.name.text)
			.filter((name) => (DATA_FUNCTIONS as readonly string[]).includes(name));
		if (names.length > 0) reExports.push({ names, statement });
	}
	if (dataStatements.size === 0 && reExports.length === 0) return { dataFunctions: [], page: text };

	// Everything the data functions reach, transitively.
	const closure = new Set<TypeScript.Statement>(dataStatements);
	const pending = [...dataStatements];
	while (pending.length > 0) {
		const statement = pending.pop();
		if (!statement) break;
		for (const name of identifiersIn(statement)) {
			const declaration = declaring.get(name);
			if (!declaration || closure.has(declaration) || hasDefaultModifier(declaration)) continue;
			closure.add(declaration);
			pending.push(declaration);
		}
	}
	const serverNames = new Set<string>();
	for (const statement of closure) for (const name of identifiersIn(statement)) serverNames.add(name);

	const dataFunctions = [
		...[...dataStatements].flatMap(declaredNames).filter((name) => (DATA_FUNCTIONS as readonly string[]).includes(name)),
		...reExports.flatMap(({ names }) => names)
	];

	// The server module: the imports it uses, then its statements in order.
	const serverParts: string[] = [];
	for (const statement of statements) {
		if (ts.isImportDeclaration(statement)) {
			const imported = importForNames(statement, source, serverNames);
			if (imported) serverParts.push(imported);
		}
	}
	for (const { names, statement } of reExports) {
		const from = statement.moduleSpecifier?.getText(source);
		serverParts.push(`import { ${names.join(', ')} } from ${from};\nexport { ${names.join(', ')} };`);
	}
	for (const statement of statements) {
		if (closure.has(statement)) serverParts.push(statement.getFullText(source).replace(/^\s*\n/, ''));
	}

	// The page: the data functions go, then what only they used.
	const removed = new Set<TypeScript.Statement>(dataStatements);
	const edits: TextEdit[] = [];
	for (const { names, statement } of reExports) {
		const elements = (statement.exportClause as TypeScript.NamedExports).elements;
		const rest = elements.filter((element) => !names.includes(element.name.text));
		if (rest.length === 0) removed.add(statement);
		else edits.push({ end: statement.getEnd(), start: statement.getStart(source), text: `export { ${rest.map((element) => element.getText(source)).join(', ')} } from ${statement.moduleSpecifier?.getText(source)};` });
	}
	let changed = true;
	while (changed) {
		changed = false;
		const used = new Set<string>();
		for (const statement of statements) {
			if (removed.has(statement) || ts.isImportDeclaration(statement)) continue;
			const own = new Set(declaredNames(statement));
			for (const name of identifiersIn(statement)) if (!own.has(name)) used.add(name);
		}
		for (const statement of closure) {
			if (removed.has(statement) || hasExportModifier(statement)) continue;
			if (declaredNames(statement).every((name) => !used.has(name))) {
				removed.add(statement);
				changed = true;
			}
		}
	}
	const pageUses = new Set<string>();
	for (const statement of statements) {
		if (removed.has(statement) || ts.isImportDeclaration(statement)) continue;
		for (const name of identifiersIn(statement)) pageUses.add(name);
	}
	for (const statement of removed) edits.push({ ...fullRange(statement), text: '' });
	for (const statement of statements) {
		if (!ts.isImportDeclaration(statement)) continue;
		const pruned = pruneImport(statement, source, (name) => serverNames.has(name) && !pageUses.has(name));
		if (pruned !== undefined) edits.push({ ...fullRange(statement), text: pruned });
	}

	const stem = path.replace(/^.*\//, '').replace(SCRIPT_RE, '');
	const typeUses = dataFunctions.filter((name) => pageUses.has(name));
	let page = applyEdits(text, edits);
	if (typeUses.length > 0) {
		// `InferGetStaticPropsType<typeof getStaticProps>` still needs the name.
		page = insertAfterImports(path, page, `import type { ${typeUses.join(', ')} } from './${stem}.server';`);
	}
	if (/\bgetInitialProps\b/.test(page)) {
		findings.push({ file: path, message: '`getInitialProps` is not run; move it into a `getServerSideProps`.', severity: 'manual' });
	}

	return { dataFunctions, page, server: serverParts.join('\n') };
};

/** The import declaration restricted to `names`, or nothing if it gives none. */
const importForNames = (statement: TypeScript.ImportDeclaration, source: TypeScript.SourceFile, names: Set<string>) => {
	const clause = statement.importClause;
	if (!clause) return undefined;
	const from = statement.moduleSpecifier.getText(source);
	const typeOnly = clause.isTypeOnly ? 'type ' : '';
	const parts: string[] = [];
	const defaultName = clause.name && names.has(clause.name.text) ? clause.name.text : undefined;
	const bindings = clause.namedBindings;
	if (bindings && ts.isNamespaceImport(bindings)) {
		if (!names.has(bindings.name.text)) return defaultName ? `import ${typeOnly}${defaultName} from ${from};` : undefined;
		parts.push(`* as ${bindings.name.text}`);
	} else if (bindings) {
		const kept = bindings.elements.filter((element) => names.has(element.name.text)).map((element) => element.getText(source));
		if (kept.length > 0) parts.push(`{ ${kept.join(', ')} }`);
	}
	if (!defaultName && parts.length === 0) return undefined;

	return `import ${typeOnly}${[defaultName, ...parts].filter(Boolean).join(', ')} from ${from};`;
};

/** The import without the names `drop` picks: undefined when unchanged, '' when it goes. */
const pruneImport = (statement: TypeScript.ImportDeclaration, source: TypeScript.SourceFile, drop: (name: string) => boolean) => {
	const clause = statement.importClause;
	if (!clause) return undefined;
	const names = new Set<string>();
	if (clause.name) names.add(clause.name.text);
	const bindings = clause.namedBindings;
	if (bindings && ts.isNamespaceImport(bindings)) names.add(bindings.name.text);
	if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) names.add(element.name.text);
	const kept = new Set([...names].filter((name) => !drop(name)));
	if (kept.size === names.size) return undefined;
	if (kept.size === 0) return '';

	return `\n${importForNames(statement, source, kept) ?? ''}`;
};

const insertAfterImports = (path: string, text: string, line: string) => {
	const source = parseSource(path, text);
	const imports = source.statements.filter(ts.isImportDeclaration);
	const last = imports[imports.length - 1];
	if (!last) return `${line}\n${text}`;
	const end = last.getEnd();

	return `${text.slice(0, end)}\n${line}${text.slice(end)}`;
};

/* ---- The default export, wrapped so `useRouter` knows the route. ---- */

const wrapDefaultExport = (path: string, text: string, pattern: string, findings: NextFinding[]) => {
	const source = parseSource(path, text);
	const call = (expression: string) => `withNextPage(${expression}, ${JSON.stringify(pattern)})`;
	const edits: TextEdit[] = [];
	let wrapped = false;
	for (const statement of source.statements) {
		if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
			const expression = statement.expression;
			edits.push({ end: expression.getEnd(), start: expression.getStart(source), text: call(expression.getText(source)) });
			wrapped = true;
		} else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && hasDefaultModifier(statement)) {
			const modifiers = (ts.getModifiers(statement) ?? []).filter(
				(modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword || modifier.kind === ts.SyntaxKind.DefaultKeyword
			);
			const first = modifiers[0];
			const last = modifiers[modifiers.length - 1];
			if (!first || !last) continue;
			const name = statement.name?.text ?? 'NextPage';
			edits.push({ end: last.getEnd(), start: first.getStart(source), text: '' });
			if (!statement.name) {
				const keyword = statement.getChildren(source).find(
					(child) => child.kind === ts.SyntaxKind.FunctionKeyword || child.kind === ts.SyntaxKind.ClassKeyword
				);
				const asterisk = ts.isFunctionDeclaration(statement) ? statement.asteriskToken : undefined;
				const after = asterisk ?? keyword;
				if (after) edits.push({ end: after.getEnd(), start: after.getEnd(), text: ` ${name}` });
			}
			edits.push({ end: statement.getEnd(), start: statement.getEnd(), text: `\n\nexport default ${call(name)};` });
			wrapped = true;
		}
	}
	if (!wrapped) {
		findings.push({ file: path, message: 'No default export found to serve as the page.', severity: 'manual' });

		return text;
	}
	if (/\.getLayout\b/.test(text)) {
		findings.push({ file: path, message: '`Page.getLayout` is not applied (the page reaches `_app` through the layout); wrap the page in its layout directly.', severity: 'manual' });
	}

	return insertAfterImports(path, applyEdits(text, edits), `import { withNextPage } from '${NEXT}/router';`);
};

/* ---- The whole project. ---- */

const routeInfo = (route: RouteFile) =>
	route.catchAll.length > 0
		? `{ catchAll: ${JSON.stringify(route.catchAll)}, pattern: ${JSON.stringify(route.pattern)} }`
		: `{ pattern: ${JSON.stringify(route.pattern)} }`;

const serverModule = (route: RouteFile, split: Split) => {
	const lines: string[] = [];
	const adapters: string[] = [];
	const exports: string[] = [];
	const has = (name: string) => split.dataFunctions.includes(name);
	if (has('getServerSideProps')) {
		adapters.push('fromGetServerSideProps');
		exports.push('export const load = fromGetServerSideProps(getServerSideProps, ROUTE);');
	} else if (has('getStaticProps')) {
		adapters.push('fromGetStaticProps');
		exports.push('export const load = fromGetStaticProps(getStaticProps, ROUTE);');
	} else {
		adapters.push('nextRouteLoad');
		exports.push('export const load = nextRouteLoad(ROUTE);');
	}
	if (has('getStaticPaths')) {
		adapters.push('fromGetStaticPaths');
		exports.push('export const entries = fromGetStaticPaths(getStaticPaths, ROUTE);');
	}
	lines.push(`import { ${adapters.join(', ')} } from '${NEXT}';`);
	if (split.server) lines.push(split.server.trimEnd());
	lines.push('', `const ROUTE = ${routeInfo(route)};`, ...exports, '');

	return lines.join('\n');
};

const elysiaPath = (pattern: string) =>
	pattern
		.replace(/\/\[\[\.\.\.[^\]]+\]\]$/, '/*')
		.replace(/\[\.\.\.[^\]]+\]/g, '*')
		.replace(/\[([^\]]+)\]/g, ':$1');

const relativeSpecifier = (fromFile: string, toFile: string) => {
	const from = fromFile.split('/').slice(0, -1);
	const to = stripExtension(toFile).split('/');
	let common = 0;
	while (common < from.length && common < to.length - 1 && from[common] === to[common]) common += 1;
	const up = from.length - common;
	const rest = to.slice(common).join('/');

	return up === 0 ? `./${rest}` : `${'../'.repeat(up)}${rest}`;
};

const serverEntry = (entryPath: string, apis: RouteFile[]) => {
	const imports = apis.map((route, index) => `import api${index} from '${relativeSpecifier(entryPath, route.target)}';`);
	const mounts = apis.flatMap((route, index) => {
		const info = routeInfo(route);
		const paths = [elysiaPath(route.pattern)];
		if (route.optional) paths.unshift(route.pattern.replace(/\/\[\[\.\.\.[^\]]+\]\]$/, '') || '/');

		return paths.map((path) => `\t.all(${JSON.stringify(path)}, nextApiRoute(api${index}, ${info}))`);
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

export const planPagesRouterConversion = ({ elysiaVersion, files, frameworkVersion }: PagesRouterInput): NextPlan => {
	const findings: NextFinding[] = [];
	const writes: Record<string, string> = {};
	const deletes: string[] = [];
	const base = [...files.keys()].some((path) => path.startsWith('src/pages/')) ? 'src' : '.';
	const routes = [...files.keys()].flatMap((path) => classify(base, path) ?? []);
	const moved = new Map(routes.map((route) => [route.source, route.target]));
	let dataFunctions = 0;

	// Non-script files under pages/ (CSS beside a page) move with it; MDX
	// pages are a Next plugin's (Nextra, @next/mdx) and stay.
	const copies: Record<string, string> = {};
	const pagesDir = join(base, 'pages');
	for (const path of files.keys()) {
		if (!path.startsWith(`${pagesDir}/`) || SCRIPT_RE.test(path)) continue;
		if (/\.mdx?$/.test(path)) {
			findings.push({ file: path, message: 'An MDX page (Nextra or @next/mdx) was not converted; render it from a route with an MDX component.', severity: 'manual' });
			continue;
		}
		const target = join(base, 'routes', path.slice(pagesDir.length + 1));
		moved.set(path, target);
		copies[path] = target;
	}

	// Generated server modules read their imports as the page did.
	const serverOf = new Map<string, string>();
	const errorCount = routes.filter((route) => route.kind === 'error').length;
	for (const route of routes) {
		const original = files.get(route.source) ?? '';
		const rewritten = rewriteNextSource(route.source, original);
		findings.push(...rewritten.findings);
		let text = rewritten.text;
		if (route.kind === 'error' && errorCount > 1 && route.source.includes('_error')) {
			findings.push({ file: route.source, message: '`_error` and `500` both exist; `500` became `routes/error`, `_error` was left out.', severity: 'manual' });
			continue;
		}
		if (route.kind === 'page') {
			const split = splitDataFunctions(route.source, text, findings);
			dataFunctions += split.dataFunctions.length;
			text = wrapDefaultExport(route.source, split.page, route.pattern, findings);
			const dynamic = route.pattern.includes('[');
			if (split.dataFunctions.length > 0 || dynamic) {
				const serverPath = route.target.replace(/\.[jt]sx$/, '.server.ts');
				writes[serverPath] = serverModule(route, split);
				serverOf.set(serverPath, route.source);
			}
			if (split.dataFunctions.includes('getStaticProps') && /\brevalidate\s*:/.test(split.server ?? '')) {
				findings.push({ file: route.source, message: '`revalidate` (ISR) is not applied: the page renders on each request.', severity: 'converted' });
			}
			if (route.optional) {
				const dir = route.target.slice(0, route.target.lastIndexOf('/'));
				const index = `${dir}/index${pageExtension(route.target)}`;
				if (routes.some((other) => other.target === index)) {
					findings.push({ file: route.source, message: `An optional catch-all and an index page both serve \`${route.pattern.replace(/\/\[\[.*$/, '') || '/'}\`; the index page wins.`, severity: 'manual' });
				} else {
					const stem = route.target.slice(dir.length + 1).replace(/\.[jt]sx$/, '');
					writes[index] = `export { default } from './${stem}';\n`;
					writes[index.replace(/\.[jt]sx$/, '.server.ts')] = `export * from './${stem}.server';\n`;
				}
			}
		}
		if (route.kind === 'app' && /\bgetInitialProps\b/.test(text)) {
			findings.push({ file: route.source, message: '`App.getInitialProps` is not run: pages get their data from their own `load`.', severity: 'manual' });
		}
		if (route.kind === 'document' && /\bgetInitialProps\b/.test(text)) {
			findings.push({ file: route.source, message: '`Document.getInitialProps` is not run (styled-components/emotion server styles need their framework setup).', severity: 'manual' });
		}
		if (route.kind === 'api' && /export\s+const\s+config\b/.test(text)) {
			findings.push({ file: route.source, message: 'The API route\'s `config` (bodyParser, runtime) is not read: the body arrives parsed by content type.', severity: 'manual' });
		}
		writes[route.target] = text;
	}

	// The root layout: `_app` inside `_document`.
	const app = routes.find((route) => route.kind === 'app');
	const document = routes.find((route) => route.kind === 'document');
	const layoutPath = join(base, 'routes', 'layout.tsx');
	const shellImports = [app && `import App from '${relativeSpecifier(layoutPath, app.target)}';`, document && `import Document from '${relativeSpecifier(layoutPath, document.target)}';`].filter(Boolean);
	writes[layoutPath] = [
		`import { nextRootLayout } from '${NEXT}/app';`,
		...shellImports,
		'',
		`export default nextRootLayout(${app || document ? `{ ${[app && 'App', document && 'Document'].filter(Boolean).join(', ')} }` : ''});`,
		''
	].join('\n');

	const apis = routes.filter((route) => route.kind === 'api');
	const entryPath = 'src/backend/server.ts';
	if (files.has(entryPath)) findings.push({ file: entryPath, message: 'A server entry already exists; the generated one was not written. Mount `fileRoutes` and the API routes in it.', severity: 'manual' });
	else writes[entryPath] = serverEntry(entryPath, apis);

	// Everything else in the project: rewrite next/* imports.
	for (const [path, text] of files) {
		if (moved.has(path) || !SCRIPT_RE.test(path) || path.startsWith('node_modules/') || /(^|\/)next\.config\./.test(path)) continue;
		if (!/from\s+['"]next(?:\/|['"])/.test(text)) continue;
		const rewritten = rewriteNextSource(path, text);
		findings.push(...rewritten.findings);
		if (rewritten.changed) writes[path] = rewritten.text;
	}

	// Relative imports that crossed a move.
	const entries: RebaseEntry[] = [];
	for (const [source, target] of moved) {
		if (SCRIPT_RE.test(source)) entries.push({ newPath: target, oldPath: source, text: writes[target] ?? files.get(source) ?? '' });
	}
	for (const [serverPath, source] of serverOf) entries.push({ newPath: serverPath, oldPath: source, text: writes[serverPath] ?? '' });
	for (const [path, text] of files) {
		if (moved.has(path) || !SCRIPT_RE.test(path) || path.startsWith('node_modules/')) continue;
		entries.push({ newPath: path, oldPath: path, text: writes[path] ?? text });
	}
	for (const [path, text] of rebaseImports(entries, new Set(files.keys()), moved)) writes[path] = text;
	for (const [source, target] of moved) {
		if (!(target in writes) && !(source in copies)) writes[target] = files.get(source) ?? '';
		deletes.push(source);
	}

	const project = projectFiles({ base, elysiaVersion, files, findings, frameworkVersion });
	Object.assign(writes, project.writes);
	deletes.push(...project.deletes);
	for (const path of ['next-env.d.ts']) if (files.has(path)) deletes.push(path);

	return {
		copies,
		deletes,
		findings,
		summary: { apiRoutes: apis.length, dataFunctions, pages: routes.filter((route) => route.kind === 'page').length },
		writes
	};
};

/* ---- package.json, tsconfig, absolute.config.ts, next.config. ---- */

const NEXT_PACKAGES = /^(next|eslint-config-next|@next\/.*)$/;
const IGNORABLE_CONFIG = new Set(['eslint', 'poweredByHeader', 'reactStrictMode', 'swcMinify', 'typescript']);

const indentOf = (text: string) => text.match(/^\{\s*\n([ \t]+)/)?.[1] ?? '  ';

const projectFiles = ({
	base,
	elysiaVersion,
	files,
	findings,
	frameworkVersion
}: {
	base: string;
	elysiaVersion: string;
	files: ReadonlyMap<string, string>;
	findings: NextFinding[];
	frameworkVersion: string;
}) => {
	const writes: Record<string, string> = {};
	const deletes: string[] = [];
	const pkgText = files.get('package.json');
	if (pkgText) {
		const pkg = JSON.parse(pkgText) as Record<string, Record<string, string> | undefined>;
		const dependencies = { ...(pkg.dependencies ?? {}) };
		const devDependencies = { ...(pkg.devDependencies ?? {}) };
		for (const group of [dependencies, devDependencies]) for (const name of Object.keys(group)) if (NEXT_PACKAGES.test(name)) Reflect.deleteProperty(group, name);
		dependencies['@absolutejs/absolute'] = frameworkVersion;
		dependencies.elysia = elysiaVersion;
		// React 19: `<title>`/`<meta>`/`<link>` hoisting replaces next/head.
		for (const name of ['react', 'react-dom']) dependencies[name] = '^19.2.0';
		for (const name of ['@types/react', '@types/react-dom']) if (devDependencies[name] || dependencies[name]) {
			if (dependencies[name]) dependencies[name] = '^19.2.0';
			else devDependencies[name] = '^19.2.0';
		}
		const scripts = { ...(pkg.scripts ?? {}) };
		const commands: Record<string, string> = { build: 'build', dev: 'dev', export: 'export', lint: 'eslint', start: 'start' };
		for (const [name, command] of Object.entries(scripts)) {
			scripts[name] = command
				.replace(/(^|&&\s*|;\s*|\|\|\s*)next(?:\s+(build|dev|export|lint|start))?(?=\s|$)([^&;|]*)/g, (_match, lead: string, sub: string | undefined) => `${lead}absolute ${commands[sub ?? 'dev']}`)
				.trim();
		}
		const plugins = Object.keys({ ...dependencies, ...devDependencies }).filter((name) => /^(nextra|nextra-theme-.*|next-auth|next-intl|next-i18next|next-seo|next-themes|next-mdx-remote|@next-auth\/.*|next-sitemap|next-pwa|next-translate|@vercel\/.*)$/.test(name));
		if (plugins.length > 0) {
			findings.push({ file: 'package.json', message: `Next-specific packages to replace or check: ${plugins.map((name) => `\`${name}\``).join(', ')}.`, severity: 'manual' });
		}
		const next = { ...pkg, dependencies, devDependencies, scripts };
		if (Object.keys(devDependencies).length === 0) Reflect.deleteProperty(next, 'devDependencies');
		writes['package.json'] = `${JSON.stringify(next, null, indentOf(pkgText))}\n`;
	}

	const tsconfigText = files.get('tsconfig.json');
	if (tsconfigText) {
		const parsed = ts.parseConfigFileTextToJson('tsconfig.json', tsconfigText);
		const config = (parsed.config ?? {}) as { compilerOptions?: Record<string, unknown>; include?: string[] };
		const options = { ...(config.compilerOptions ?? {}) };
		options.jsx = 'react-jsx';
		Reflect.deleteProperty(options, 'plugins');
		if (options.incremental) Reflect.deleteProperty(options, 'incremental');
		const include = (config.include ?? []).filter((entry) => !entry.includes('next-env.d.ts') && !entry.includes('.next/'));
		writes['tsconfig.json'] = `${JSON.stringify({ ...config, compilerOptions: options, include }, null, indentOf(tsconfigText))}\n`;
	}

	const hasPublic = [...files.keys()].some((path) => path.startsWith('public/'));
	writes['absolute.config.ts'] = [
		"import { defineConfig } from '@absolutejs/absolute';",
		'',
		'export default defineConfig({',
		"\tbuildDirectory: 'build',",
		'\tfileRoutes: true,',
		...(hasPublic ? ["\tpublicDirectory: 'public',"] : []),
		`\treactDirectory: '${base === '.' ? '.' : base}'`,
		'});',
		''
	].join('\n');

	const configPath = [...files.keys()].find((path) => /^next\.config\.(?:[cm]?js|ts)$/.test(path));
	const configText = configPath ? files.get(configPath) : undefined;
	if (configPath && configText !== undefined) {
		const kept = configKeys(configPath, configText).filter((key) => !IGNORABLE_CONFIG.has(key));
		if (kept.length === 0) deletes.push(configPath);
		else {
			findings.push({
				file: configPath,
				message: `Kept for review: ${kept.map((key) => `\`${key}\``).join(', ')} ${kept.length === 1 ? 'has' : 'have'} no automatic counterpart yet (images → \`images\` in absolute.config.ts; redirects/rewrites/headers → Elysia routes).`,
				severity: 'manual'
			});
		}
	}

	return { deletes, writes };
};

/* The top-level keys of the object next.config exports (directly, through
   a variable, or through a `withX({...})` wrapper). */
const configKeys = (path: string, text: string) => {
	const source = parseSource(path, text);
	let found: TypeScript.ObjectLiteralExpression | undefined;
	const consider = (node: TypeScript.Node | undefined) => {
		if (found || !node) return;
		if (ts.isObjectLiteralExpression(node)) found = node;
		else if (ts.isCallExpression(node)) node.arguments.forEach(consider);
		else if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) consider(node.expression);
		else if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) consider(node.body);
	};
	for (const statement of source.statements) {
		if (ts.isVariableStatement(statement)) {
			for (const declaration of statement.declarationList.declarations) {
				if (/config/i.test(declaration.name.getText(source))) consider(declaration.initializer);
			}
		}
	}
	for (const statement of source.statements) {
		if (ts.isExportAssignment(statement)) consider(statement.expression);
		if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression) && statement.expression.left.getText(source) === 'module.exports') consider(statement.expression.right);
	}
	if (!found) return ['(not an object literal)'];

	return found.properties.flatMap((property) => (property.name ? [property.name.getText(source)] : []));
};
