/* The App Router conversion, to AbsoluteJS's own model
 * (docs/NEXTJS_MIGRATION_PLAN.md): server components become ordinary
 * components, and what an async page awaited moves to its route's `load`.
 *
 * - `app/x/page.tsx` → `routes/x/index.tsx`; `layout`, `error` and
 *   `not-found` keep their names. Same depth, so imports read the same.
 * - An async page's statements before its `return` become the route's
 *   `load` (`nextAppLoad`); the page becomes a plain component of the
 *   values its JSX uses. `generateStaticParams` → `entries`; `metadata`
 *   and `generateMetadata` → the route's `metadata`.
 * - `route.ts` handlers → Elysia routes in the server entry.
 * - Other components in route folders get a `_` prefix (private to the
 *   file router: in Next only `page` is a route).
 * - What needs real server components (async components below the page,
 *   async layouts, server actions) is reported. */

import type TypeScript from 'typescript';
import { ts } from '../../utils/lazyTypescript';
import { pathAliasesOf, type RebaseEntry, rebaseImports } from './imports';
import { rewriteNextSource } from './jsx';
import {
	catchAllOf,
	elysiaPath,
	insertAfterImports,
	join,
	NEXT,
	type NextPlan,
	projectFiles,
	relativeSpecifier,
	SCRIPT_RE,
	serverExtension,
	splitDataFunctions,
	stripExtension,
	wrapDefaultExport
} from './pagesRouter';
import {
	applyEdits,
	declaredNames,
	identifiersIn,
	type NextFinding,
	parseSource,
	type TextEdit,
	visit
} from './source';

const PAGE_EXPORTS = [
	'__nextLoad',
	'dynamic',
	'dynamicParams',
	'experimental_ppr',
	'fetchCache',
	'generateMetadata',
	'generateStaticParams',
	'generateViewport',
	'maxDuration',
	'nextMetadata',
	'preferredRegion',
	'revalidate',
	'runtime',
	'viewport'
];
const HTTP_METHODS = [
	'DELETE',
	'GET',
	'HEAD',
	'OPTIONS',
	'PATCH',
	'POST',
	'PUT'
];

type AppFile = {
	kind: 'asset' | 'convention' | 'layout' | 'other' | 'page' | 'route';
	/** The Next path of the folder, `/blog/[slug]`. */
	pattern: string;
	source: string;
	target: string;
};

const folderPattern = (dirs: string[]) => {
	const segments = dirs.filter((segment) => !/^\(.*\)$/.test(segment));

	return `/${segments.join('/')}`.replace(/\/$/, '') || '/';
};

const classify = (
	base: string,
	path: string,
	findings: NextFinding[]
): AppFile | undefined => {
	const appDir = join(base, 'app');
	if (!path.startsWith(`${appDir}/`)) return undefined;
	const relative = path.slice(appDir.length + 1);
	const parts = relative.split('/');
	const name = parts.pop() ?? '';
	const dirs = parts;
	const pattern = folderPattern(dirs);
	const routesDir = join(
		base,
		'routes',
		...dirs.map((dir) => dir.replace(/^\[\[\.\.\.([^\]]+)\]\]$/, '[...$1]'))
	);
	const stem = stripExtension(name);
	const script = SCRIPT_RE.test(name);
	const jsx = /\.tsx?$/.test(name) ? '.tsx' : '.jsx';
	if (
		dirs.some((dir) => dir.startsWith('@')) ||
		dirs.some((dir) => /^\(\.+\)/.test(dir))
	) {
		findings.push({
			file: path,
			message:
				'Parallel (`@slot`) and intercepting (`(.)`) routes have no counterpart; this file was left out.',
			severity: 'manual'
		});

		return undefined;
	}
	if (!script)
		return {
			kind: 'asset',
			pattern,
			source: path,
			target: join(routesDir, name)
		};
	if (stem === 'page')
		return {
			kind: 'page',
			pattern,
			source: path,
			target: join(routesDir, `index${jsx}`)
		};
	if (stem === 'layout')
		return {
			kind: 'layout',
			pattern,
			source: path,
			target: join(routesDir, `layout${jsx}`)
		};
	if (stem === 'error' || stem === 'not-found')
		return {
			kind: 'convention',
			pattern,
			source: path,
			target: join(routesDir, `${stem}${jsx}`)
		};
	if (stem === 'route')
		return {
			kind: 'route',
			pattern,
			source: path,
			target: join(base, 'server', 'app', ...dirs, name)
		};
	if (['loading', 'template', 'default', 'global-error'].includes(stem)) {
		findings.push({
			file: path,
			message:
				stem === 'loading'
					? '`loading` is not used: a route renders once its `load` is done (put a `<Suspense>` in the page for streaming).'
					: `\`${stem}\` has no counterpart; kept as a private file.`,
			severity: stem === 'loading' ? 'converted' : 'manual'
		});
	}
	// Components beside the routes: private to the file router.
	const privateName =
		/\.[jt]sx$/.test(name) &&
		!dirs.some((dir) => dir.startsWith('_')) &&
		!name.startsWith('_')
			? `_${name}`
			: name;

	return {
		kind: 'other',
		pattern,
		source: path,
		target: join(routesDir, privateName)
	};
};

