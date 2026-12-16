/* The App Router fallback (docs/NEXTJS_MIGRATION_PLAN.md): what changes
 * for a route that cannot become a page that hydrates.
 *
 * A route whose server components cannot all render as plain components
 * (an async component below the page, an async layout, a page whose awaits
 * cannot move to `load`) keeps them as they are, rendered on the server
 * with no page JavaScript (`export const client = 'none'`). React renders
 * async components on the server without React Server Components. The
 * `'use client'` components those server components render become
 * islands: a generated module beside each (`Counter.island.tsx`) renders
 * an `<Island>` in its place, and the route's server modules import that
 * instead. Client modules keep importing each other as they did.
 *
 * Everything here reads the project as Next had it; appRouter.ts applies
 * the result to the converted files. */

import type TypeScript from 'typescript';
import { ts } from '../../utils/lazyTypescript';
import { type PathAlias, relativeImport, resolveImport } from './imports';
import { NEXT, SCRIPT_RE } from './pagesRouter';
import { applyEdits, parseSource, type TextEdit } from './source';

const CLIENT_DIRECTIVE_RE =
	/^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*(['"])use client\1/;

/** Whether a module starts with `'use client'`. */
export const isClientModule = (text: string) => CLIENT_DIRECTIVE_RE.test(text);

const isRelativeSpecifier = (specifier: string) =>
	specifier === '.' ||
	specifier === '..' ||
	specifier.startsWith('./') ||
	specifier.startsWith('../');

/* The modules a file imports at run time: `import type` and
 * `export type … from` bring nothing to run. */
const runtimeSpecifiers = (path: string, text: string) => {
	const source = parseSource(path, text);
	const specifiers: string[] = [];
	const visitNode = (node: TypeScript.Node) => {
		if (
			ts.isImportDeclaration(node) &&
			!node.importClause?.isTypeOnly &&
			ts.isStringLiteral(node.moduleSpecifier)
		)
			specifiers.push(node.moduleSpecifier.text);
		if (
			ts.isExportDeclaration(node) &&
			!node.isTypeOnly &&
			node.moduleSpecifier &&
			ts.isStringLiteral(node.moduleSpecifier)
		)
			specifiers.push(node.moduleSpecifier.text);
		if (
			ts.isCallExpression(node) &&
			node.expression.kind === ts.SyntaxKind.ImportKeyword &&
			node.arguments[0] &&
			ts.isStringLiteral(node.arguments[0])
		)
			specifiers.push(node.arguments[0].text);
		node.forEachChild(visitNode);
	};
	visitNode(source);

	return specifiers;
};

export type ProjectSources = {
	aliases: readonly PathAlias[];
	files: ReadonlyMap<string, string>;
};

/** Every module a `'use client'` module brings to the browser: the client
 *  modules and everything they import. */
export const clientGraphOf = (project: ProjectSources) => {
	const graph = new Set<string>();
	const pending = [...project.files.keys()].filter(
		(path) =>
			SCRIPT_RE.test(path) &&
			!path.startsWith('node_modules/') &&
			isClientModule(project.files.get(path) ?? '')
	);
	while (pending.length > 0) {
		const path = pending.pop() ?? '';
		if (graph.has(path)) continue;
		graph.add(path);
		pending.push(...projectImportsOf(path, project));
	}

	return graph;
};

/** The project's own script files `path` imports at run time. */
export const projectImportsOf = (
	path: string,
	{ aliases, files }: ProjectSources
) => {
	const text = files.get(path) ?? '';
	const exists = (candidate: string) => files.has(candidate);

	return runtimeSpecifiers(path, text).flatMap((specifier) => {
		const alias = isRelativeSpecifier(specifier)
			? undefined
			: aliases.find((candidate) =>
					specifier.startsWith(candidate.prefix)
				);
		if (!isRelativeSpecifier(specifier) && !alias) return [];
		const found = resolveImport(path, specifier, exists, alias);

		return found && SCRIPT_RE.test(found.path) ? [found.path] : [];
	});
};

export type RouteGraph = {
	/** The `'use client'` modules its server components import. */
	boundaries: Set<string>;
	/** The server modules it renders: the page, its layouts, and what
	 *  they import short of a client module. */
	modules: Set<string>;
};

/** A route's server modules and the client modules they reach, from its
 *  page and layouts. */
export const routeGraphOf = (
	roots: readonly string[],
	project: ProjectSources
) => {
	const graph: RouteGraph = { boundaries: new Set(), modules: new Set() };
	const pending = [...roots];
	while (pending.length > 0) {
		const path = pending.pop() ?? '';
		if (graph.modules.has(path) || graph.boundaries.has(path)) continue;
		const isClient = isClientModule(project.files.get(path) ?? '');
		(isClient ? graph.boundaries : graph.modules).add(path);
		if (!isClient) pending.push(...projectImportsOf(path, project));
	}

	return graph;
};

/* ---- What a client module exports, for the island module at its path. */

export type ClientExports = {
	/** Exports that are components: each becomes an island. */
	components: string[];
	/** Other named exports (hooks, constants): re-exported as they are. */
	others: string[];
	/** `export * from …`: its components cannot be listed, so are not
	 *  islands. */
	star: boolean;
};

const isExported = (node: TypeScript.Node) =>
	ts.canHaveModifiers(node) &&
	(ts.getModifiers(node) ?? []).some(
		(modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword
	);

const isDefaultExport = (node: TypeScript.Node) =>
	ts.canHaveModifiers(node) &&
	(ts.getModifiers(node) ?? []).some(
		(modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword
	);

// PascalCase: `Counter`, not a constant such as `STEP`.
const COMPONENT_NAME_RE = /^[A-Z](?=[A-Za-z0-9]*[a-z])/;

const namedExportsOf = (statement: TypeScript.Statement) => {
	if (
		(ts.isFunctionDeclaration(statement) ||
			ts.isClassDeclaration(statement)) &&
		statement.name &&
		!isDefaultExport(statement)
	)
		return isExported(statement) ? [statement.name.text] : [];
	if (ts.isVariableStatement(statement) && isExported(statement))
		return statement.declarationList.declarations.flatMap((declaration) =>
			ts.isIdentifier(declaration.name) ? [declaration.name.text] : []
		);
	if (
		ts.isExportDeclaration(statement) &&
		!statement.isTypeOnly &&
		statement.exportClause &&
		ts.isNamedExports(statement.exportClause)
	)
		return statement.exportClause.elements
			.filter((element) => !element.isTypeOnly)
			.map((element) => element.name.text);

	return [];
};

const hasDefaultExport = (statement: TypeScript.Statement) =>
	(ts.isExportAssignment(statement) && !statement.isExportEquals) ||
	((ts.isFunctionDeclaration(statement) ||
		ts.isClassDeclaration(statement)) &&
		isDefaultExport(statement));

/** A client module's exports, sorted into components and the rest. A
 *  default export is taken to be a component, as it is in every
 *  `'use client'` module that has one. */
export const clientExportsOf = (path: string, text: string) => {
	const source = parseSource(path, text);
	const names = source.statements.flatMap(namedExportsOf);
	const exportsDefault =
		source.statements.some(hasDefaultExport) || names.includes('default');
	const named = names.filter((name) => name !== 'default');
	const result: ClientExports = {
		components: [
			...(exportsDefault ? ['default'] : []),
			...named.filter((name) => COMPONENT_NAME_RE.test(name))
		],
		others: named.filter((name) => !COMPONENT_NAME_RE.test(name)),
		star: source.statements.some(
			(statement) =>
				ts.isExportDeclaration(statement) &&
				!statement.isTypeOnly &&
				!statement.exportClause
		)
	};

	return result;
};

/** The island module of a client module: beside it, `Counter.tsx` →
 *  `Counter.island.tsx`; `_`-prefixed in a routes folder, which the file
 *  router reads. */
export const islandPathOf = (
	path: string,
	routesDir?: string,
	suffix = 'island'
) => {
	const island = path.replace(/(\.[cm]?[jt]sx?)$/, `.${suffix}$1`);
	const slash = island.lastIndexOf('/');
	const name = island.slice(slash + 1);

	return routesDir &&
		island.startsWith(`${routesDir}/`) &&
		!name.startsWith('_')
		? `${island.slice(0, slash + 1)}_${name}`
		: island;
};

const pascal = (words: readonly string[]) =>
	words
		.filter(Boolean)
		.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
		.join('');

/** An island's name in the registry, from where its module is and which
 *  of its exports it is: `components/Counter.tsx` → `ComponentsCounter`
 *  (its default or `Counter` export), its `Badge` export →
 *  `ComponentsCounterBadge`. */
export const islandNameOf = (base: string, path: string, exported: string) => {
	const withinBase =
		base === '.' || !path.startsWith(`${base}/`)
			? path
			: path.slice(base.length + 1);
	const stem = withinBase
		.replace(/^routes\//, '')
		.replace(/\.[cm]?[jt]sx?$/, '')
		.split(/[^A-Za-z0-9]+/)
		.filter(Boolean);
	// `counter.tsx`'s `Counter` is `Counter`, not `CounterCounter`.
	const repeatsFile =
		exported === 'default' ||
		exported.toLowerCase() === stem.at(-1)?.toLowerCase();
	const words = [...stem, ...(repeatsFile ? [] : [exported])];
	const name = pascal(words);

	return /^[A-Za-z]/.test(name) ? name : `Island${name}`;
};

/* ---- The generated files. */

const stemOf = (path: string) =>
	path.slice(path.lastIndexOf('/') + 1).replace(/\.[cm]?[jt]sx?$/, '');

/** A component export's entry name in its island module. */
const registeredExportOf = (exported: string) =>
	`island${exported === 'default' ? 'Default' : exported}`;

/** The island module beside a client module: each component as an island
 *  for server modules to render, typed as the original, and the entries
 *  the island registry imports. */
export const islandModuleText = ({
	clientPath,
	exports,
	names,
	typed
}: {
	clientPath: string;
	exports: ClientExports;
	/** Registry name by export. */
	names: ReadonlyMap<string, string>;
	typed: boolean;
}) => {
	const original = `./${stemOf(clientPath)}`;
	const propsOf = (exported: string) =>
		typed ? `<ComponentProps<typeof Client.${exported}>>` : '';
	const island = (exported: string) =>
		`nextIsland${propsOf(exported)}(${JSON.stringify(names.get(exported) ?? exported)})`;

	return [
		`/* Generated by the Next.js conversion: ${clientPath.slice(clientPath.lastIndexOf('/') + 1)}'s components as islands,`,
		' * for the routes that render on the server only. */',
		...(typed ? ["import type { ComponentProps } from 'react';"] : []),
		`import { nextIsland, nextIslandComponent } from '${NEXT}/island';`,
		`import * as Client from '${original}';`,
		'',
		...exports.components.map((exported) =>
			exported === 'default'
				? `export default ${island(exported)};`
				: `export const ${exported} = ${island(exported)};`
		),
		...(exports.others.length > 0
			? [`export { ${exports.others.join(', ')} } from '${original}';`]
			: []),
		...(typed ? [`export type * from '${original}';`] : []),
		'',
		'// The island registry imports these.',
		...exports.components.map(
			(exported) =>
				`export const ${registeredExportOf(exported)} = nextIslandComponent(Client.${exported});`
		),
		''
	].join('\n');
};

export type RegisteredIsland = {
	exported: string;
	/** Its island module, where it is going. */
	module: string;
	name: string;
};

/** The island registry: every island the fallback made. */
export const islandRegistryText = (
	registryPath: string,
	islands: readonly RegisteredIsland[]
) => {
	const sorted = [...islands].sort((left, right) =>
		left.name.localeCompare(right.name)
	);

	return [
		"import { defineIslandRegistry } from '@absolutejs/absolute/islands';",
		...sorted.map(
			(island) =>
				`import { ${registeredExportOf(island.exported)} as ${island.name} } from '${relativeImport(registryPath, island.module).replace(/\.[cm]?[jt]sx?$/, '')}';`
		),
		'',
		'export const islandRegistry = defineIslandRegistry({',
		`\treact: { ${sorted.map((island) => island.name).join(', ')} }`,
		'});',
		''
	].join('\n');
};

const besideSpecifier = (
	specifier: string,
	found: { index: boolean; path: string },
	suffix: string
) => {
	if (found.index) return `${specifier.replace(/\/$/, '')}/index.${suffix}`;
	const extension = /\.[cm]?[jt]sx?$/.exec(specifier)?.[0];

	return extension && found.path.endsWith(extension)
		? `${specifier.slice(0, -extension.length)}.${suffix}${extension}`
		: `${specifier}.${suffix}`;
};

/** A module's imports of the modules in `targets` pointed at the module
 *  beside each (`Counter.island`, `actions.action`), as written where the
 *  module was. Type-only imports keep the original. */
export const redirectClientImports = (
	path: string,
	text: string,
	project: ProjectSources,
	targets: ReadonlySet<string>,
	suffix = 'island'
) => {
	const source = parseSource(path, text);
	const edits: TextEdit[] = [];
	for (const statement of source.statements) {
		const literal =
			(ts.isImportDeclaration(statement) &&
				!statement.importClause?.isTypeOnly) ||
			(ts.isExportDeclaration(statement) && !statement.isTypeOnly)
				? statement.moduleSpecifier
				: undefined;
		if (!literal || !ts.isStringLiteral(literal)) continue;
		const found = resolveProjectImport(path, literal.text, project);
		if (!found || !targets.has(found.path)) continue;
		edits.push({
			end: literal.getEnd() - 1,
			start: literal.getStart(source) + 1,
			text: besideSpecifier(literal.text, found, suffix)
		});
	}

	return edits.length > 0 ? applyEdits(text, edits) : text;
};

/** The project file a module specifier written in `path` resolves to. */
export const resolveProjectImport = (
	path: string,
	specifier: string,
	project: ProjectSources
) => {
	const alias = isRelativeSpecifier(specifier)
		? undefined
		: project.aliases.find((candidate) =>
				specifier.startsWith(candidate.prefix)
			);

	return isRelativeSpecifier(specifier) || alias
		? resolveImport(
				path,
				specifier,
				(candidate) => project.files.has(candidate),
				alias
			)
		: undefined;
};
