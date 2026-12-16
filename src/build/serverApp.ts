import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type TS from 'typescript';
import { ts } from '../utils/lazyTypescript';

/* Which exported binding of the server entry is the Elysia app, so the
 * route map can be typed from it (types/routeRegistration.ts).
 *
 * The entry is the one the project runs: the path its package scripts
 * give `absolute dev`, `start`, `compile` or `prepare`, else the CLI's
 * default (`src/backend/server.ts`), else a root or `src/` `server.ts`.
 * In it, an export whose value is a `new Elysia(…)` chain, or a const
 * holding one that is exported by name or as the default, or Eden's
 * `export type App = typeof app` over such a const. The type alias is
 * preferred: it is what an Eden app already has, and exporting the value
 * itself can fail declaration emit (TS2883, the inferred type cannot be
 * named), which is why apps annotate it.
 *
 * An export annotated with a type (`server: AnyElysia`) is reported
 * apart: the annotation replaces Elysia's own type, so it carries no
 * routes, and saying so beats a route map that silently stays partial. */

export type ServerApp =
	| { exportName: string; file: string; kind: 'found' }
	| { file: string; kind: 'type'; typeName: string }
	| { file: string; kind: 'annotated'; name: string }
	| { kind: 'none' };

const DEFAULT_ENTRIES = ['src/backend/server.ts', 'server.ts', 'src/server.ts'];
const SCRIPT_ENTRY =
	/\babsolute\s+(?:dev|start|compile|prepare)\s+((?:\.\/)?[\w./-]+\.(?:ts|tsx|mts|js|mjs))/u;

const readJson = (path: string) => {
	try {
		const value: unknown = JSON.parse(readFileSync(path, 'utf-8'));

		return value;
	} catch {
		return undefined;
	}
};

/** The server entry the project's scripts name, or a default that exists. */
export const findServerEntry = (projectRoot: string) => {
	const pkg = readJson(join(projectRoot, 'package.json'));
	const scripts: unknown =
		typeof pkg === 'object' && pkg !== null
			? Reflect.get(pkg, 'scripts')
			: undefined;
	const named = Object.values(
		typeof scripts === 'object' && scripts !== null ? scripts : {}
	)
		.filter((script): script is string => typeof script === 'string')
		.map((script) => SCRIPT_ENTRY.exec(script)?.[1])
		.find(
			(entry): entry is string =>
				entry !== undefined && existsSync(join(projectRoot, entry))
		);

	return (
		named ??
		DEFAULT_ENTRIES.find((entry) => existsSync(join(projectRoot, entry)))
	);
};

/* `new Elysia(…)` at the root of a call/property chain:
 * `new Elysia().use(x).get(…).listen(3000)`. */
const isElysiaChain = (node: TS.Expression): boolean => {
	if (ts.isNewExpression(node))
		return (
			ts.isIdentifier(node.expression) &&
			node.expression.text === 'Elysia'
		);
	if (ts.isCallExpression(node)) return isElysiaChain(node.expression);
	if (ts.isPropertyAccessExpression(node))
		return isElysiaChain(node.expression);
	if (ts.isParenthesizedExpression(node))
		return isElysiaChain(node.expression);
	if (ts.isAwaitExpression(node)) return isElysiaChain(node.expression);

	return false;
};

type Binding = { annotated: boolean; exported: boolean; name: string };

const isExported = (node: TS.Node) =>
	ts.canHaveModifiers(node) &&
	(ts.getModifiers(node) ?? []).some(
		(modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword
	);

const elysiaBindings = (tree: TS.SourceFile) =>
	tree.statements.filter(ts.isVariableStatement).flatMap((statement) =>
		statement.declarationList.declarations
			.filter(
				(declaration) =>
					ts.isIdentifier(declaration.name) &&
					declaration.initializer !== undefined &&
					isElysiaChain(declaration.initializer)
			)
			.map((declaration) => {
				const binding: Binding = {
					annotated: declaration.type !== undefined,
					exported: isExported(statement),
					name: declaration.name.getText(tree)
				};

				return binding;
			})
	);

/* Names exported later: `export { app }`, `export { app as server }`,
 * `export default app`. Local name → exported name. */
const laterExports = (tree: TS.SourceFile) => {
	const names = new Map<string, string>();
	tree.statements.forEach((statement) => {
		if (
			ts.isExportAssignment(statement) &&
			!statement.isExportEquals &&
			ts.isIdentifier(statement.expression)
		)
			names.set(statement.expression.text, 'default');
		if (
			ts.isExportDeclaration(statement) &&
			!statement.moduleSpecifier &&
			statement.exportClause &&
			ts.isNamedExports(statement.exportClause)
		)
			statement.exportClause.elements.forEach((element) =>
				names.set(
					(element.propertyName ?? element.name).text,
					element.name.text
				)
			);
	});

	return names;
};

/* `export type App = typeof app`, where `app` holds an Elysia chain. */
const appTypeAlias = (tree: TS.SourceFile, bindings: readonly Binding[]) =>
	tree.statements
		.filter(ts.isTypeAliasDeclaration)
		.filter(isExported)
		.find((alias) => {
			const { type } = alias;
			if (!ts.isTypeQueryNode(type) || !ts.isIdentifier(type.exprName))
				return false;
			const name = type.exprName.text;

			return bindings.some(
				(binding) => binding.name === name && !binding.annotated
			);
		})?.name.text;

const defaultChain = (tree: TS.SourceFile) =>
	tree.statements.some(
		(statement) =>
			ts.isExportAssignment(statement) &&
			!statement.isExportEquals &&
			isElysiaChain(statement.expression)
	);

/** The Elysia app the server entry exports, if it exports one. */
export const findServerApp = (
	projectRoot: string,
	entry = findServerEntry(projectRoot)
) => {
	const none: ServerApp = { kind: 'none' };
	if (entry === undefined) return none;
	const file = join(projectRoot, entry);
	let source: string;
	try {
		source = readFileSync(file, 'utf-8');
	} catch {
		return none;
	}
	if (!source.includes('Elysia')) return none;
	const tree = ts.createSourceFile(
		file,
		source,
		ts.ScriptTarget.Latest,
		true
	);
	if (defaultChain(tree)) {
		const found: ServerApp = { exportName: 'default', file, kind: 'found' };

		return found;
	}
	const bindings = elysiaBindings(tree);
	const typeName = appTypeAlias(tree, bindings);
	if (typeName !== undefined) {
		const found: ServerApp = { file, kind: 'type', typeName };

		return found;
	}
	const later = laterExports(tree);
	const exported = bindings
		.map((binding) => ({
			...binding,
			exportName: binding.exported
				? binding.name
				: later.get(binding.name)
		}))
		.filter((binding) => binding.exportName !== undefined);
	const usable = exported.find((binding) => !binding.annotated);
	if (usable?.exportName !== undefined) {
		const found: ServerApp = {
			exportName: usable.exportName,
			file,
			kind: 'found'
		};

		return found;
	}
	const [annotated] = exported;
	if (annotated) {
		const report: ServerApp = {
			file,
			kind: 'annotated',
			name: annotated.name
		};

		return report;
	}

	return none;
};