/* ---- The async page: its awaits move to `load`. ---- */

type Hoist = { page: string; hoisted: boolean };

type FunctionLike =
	| TypeScript.ArrowFunction
	| TypeScript.FunctionDeclaration
	| TypeScript.FunctionExpression
	| TypeScript.MethodDeclaration;

const isFunctionLike = (node: TypeScript.Node): node is FunctionLike =>
	ts.isFunctionDeclaration(node) ||
	ts.isFunctionExpression(node) ||
	ts.isArrowFunction(node) ||
	ts.isMethodDeclaration(node);

const containsJsx = (node: TypeScript.Node) => {
	let found = false;
	visit(node, (child) => {
		if (
			ts.isJsxElement(child) ||
			ts.isJsxSelfClosingElement(child) ||
			ts.isJsxFragment(child)
		)
			found = true;
	});

	return found;
};

/* A function whose body starts with 'use server': an inline server action. */
const isServerAction = ({ body }: FunctionLike) =>
	body !== undefined &&
	ts.isBlock(body) &&
	body.statements[0] !== undefined &&
	ts.isExpressionStatement(body.statements[0]) &&
	ts.isStringLiteral(body.statements[0].expression) &&
	body.statements[0].expression.text === 'use server';

type ScanResult = { hooks: boolean; returns: number; serverActions: boolean };

/* Returns, `use*` hook calls and inline 'use server' functions, outside nested functions. */
const scan = (node: TypeScript.Node) => {
	const result: ScanResult = {
		hooks: false,
		returns: 0,
		serverActions: false
	};
	const walk = (child: TypeScript.Node, nested: boolean) => {
		if (ts.isReturnStatement(child) && !nested) result.returns += 1;
		if (
			ts.isCallExpression(child) &&
			ts.isIdentifier(child.expression) &&
			/^use[A-Z]/.test(child.expression.text) &&
			!nested
		)
			result.hooks = true;
		if (isFunctionLike(child)) {
			if (isServerAction(child)) result.serverActions = true;
			child.forEachChild((grandchild) => walk(grandchild, true));

			return;
		}
		child.forEachChild((grandchild) => walk(grandchild, nested));
	};
	node.forEachChild((child) => walk(child, false));

	return result;
};

/* `const name = () => …` or `= function () {…}` in a variable statement. */
const functionDeclaredAs = (
	statement: TypeScript.VariableStatement,
	name: string
) => {
	for (const declaration of statement.declarationList.declarations) {
		const init = declaration.initializer;
		if (
			ts.isIdentifier(declaration.name) &&
			declaration.name.text === name &&
			init &&
			(ts.isArrowFunction(init) || ts.isFunctionExpression(init))
		)
			return init;
	}

	return undefined;
};

const functionNamed = (source: TypeScript.SourceFile, name: string) => {
	for (const statement of source.statements) {
		if (
			ts.isFunctionDeclaration(statement) &&
			statement.name?.text === name
		)
			return statement;
		const declared = ts.isVariableStatement(statement)
			? functionDeclaredAs(statement, name)
			: undefined;
		if (declared) return declared;
	}

	return undefined;
};

const findDefaultFunction = (source: TypeScript.SourceFile) => {
	for (const statement of source.statements) {
		if (
			ts.isFunctionDeclaration(statement) &&
			(ts.getModifiers(statement) ?? []).some(
				(modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword
			)
		)
			return statement;
	}
	const assignment = source.statements.find(
		(statement): statement is TypeScript.ExportAssignment =>
			ts.isExportAssignment(statement) && !statement.isExportEquals
	);
	if (assignment && ts.isIdentifier(assignment.expression))
		return functionNamed(source, assignment.expression.text);
	if (
		assignment &&
		(ts.isArrowFunction(assignment.expression) ||
			ts.isFunctionExpression(assignment.expression))
	)
		return assignment.expression;

	return undefined;
};

const isAsync = (node: TypeScript.FunctionLikeDeclaration) =>
	(ts.getModifiers(node) ?? []).some(
		(modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword
	);

const hoistAsyncPage = (
	path: string,
	text: string,
	findings: NextFinding[]
): Hoist => {
	const source = parseSource(path, text);
	const page = findDefaultFunction(source);
	if (!page || !isAsync(page)) return { hoisted: false, page: text };
	const { body } = page;
	const fail = (why: string) => {
		findings.push({
			file: path,
			message: `This async page can't become a plain component (${why}); it needs a React Server Components route.`,
			severity: 'manual'
		});

		return { hoisted: false, page: text };
	};
	if (!body || !ts.isBlock(body)) return fail('an expression body');
	const statements = [...body.statements];
	const last = statements.pop();
	if (!last || !ts.isReturnStatement(last) || !last.expression)
		return fail('it does not end in a return');
	const scanned = scan(body);
	if (scanned.returns !== 1) return fail('it returns early');
	if (scanned.hooks) return fail('it calls hooks');
	if (scanned.serverActions) return fail('it defines inline server actions');
	if (statements.some(containsJsx))
		return fail('it builds JSX before its return');

	const [param] = page.parameters;
	// Kept whole, its type included: `params` is a promise and a value, as each Next version reads it.
	const paramText = param ? param.getText(source) : '';
	const paramNames = param ? [...identifiersIn(param.name)] : [];
	const declared = new Set([
		...statements.flatMap((statement) =>
			ts.isVariableStatement(statement) ? declaredNames(statement) : []
		),
		...paramNames
	]);
	const used = [...identifiersIn(last.expression)].filter((name) =>
		declared.has(name)
	);
	const returned = [...new Set(used)].sort();

	const loadText = [
		`export const __nextLoad = async (${paramText}) => {`,
		...statements.map((statement) =>
			statement.getFullText(source).replace(/^\n+/, '')
		),
		`\treturn { ${returned.join(', ')} };`,
		'};'
	].join('\n');
	const typed = /\.tsx?$/.test(path);
	const props = `{ ${returned.join(', ')} }${typed ? ': NextLoadedProps<typeof load>' : ''}`;
	const edits: TextEdit[] = [];
	const asyncModifier = (ts.getModifiers(page) ?? []).find(
		(modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword
	);
	if (asyncModifier)
		edits.push({
			end: asyncModifier.getEnd() + 1,
			start: asyncModifier.getStart(source),
			text: ''
		});
	const open = page
		.getChildren(source)
		.find((child) => child.kind === ts.SyntaxKind.OpenParenToken);
	const close = page
		.getChildren(source)
		.find((child) => child.kind === ts.SyntaxKind.CloseParenToken);
	if (open && close)
		edits.push({
			end: close.getStart(source),
			start: open.getEnd(),
			text: props
		});
	else if (param)
		edits.push({
			end: param.getEnd(),
			start: param.getStart(source),
			text: `(${props})`
		});
	// A declared return type (`Promise<JSX.Element>`) no longer holds.
	if (page.type)
		edits.push({
			end: page.type.getEnd(),
			start: (close ?? page.type).getEnd(),
			text: ''
		});
	edits.push({
		end: body.getEnd(),
		start: body.getStart(source),
		text: `{\n\t${last.getText(source)}\n}`
	});
	let result = applyEdits(text, edits);
	result = `${result.trimEnd()}\n\n${loadText}\n`;

	return { hoisted: true, page: result };
};

/* `export const metadata` → `nextMetadata`, so the server module's own
   `metadata` export can be the converted one. */
const renameMetadata = (path: string, text: string) => {
	const source = parseSource(path, text);
	for (const statement of source.statements) {
		if (!ts.isVariableStatement(statement)) continue;
		if (
			!(ts.getModifiers(statement) ?? []).some(
				(modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword
			)
		)
			continue;
		const metadata = statement.declarationList.declarations.find(
			(declaration) =>
				ts.isIdentifier(declaration.name) &&
				declaration.name.text === 'metadata'
		);
		if (metadata)
			return applyEdits(text, [
				{
					end: metadata.name.getEnd(),
					start: metadata.name.getStart(source),
					text: 'nextMetadata'
				}
			]);
	}

	return text;
};

const routeInfo = (pattern: string) => {
	const catchAll = catchAllOf(pattern);

	return catchAll.length > 0
		? `{ catchAll: ${JSON.stringify(catchAll)}, pattern: ${JSON.stringify(pattern)} }`
		: `{ pattern: ${JSON.stringify(pattern)} }`;
};

const serverModule = (
	pattern: string,
	dataFunctions: string[],
	server: string | undefined,
	layout: boolean
) => {
	const has = (name: string) => dataFunctions.includes(name);
	const adapters = new Set<string>();
	const exports: string[] = [];
	if (!layout) {
		adapters.add('nextAppLoad');
		exports.push(
			`export const load = nextAppLoad(${has('__nextLoad') ? '__nextLoad' : 'undefined'}, ROUTE);`
		);
	}
	if (has('generateStaticParams') && !layout) {
		adapters.add('fromGenerateStaticParams');
		exports.push(
			'export const entries = fromGenerateStaticParams(generateStaticParams);'
		);
	}
	if (has('nextMetadata') || has('generateMetadata')) {
		adapters.add('fromNextMetadata');
		exports.push(
			`export const metadata = fromNextMetadata(${has('generateMetadata') ? 'generateMetadata' : 'nextMetadata'}, ROUTE);`
		);
	}
	if (exports.length === 0) return undefined;

	return [
		`import { ${[...adapters].sort().join(', ')} } from '${NEXT}';`,
		...(server ? [server.trimEnd()] : []),
		'',
		`const ROUTE = ${routeInfo(pattern)};`,
		...exports,
		''
	].join('\n');
};

const exportedMethods = (path: string, text: string) => {
	const source = parseSource(path, text);
	const methods: string[] = [];
	for (const statement of source.statements) {
		const exported = (
			ts.canHaveModifiers(statement)
				? (ts.getModifiers(statement) ?? [])
				: []
		).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
		if (exported)
			methods.push(
				...declaredNames(statement).filter((name) =>
					HTTP_METHODS.includes(name)
				)
			);
		if (
			ts.isExportDeclaration(statement) &&
			statement.exportClause &&
			ts.isNamedExports(statement.exportClause)
		)
			methods.push(
				...statement.exportClause.elements
					.map((element) => element.name.text)
					.filter((name) => HTTP_METHODS.includes(name))
			);
	}

	return methods;
};

export type AppRouterInput = {
	elysiaVersion: string;
	files: ReadonlyMap<string, string>;
	frameworkVersion: string;
};

export const planAppRouterConversion = ({
	elysiaVersion,
	files,
	frameworkVersion
}: AppRouterInput): NextPlan => {
	const findings: NextFinding[] = [];
	const writes: Record<string, string> = {};
	const deletes: string[] = [];
	const copies: Record<string, string> = {};
	const fontFiles: Record<string, string> = {};
	const base = [...files.keys()].some((path) => path.startsWith('src/app/'))
		? 'src'
		: '.';
	const appFiles = [...files.keys()].flatMap(
		(path) => classify(base, path, findings) ?? []
	);
	const moved = new Map(appFiles.map((file) => [file.source, file.target]));
	const serverOf = new Map<string, string>();
	let dataFunctions = 0;
	const routes: { methods: string[]; pattern: string; target: string }[] = [];

	const reportLayout = (file: AppFile, text: string) => {
		const component = findDefaultFunction(parseSource(file.source, text));
		if (component && isAsync(component))
			findings.push({
				file: file.source,
				message:
					"An async layout: layouts render without data here. Move what it awaits into the pages' `load`, or keep the route as a React Server Components route.",
				severity: 'manual'
			});
		if (
			component?.parameters[0] &&
			identifiersIn(component.parameters[0]).has('params')
		)
			findings.push({
				file: file.source,
				message:
					'The layout reads `params`; layouts get only `children` here.',
				severity: 'manual'
			});
	};

	/* An optional catch-all page (`[[...slug]]`) also answers its parent folder. */
	const addOptionalCatchAllIndex = (
		file: AppFile,
		hasServerModule: boolean
	) => {
		if (!/\[\[\.\.\./.test(file.source)) return;
		const dir = file.target.slice(0, file.target.lastIndexOf('/'));
		const parent = dir.slice(0, dir.lastIndexOf('/'));
		const folder = dir.slice(dir.lastIndexOf('/') + 1);
		const index = `${parent}/index${file.target.endsWith('.tsx') ? '.tsx' : '.jsx'}`;
		if (appFiles.some((other) => other.target === index)) return;
		writes[index] = `export { default } from './${folder}';\n`;
		if (hasServerModule)
			writes[
				index.replace(/\.[jt]sx$/, serverExtension(file.source, ''))
			] = `export * from './${folder}/index.server';\n`;
	};

	/* A page or layout: its data functions move to the route's server module. */
	const convertRouteComponent = (file: AppFile, rewrittenText: string) => {
		let text = rewrittenText;
		if (file.kind === 'layout') reportLayout(file, text);
		if (file.kind === 'page')
			text = hoistAsyncPage(file.source, text, findings).page;
		text = renameMetadata(file.source, text);
		const split = splitDataFunctions(
			file.source,
			text,
			findings,
			PAGE_EXPORTS
		);
		dataFunctions += split.dataFunctions.filter(
			(name) => name !== '__nextLoad'
		).length;
		if (split.dataFunctions.includes('revalidate'))
			findings.push({
				file: file.source,
				message:
					'`revalidate` is not applied: the page renders on each request.',
				severity: 'converted'
			});
		text = split.page;
		const serverPath = file.target.replace(
			/\.[jt]sx$/,
			serverExtension(file.source, split.server ?? '')
		);
		const serverText = serverModule(
			file.pattern,
			split.dataFunctions,
			split.server,
			file.kind === 'layout'
		);
		if (serverText) {
			writes[serverPath] = serverText;
			serverOf.set(serverPath, file.source);
		}
		if (file.kind !== 'page') return text;
		if (
			split.dataFunctions.includes('__nextLoad') &&
			/\.tsx?$/.test(file.source)
		)
			text = insertAfterImports(
				file.source,
				text,
				`import type { NextLoadedProps } from '${NEXT}';\nimport type { load } from './index.server';`
			);
		text = wrapDefaultExport(file.source, text, file.pattern, findings);
		addOptionalCatchAllIndex(file, serverText !== undefined);

		return text;
	};

	const addRouteHandler = (file: AppFile, text: string) => {
		const methods = exportedMethods(file.source, text);
		if (methods.length === 0)
			findings.push({
				file: file.source,
				message:
					'A route handler with no HTTP method exports was left unmounted.',
				severity: 'manual'
			});
		routes.push({ methods, pattern: file.pattern, target: file.target });
	};

	const reportAsyncComponents = (file: AppFile, text: string) => {
		if (!/\.[jt]sx$/.test(file.source)) return;
		let asyncComponent = false;
		visit(parseSource(file.source, text), (node) => {
			if (
				(ts.isFunctionDeclaration(node) ||
					ts.isArrowFunction(node) ||
					ts.isFunctionExpression(node)) &&
				isAsync(node) &&
				containsJsx(node)
			)
				asyncComponent = true;
		});
		if (asyncComponent && !/^\s*(['"])use client\1/.test(text))
			findings.push({
				file: file.source,
				message:
					"An async server component below a page: it can't render as a plain component. Load its data in the page's `load` and pass it down, or keep the route as a React Server Components route.",
				severity: 'manual'
			});
	};

	const copyAsset = (file: AppFile) => {
		// favicon.ico is served from the public directory.
		const target = /\/favicon\.ico$/.test(file.source)
			? 'public/favicon.ico'
			: file.target;
		copies[file.source] = target;
		moved.set(file.source, target);
	};

	const convertAppFile = (file: AppFile) => {
		const rewritten = rewriteNextSource(
			file.source,
			files.get(file.source) ?? ''
		);
		findings.push(...rewritten.findings);
		Object.assign(fontFiles, rewritten.fontFiles);
		let { text } = rewritten;
		if (
			/^\s*(['"])use server\1/m.test(text) &&
			/^(['"])use server\1/.test(text.trimStart())
		)
			findings.push({
				file: file.source,
				message:
					"A `'use server'` module (server actions): call it from a route or an Eden endpoint instead, or keep this page as a React Server Components route.",
				severity: 'manual'
			});
		if (file.kind === 'page' || file.kind === 'layout')
			text = convertRouteComponent(file, text);
		if (file.kind === 'route') addRouteHandler(file, text);
		if (file.kind === 'other') reportAsyncComponents(file, text);
		writes[file.target] = text;
	};

	for (const file of appFiles) {
		if (file.kind === 'asset') copyAsset(file);
		else convertAppFile(file);
	}

	// The server entry: route handlers, then the file routes.
	const entryPath = 'src/backend/server.ts';
	const imports = routes.map(
		(route, index) =>
			`import * as appRoute${index} from '${relativeSpecifier(entryPath, route.target)}';`
	);
	const mounts = routes.flatMap((route, index) =>
		route.methods.map(
			(method) =>
				`\t.${method === 'DELETE' ? 'delete' : method.toLowerCase()}(${JSON.stringify(elysiaPath(route.pattern))}, nextRouteHandler(appRoute${index}.${method}, ${routeInfo(route.pattern)}))`
		)
	);
	if (files.has(entryPath))
		findings.push({
			file: entryPath,
			message:
				'A server entry already exists; the generated one was not written.',
			severity: 'manual'
		});
	else {
		writes[entryPath] = [
			`import { fileRoutes, networking, prepare } from '@absolutejs/absolute';`,
			...(routes.length > 0
				? [`import { nextRouteHandler } from '${NEXT}';`]
				: []),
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
	}

	// next/* imports elsewhere in the project.
	for (const [path, text] of files) {
		if (
			moved.has(path) ||
			!SCRIPT_RE.test(path) ||
			path.startsWith('node_modules/') ||
			/(^|\/)next\.config\./.test(path)
		)
			continue;
		if (
			!/from\s+['"](?:next(?:\/|['"])|@next\/env)/.test(text) &&
			!/<style\s+jsx/.test(text)
		)
			continue;
		const rewritten = rewriteNextSource(path, text);
		findings.push(...rewritten.findings);
		Object.assign(fontFiles, rewritten.fontFiles);
		if (rewritten.changed) writes[path] = rewritten.text;
	}

	const entries: RebaseEntry[] = [];
	for (const [source, target] of moved)
		if (SCRIPT_RE.test(source))
			entries.push({
				newPath: target,
				oldPath: source,
				text: writes[target] ?? files.get(source) ?? ''
			});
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
	for (const source of moved.keys()) deletes.push(source);
	for (const [fontPath, publicPath] of Object.entries(fontFiles))
		copies[fontPath] = `public${publicPath}`;

	const project = projectFiles({
		base,
		elysiaVersion,
		files,
		findings,
		frameworkVersion,
		hasPublic:
			Object.keys(fontFiles).length > 0 ||
			Object.values(copies).some((path) => path.startsWith('public/'))
	});
	Object.assign(writes, project.writes);
	deletes.push(...project.deletes);
	if (files.has('next-env.d.ts')) deletes.push('next-env.d.ts');

	return {
		copies,
		deletes,
		findings,
		summary: {
			apiRoutes: routes.length,
			dataFunctions,
			pages: appFiles.filter((file) => file.kind === 'page').length
		},
		writes
	};
};
