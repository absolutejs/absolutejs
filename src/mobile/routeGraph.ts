import { relative, resolve } from 'node:path';
import type TS from 'typescript';
import { ts } from '../utils/lazyTypescript';
import { isStrictlyInsideDirectory } from '../utils/isInsideDirectory';
import {
	findAbsoluteMobilePageCall,
	readAbsoluteMobileCompilerConfig
} from './routeMetadataTransform';

/* A mobile build needs four facts about the server: which export is the app,
 * the full pattern of every page route, and whether Auth's OIDC and push
 * routes are mounted. Importing the server to read them runs everything the
 * app does at startup (database clients, migrations, required secrets), so
 * this module reads them from the source instead, following the Elysia chain
 * from the entry's export. Nothing in the project is executed.
 *
 * It never guesses. A mount whose outcome depends on runtime values makes the
 * graph incomplete, and `unresolved` says where and why. */

export type AbsoluteMobileMountStatus = 'missing' | 'mounted' | 'unknown';

export type AbsoluteMobileServerExport = 'app' | 'default' | 'server';

export type AbsoluteMobileSourceRoute = {
	/** Absolute path of the source file that registers the route. */
	file: string;
	method: 'GET' | 'HEAD';
	pattern: string;
	/** `start:end` of the registering call, as the metadata transform keys it. */
	span: string;
};

export type AbsoluteMobileUnresolvedRoute = {
	location: string;
	reason: string;
};

export type AbsoluteMobileRouteGraph = {
	/** True when `routes` is exactly what the running app would register. */
	complete: boolean;
	exportName?: AbsoluteMobileServerExport;
	/** False when the entry has no export that could be the app. */
	exportsServer: boolean;
	oidc: AbsoluteMobileMountStatus;
	push: AbsoluteMobileMountStatus;
	routes: AbsoluteMobileSourceRoute[];
	unresolved: AbsoluteMobileUnresolvedRoute[];
};

type RegisteredRoute = {
	method: string;
	page?: { file: string; span: string };
	pattern: string;
};

type AppValue = { kind: 'app'; prefix: string; routes: RegisteredRoute[] };
type Bindings = ReadonlyMap<TS.Symbol, SourceValue>;
type FunctionValue = {
	bindings: Bindings;
	kind: 'function';
	node: TS.ArrowFunction | TS.FunctionDeclaration | TS.FunctionExpression;
};
type ObjectValue = {
	bindings: Bindings;
	kind: 'object';
	node: TS.ObjectLiteralExpression;
};
type SourceValue =
	| AppValue
	| FunctionValue
	| ObjectValue
	| { kind: 'external'; module: string; name: string }
	| { items: SourceValue[]; kind: 'list' }
	/** Cannot register a route: a literal, or nothing at all. */
	| { kind: 'inert' }
	| { kind: 'unknown' };

type Evaluate<Node> = (node: Node, bindings: Bindings) => SourceValue;
type CallFunction = (
	target: FunctionValue,
	args: readonly SourceValue[]
) => SourceValue;
type EvaluateElement = (
	element: TS.Expression,
	bindings: Bindings
) => SourceValue[];
type EvaluateUncertain = (
	expressions: readonly TS.Expression[],
	node: TS.Node,
	bindings: Bindings
) => SourceValue;
type EvaluateVariable = (
	declaration: TS.VariableDeclaration,
	symbol: TS.Symbol,
	bindings: Bindings
) => SourceValue;
type ReadStaticText = (
	expression: TS.Expression,
	bindings: Bindings
) => string | undefined;
type FoundProperty = {
	owner: ObjectValue;
	property: Exclude<TS.ObjectLiteralElementLike, TS.SpreadAssignment>;
};
type FindProperty = (
	value: ObjectValue,
	name: string
) => FoundProperty | 'unknown' | undefined;

const SERVER_EXPORTS: readonly AbsoluteMobileServerExport[] = [
	'server',
	'app',
	'default'
];
const ROUTE_METHODS = new Set([
	'all',
	'connect',
	'delete',
	'get',
	'head',
	'options',
	'patch',
	'post',
	'put'
]);
const MOUNTING_METHODS = new Set([...ROUTE_METHODS, 'group', 'guard', 'use']);
const OIDC_PATTERN = '/.well-known/openid-configuration';
const PUSH_PATTERNS = new Set(['/auth/mobile/push', '/auth/push']);
const AUTH_MODULE = '@absolutejs/auth';
/* Packages known not to serve Auth's routes. Any other package might wrap
 * Auth, so its presence turns "missing" into "unknown". */
const ROUTELESS_MODULE =
	/^(?:@absolutejs\/|@elysia\/|@elysiajs\/|elysia(?:\/|$))/u;
const INERT: SourceValue = { kind: 'inert' };
const UNKNOWN: SourceValue = { kind: 'unknown' };
const NO_BINDINGS: Bindings = new Map();

const joinPattern = (prefix: string, path: string) => {
	if (path === '') return prefix;

	return `${prefix}${path.startsWith('/') ? path : `/${path}`}`;
};

const normalizePrefix = (value: string) => {
	const trimmed = value.replace(/\/+$/u, '');
	if (trimmed === '' || trimmed.startsWith('/')) return trimmed;

	return `/${trimmed}`;
};

const isStaticValue = (node: TS.Node) =>
	ts.isLiteralExpression(node) ||
	node.kind === ts.SyntaxKind.TrueKeyword ||
	node.kind === ts.SyntaxKind.FalseKeyword ||
	node.kind === ts.SyntaxKind.NullKeyword ||
	(ts.isIdentifier(node) && node.text === 'undefined') ||
	ts.isVoidExpression(node);

const unwrap: (node: TS.Expression) => TS.Expression = (node) => {
	if (
		ts.isParenthesizedExpression(node) ||
		ts.isAsExpression(node) ||
		ts.isSatisfiesExpression(node) ||
		ts.isNonNullExpression(node) ||
		ts.isTypeAssertionExpression(node) ||
		ts.isAwaitExpression(node)
	)
		return unwrap(node.expression);

	return node;
};

const findNamed = (
	property: FoundProperty['property'],
	owner: ObjectValue,
	name: string
) => {
	if (ts.isComputedPropertyName(property.name)) return 'unknown';

	return property.name.text === name
		? ({ owner, property } satisfies FoundProperty)
		: undefined;
};

const isPagePattern = (route: RegisteredRoute) => route.page !== undefined;

const routeSpan = (call: TS.CallExpression) => `${call.getStart()}:${call.end}`;

const pageRouteKey = (file: string, span: string) => `${file}#${span}`;

/** `app.get('/path', () => handle…PageRequest(…))`, the only form the metadata
 * transform turns into a mobile page. */
const isPageRouteCall = (node: TS.Node): node is TS.CallExpression => {
	if (
		!ts.isCallExpression(node) ||
		!ts.isPropertyAccessExpression(node.expression)
	)
		return false;
	const method = node.expression.name.text;
	const [path] = node.arguments;

	return (
		(method === 'get' || method === 'head') &&
		path !== undefined &&
		ts.isStringLiteralLike(path) &&
		findAbsoluteMobilePageCall(node.arguments.slice(1)) !== undefined
	);
};

/** Only the project's own modules are loaded: no packages and no lib files,
 * which is what keeps this cheap enough to run before the build. */
const createSourceProgram = (entry: string, projectRoot: string) => {
	const { options: configured } = readAbsoluteMobileCompilerConfig(
		entry,
		projectRoot
	);
	const options: TS.CompilerOptions = {
		...configured,
		allowJs: true,
		composite: false,
		incremental: false,
		noEmit: true,
		noLib: true,
		tsBuildInfoFile: undefined,
		types: []
	};
	const host = ts.createCompilerHost(options, true);
	const resolveProjectModule = (specifier: string, from: string) => {
		const { resolvedModule } = ts.resolveModuleName(
			specifier,
			from,
			options,
			host
		);
		if (!resolvedModule) return undefined;
		const file = resolve(resolvedModule.resolvedFileName);
		const isProjectModule =
			!resolvedModule.isExternalLibraryImport &&
			!file.replaceAll('\\', '/').includes('/node_modules/') &&
			!/\.d\.[cm]?ts$/u.test(file) &&
			isStrictlyInsideDirectory(projectRoot, file);

		return isProjectModule ? resolvedModule : undefined;
	};
	host.resolveModuleNameLiterals = (literals, from) =>
		literals.map(({ text }) => ({
			resolvedModule: resolveProjectModule(text, from)
		}));

	return ts.createProgram([entry], options, host);
};

const importedFrom = (declaration: TS.Declaration) => {
	let node: TS.Node = declaration;
	while (!ts.isSourceFile(node)) {
		if (
			(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
			node.moduleSpecifier &&
			ts.isStringLiteral(node.moduleSpecifier)
		)
			return node.moduleSpecifier.text;
		node = node.parent;
	}

	return undefined;
};

const importedName = (declaration: TS.Declaration, symbol: TS.Symbol) => {
	if (ts.isImportSpecifier(declaration) || ts.isExportSpecifier(declaration))
		return (declaration.propertyName ?? declaration.name).text;
	if (ts.isNamespaceImport(declaration)) return '*';

	return symbol.name;
};

const returnExpressions = (body: TS.Block) => {
	const found: TS.Expression[] = [];
	const visit = (node: TS.Node) => {
		if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
		if (ts.isReturnStatement(node) && node.expression)
			found.push(node.expression);
		ts.forEachChild(node, visit);
	};
	ts.forEachChild(body, visit);

	return found;
};

/** The outermost call of a chain that starts at `node`:
 * `app` in `app.use(a).get(b)` gives the whole expression. */
const chainCall = (node: TS.Node) => {
	let current = node;
	let mounts = false;
	while (
		ts.isPropertyAccessExpression(current.parent) &&
		current.parent.expression === current &&
		ts.isCallExpression(current.parent.parent) &&
		current.parent.parent.expression === current.parent
	) {
		mounts ||= MOUNTING_METHODS.has(current.parent.name.text);
		current = current.parent.parent;
	}
	if (current !== node && ts.isCallExpression(current))
		return { call: current, mounts };
	if (
		ts.isCallExpression(node.parent) &&
		node.parent.arguments.some((argument) => argument === node)
	)
		return { call: node.parent, mounts: false };

	return undefined;
};

const enclosingStatement = (node: TS.Node) => {
	let current = node;
	while (
		ts.isAwaitExpression(current.parent) ||
		ts.isVoidExpression(current.parent) ||
		ts.isParenthesizedExpression(current.parent)
	)
		current = current.parent;

	return current.parent;
};

class RouteGraphReader {
	readonly unresolved: AbsoluteMobileUnresolvedRoute[] = [];
	blocked = false;
	oidc: AbsoluteMobileMountStatus = 'missing';
	push: AbsoluteMobileMountStatus = 'missing';
	private readonly active = new Set<TS.Node>();
	private readonly checker: TS.TypeChecker;
	private pagesAdded = 0;
	private readonly projectRoot: string;
	private readonly reached = new Set<string>();
	private readonly variables = new Map<TS.Symbol, SourceValue>();

	constructor(checker: TS.TypeChecker, projectRoot: string) {
		this.checker = checker;
		this.projectRoot = projectRoot;
	}

	hasReached(call: TS.CallExpression) {
		return this.reached.has(
			pageRouteKey(
				resolve(call.getSourceFile().fileName),
				routeSpan(call)
			)
		);
	}

	readonly evaluateSymbol: Evaluate<TS.Symbol> = (unresolved, bindings) => {
		const bound = bindings.get(unresolved);
		if (bound) return bound;
		const symbol =
			unresolved.flags & ts.SymbolFlags.Alias
				? this.checker.getAliasedSymbol(unresolved)
				: unresolved;
		const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0];
		if (!declaration) return this.externalSymbol(unresolved);
		const known = bindings.get(symbol) ?? this.variables.get(symbol);
		if (known) return known;
		if (ts.isFunctionDeclaration(declaration))
			return { bindings, kind: 'function', node: declaration };
		if (ts.isExportAssignment(declaration))
			return this.evaluate(declaration.expression, bindings);
		if (ts.isBindingElement(declaration))
			return this.evaluateBinding(declaration, bindings);
		if (!ts.isVariableDeclaration(declaration) || !declaration.initializer)
			return UNKNOWN;

		return this.evaluateVariable(declaration, symbol, bindings);
	};

	record(node: TS.Node, reason: string, blocking = false) {
		if (blocking) this.blocked = true;
		const source = node.getSourceFile();
		const { line } = source.getLineAndCharacterOfPosition(node.getStart());
		const file = relative(this.projectRoot, source.fileName).replaceAll(
			'\\',
			'/'
		);
		const location = `${file}:${line + 1}`;
		if (
			!this.unresolved.some(
				(entry) =>
					entry.location === location && entry.reason === reason
			)
		)
			this.unresolved.push({ location, reason });
	}

	private addRoute(app: AppValue, route: RegisteredRoute) {
		if (route.page) this.pagesAdded++;
		app.routes.push({
			...route,
			pattern: joinPattern(app.prefix, route.pattern)
		});
	}

	private applyMethod(
		app: AppValue,
		method: string,
		call: TS.CallExpression,
		bindings: Bindings
	) {
		if (ROUTE_METHODS.has(method)) this.registerRoute(app, method, call);
		else if (method === 'route') {
			const [, path] = call.arguments;
			if (path && ts.isStringLiteralLike(path))
				this.addRoute(app, { method: 'ALL', pattern: path.text });
		} else if (method === 'use') {
			const [plugin] = call.arguments;
			if (plugin)
				this.mount(app, this.evaluate(plugin, bindings), plugin);
		} else if (method === 'group' || method === 'guard')
			this.applyScope(app, method, call, bindings);

		return app;
	}

	private applyScope(
		app: AppValue,
		method: 'group' | 'guard',
		call: TS.CallExpression,
		bindings: Bindings
	) {
		const callback = call.arguments.at(-1);
		if (!callback) return;
		const scoped = this.evaluate(callback, bindings);
		if (scoped.kind !== 'function') {
			if (method === 'group')
				this.record(call, 'a group whose callback is not in source');

			return;
		}
		const [path] = call.arguments;
		const prefix =
			method === 'group' && path
				? this.staticText(path, bindings)
				: undefined;
		// Elysia keeps what the callback registers on its own instance and
		// ignores what it returns.
		const child: AppValue = {
			kind: 'app',
			prefix: normalizePrefix(prefix ?? ''),
			routes: []
		};
		this.callFunction(scoped, [child]);
		if (
			method === 'group' &&
			prefix === undefined &&
			child.routes.some(isPagePattern)
		)
			this.record(call, 'a group prefix computed at runtime', true);
		for (const route of child.routes) this.addRoute(app, route);
	}

	/** Statements that register on an app after it was created:
	 * `app.get(…)`, `register(app)`, `const server = app.use(…)`. */
	private applyStatements(
		symbol: TS.Symbol,
		scope: TS.Node,
		bindings: Bindings
	) {
		const visit = (node: TS.Node) => {
			if (
				ts.isIdentifier(node) &&
				this.symbolOf(node) === symbol &&
				!ts.isVariableDeclaration(node.parent)
			)
				this.applyUse(node, scope, bindings);
			ts.forEachChild(node, visit);
		};
		ts.forEachChild(scope, visit);
	}

	private applyUse(node: TS.Identifier, scope: TS.Node, bindings: Bindings) {
		const chain = chainCall(node);
		if (!chain) return;
		const statement = enclosingStatement(chain.call);
		if (
			ts.isVariableDeclaration(statement) &&
			ts.isIdentifier(statement.name) &&
			statement.parent.parent.parent === scope
		) {
			const declared = this.symbolOf(statement.name);
			if (declared && chain.mounts && !this.active.has(statement))
				this.evaluateSymbol(declared, bindings);

			return;
		}
		if (!ts.isExpressionStatement(statement)) return;
		if (statement.parent === scope) {
			this.evaluate(chain.call, bindings);

			return;
		}
		this.evaluateUncertain([chain.call], statement, bindings);
	}

	private readonly callFunction: CallFunction = (target, args) => {
		const { node } = target;
		if (!node.body || this.active.has(node)) return UNKNOWN;
		const bindings = new Map(target.bindings);
		const apps: TS.Symbol[] = [];
		node.parameters.forEach((parameter, index) => {
			const symbol = ts.isIdentifier(parameter.name)
				? this.symbolOf(parameter.name)
				: undefined;
			if (!symbol) return;
			const value = args[index] ?? UNKNOWN;
			bindings.set(symbol, value);
			if (value.kind === 'app') apps.push(symbol);
		});
		this.active.add(node);
		try {
			const { body } = node;
			if (!ts.isBlock(body)) return this.evaluate(body, bindings);
			for (const symbol of apps)
				this.applyStatements(symbol, body, bindings);
			const returned = returnExpressions(body);
			const [only] = returned;
			if (!only) return INERT;
			if (returned.length === 1) return this.evaluate(only, bindings);

			return this.evaluateUncertain(returned, node, bindings);
		} finally {
			this.active.delete(node);
		}
	};

	private readonly evaluate: Evaluate<TS.Expression> = (
		expression,
		bindings
	) => {
		const node = unwrap(expression);
		if (isStaticValue(node)) return INERT;
		if (ts.isNewExpression(node)) return this.evaluateNew(node, bindings);
		if (ts.isCallExpression(node)) return this.evaluateCall(node, bindings);
		if (ts.isIdentifier(node)) {
			const symbol = this.symbolOf(node);

			return symbol ? this.evaluateSymbol(symbol, bindings) : UNKNOWN;
		}
		if (ts.isPropertyAccessExpression(node))
			return this.evaluateProperty(node, bindings);
		if (ts.isArrowFunction(node) || ts.isFunctionExpression(node))
			return { bindings, kind: 'function', node };
		if (ts.isObjectLiteralExpression(node))
			return { bindings, kind: 'object', node };
		if (ts.isArrayLiteralExpression(node))
			return {
				items: node.elements.flatMap((element) =>
					this.evaluateElement(element, bindings)
				),
				kind: 'list'
			};
		if (ts.isConditionalExpression(node))
			return this.evaluateUncertain(
				[node.whenTrue, node.whenFalse],
				node,
				bindings
			);
		if (ts.isBinaryExpression(node))
			return this.evaluateUncertain(
				[node.left, node.right],
				node,
				bindings
			);

		return UNKNOWN;
	};

	private readonly evaluateBinding: Evaluate<TS.BindingElement> = (
		declaration,
		bindings
	) => {
		const source = declaration.parent.parent;
		if (!ts.isVariableDeclaration(source) || !source.initializer)
			return UNKNOWN;
		const value = this.evaluate(source.initializer, bindings);
		if (value.kind !== 'object') return value;
		const name = declaration.propertyName ?? declaration.name;

		return ts.isIdentifier(name)
			? (this.objectProperty(value, name.text) ?? UNKNOWN)
			: UNKNOWN;
	};

	private readonly evaluateCall: Evaluate<TS.CallExpression> = (
		node,
		bindings
	) => {
		const callee = unwrap(node.expression);
		if (callee.kind === ts.SyntaxKind.ImportKeyword)
			return this.evaluateImport(node, bindings);
		if (ts.isPropertyAccessExpression(callee)) {
			const receiver = this.evaluate(callee.expression, bindings);
			if (receiver.kind === 'app')
				return this.applyMethod(
					receiver,
					callee.name.text,
					node,
					bindings
				);
			if (receiver.kind === 'external' && receiver.name !== '*')
				return receiver;
		}
		const target = this.evaluate(callee, bindings);
		if (target.kind === 'function')
			return this.callFunction(
				target,
				node.arguments.map((argument) =>
					this.evaluate(argument, bindings)
				)
			);
		if (target.kind !== 'external') return UNKNOWN;
		this.inspectAuthCall(target, node, bindings);

		return target;
	};

	private readonly evaluateElement: EvaluateElement = (element, bindings) => {
		if (!ts.isSpreadElement(element))
			return [this.evaluate(element, bindings)];
		const spread = this.evaluate(element.expression, bindings);

		return spread.kind === 'list' ? spread.items : [UNKNOWN];
	};

	private readonly evaluateImport: Evaluate<TS.CallExpression> = (
		node,
		bindings
	) => {
		const [specifier] = node.arguments;
		if (!specifier || !ts.isStringLiteralLike(specifier)) return UNKNOWN;
		const module = this.checker.getSymbolAtLocation(specifier);
		if (!module)
			return {
				kind: 'external',
				module: specifier.text,
				name: 'default'
			};
		const exported = this.checker
			.getExportsOfModule(module)
			.find(({ name }) => name === 'default');

		return exported ? this.evaluateSymbol(exported, bindings) : UNKNOWN;
	};

	private readonly evaluateNew: Evaluate<TS.NewExpression> = (
		node,
		bindings
	) => {
		const constructed = this.evaluate(node.expression, bindings);
		if (constructed.kind !== 'external' || constructed.name !== 'Elysia')
			return constructed.kind === 'external' ? constructed : UNKNOWN;
		const [options] = node.arguments ?? [];
		const app: AppValue = { kind: 'app', prefix: '', routes: [] };
		if (!options) return app;
		const configured = this.evaluate(options, bindings);
		const prefix =
			configured.kind === 'object'
				? this.objectText(configured, 'prefix')
				: undefined;
		if (configured.kind !== 'object' || prefix === null)
			this.record(node, 'an Elysia prefix computed at runtime', true);
		app.prefix = normalizePrefix(prefix ?? '');

		return app;
	};

	private readonly evaluateProperty: Evaluate<TS.PropertyAccessExpression> = (
		node,
		bindings
	) => {
		const symbol = this.symbolOf(node.name);
		const declaration = symbol?.declarations?.[0];
		// A namespace import's member is itself a declaration to follow.
		if (
			symbol &&
			declaration &&
			!ts.isPropertyAssignment(declaration) &&
			!ts.isShorthandPropertyAssignment(declaration)
		)
			return this.evaluateSymbol(symbol, bindings);
		const owner = this.evaluate(node.expression, bindings);
		if (owner.kind === 'object')
			return this.objectProperty(owner, node.name.text) ?? UNKNOWN;
		if (owner.kind === 'external')
			return { ...owner, name: node.name.text };

		return UNKNOWN;
	};

	/** Evaluate expressions of which the running app picks some. They only
	 * matter when one of them carries a page route. */
	private readonly evaluateUncertain: EvaluateUncertain = (
		expressions,
		node,
		bindings
	) => {
		const scratch: AppValue = { kind: 'app', prefix: '', routes: [] };
		const before = this.pagesAdded;
		const values = expressions.map((expression) =>
			this.evaluate(expression, bindings)
		);
		// `return app` from every path of a plugin: one outcome after all.
		const [first] = values;
		if (
			first?.kind === 'app' &&
			values.every((value) => value === first) &&
			this.pagesAdded === before
		)
			return first;
		for (const value of values)
			if (value.kind !== 'unknown') this.mount(scratch, value, node);
		if (this.pagesAdded > before || scratch.routes.some(isPagePattern))
			this.record(node, 'page routes registered conditionally', true);

		return INERT;
	};

	private readonly evaluateVariable: EvaluateVariable = (
		declaration,
		symbol,
		bindings
	) => {
		if (!declaration.initializer || this.active.has(declaration))
			return UNKNOWN;
		this.active.add(declaration);
		try {
			const value = this.evaluate(declaration.initializer, bindings);
			const scope = declaration.parent.parent.parent;
			const isModuleLevel = ts.isSourceFile(scope);
			const inner = isModuleLevel
				? bindings
				: new Map(bindings).set(symbol, value);
			if (isModuleLevel) this.variables.set(symbol, value);
			if (value.kind === 'app')
				this.applyStatements(symbol, scope, inner);

			return value;
		} finally {
			this.active.delete(declaration);
		}
	};

	private externalSymbol(symbol: TS.Symbol) {
		const declaration = symbol.declarations?.[0];
		const module = declaration ? importedFrom(declaration) : undefined;
		if (!declaration || module === undefined) return UNKNOWN;

		return {
			kind: 'external',
			module,
			name: importedName(declaration, symbol)
		} satisfies SourceValue;
	}

	private inspectAuthCall(
		target: { module: string; name: string },
		node: TS.CallExpression,
		bindings: Bindings
	) {
		if (
			target.module !== AUTH_MODULE &&
			!target.module.startsWith(`${AUTH_MODULE}/`)
		)
			return;
		if (target.name === 'oidcProviderRoutes') this.oidc = 'mounted';
		if (target.name !== 'auth') return;
		const [argument] = node.arguments;
		const config = argument ? this.evaluate(argument, bindings) : UNKNOWN;
		const status = (...names: string[]) => {
			if (config.kind !== 'object') return 'unknown';
			const found = names.map((name) =>
				this.propertyStatus(config, name)
			);
			if (found.includes('mounted')) return 'mounted';

			return found.includes('unknown') ? 'unknown' : 'missing';
		};
		if (this.oidc !== 'mounted') this.oidc = status('oidc');
		if (this.push !== 'mounted') this.push = status('push', 'nativePush');
	}

	private mount(app: AppValue, value: SourceValue, node: TS.Node) {
		if (value.kind === 'app') {
			for (const route of [...value.routes]) this.addRoute(app, route);
		} else if (value.kind === 'list')
			for (const item of value.items) this.mount(app, item, node);
		else if (value.kind === 'function') {
			const result = this.callFunction(value, [app]);
			if (result !== app) this.mount(app, result, node);
		} else if (value.kind === 'object') {
			const plugin = this.objectProperty(value, 'default');
			if (plugin) this.mount(app, plugin, node);
		} else if (value.kind === 'external') {
			if (!ROUTELESS_MODULE.test(value.module)) this.obscureAuthRoutes();
		} else if (value.kind === 'unknown') {
			this.obscureAuthRoutes();
			this.record(node, 'a plugin chosen at runtime');
		}
	}

	/** The last property that sets `name`, looking through spreads.
	 * `unknown` when a spread or a computed key could be setting it. */
	private readonly findProperty: FindProperty = (value, name) => {
		for (const property of [...value.node.properties].reverse()) {
			const found = ts.isSpreadAssignment(property)
				? this.findSpread(property, value, name)
				: findNamed(property, value, name);
			if (found) return found;
		}

		return undefined;
	};

	private findSpread(
		property: TS.SpreadAssignment,
		value: ObjectValue,
		name: string
	) {
		const spread = this.evaluate(property.expression, value.bindings);

		return spread.kind === 'object'
			? this.findProperty(spread, name)
			: 'unknown';
	}

	private objectProperty(value: ObjectValue, name: string) {
		const found = this.findProperty(value, name);
		if (!found) return undefined;
		if (found === 'unknown') return UNKNOWN;
		const { owner, property } = found;
		if (ts.isPropertyAssignment(property))
			return this.evaluate(property.initializer, owner.bindings);
		if (!ts.isShorthandPropertyAssignment(property)) return UNKNOWN;
		const symbol = this.checker.getShorthandAssignmentValueSymbol(property);

		return symbol ? this.evaluateSymbol(symbol, owner.bindings) : UNKNOWN;
	}

	/** The property's text, undefined when absent, null when not static. */
	private objectText(value: ObjectValue, name: string) {
		const found = this.findProperty(value, name);
		if (!found) return undefined;
		if (found === 'unknown' || !ts.isPropertyAssignment(found.property))
			return null;

		return (
			this.staticText(found.property.initializer, found.owner.bindings) ??
			null
		);
	}

	private obscureAuthRoutes() {
		if (this.oidc === 'missing') this.oidc = 'unknown';
		if (this.push === 'missing') this.push = 'unknown';
	}

	private propertyStatus(config: ObjectValue, name: string) {
		const found = this.findProperty(config, name);
		if (!found) return 'missing';
		if (found === 'unknown') return 'unknown';

		return ts.isPropertyAssignment(found.property) &&
			isStaticValue(unwrap(found.property.initializer))
			? 'missing'
			: 'mounted';
	}

	private registerRoute(
		app: AppValue,
		method: string,
		call: TS.CallExpression
	) {
		const [path] = call.arguments;
		if (!path || !ts.isStringLiteralLike(path)) return;
		const pattern = path.text;
		if (!isPageRouteCall(call)) {
			this.addRoute(app, { method: method.toUpperCase(), pattern });

			return;
		}
		const file = resolve(call.getSourceFile().fileName);
		const span = routeSpan(call);
		this.reached.add(pageRouteKey(file, span));
		this.addRoute(app, {
			method: method.toUpperCase(),
			page: { file, span },
			pattern
		});
	}

	private readonly staticText: ReadStaticText = (expression, bindings) => {
		const node = unwrap(expression);
		if (ts.isStringLiteralLike(node)) return node.text;
		if (!ts.isIdentifier(node)) return undefined;
		const unresolved = this.symbolOf(node);
		if (!unresolved || bindings.has(unresolved)) return undefined;
		const symbol =
			unresolved.flags & ts.SymbolFlags.Alias
				? this.checker.getAliasedSymbol(unresolved)
				: unresolved;
		const declaration = symbol.valueDeclaration;
		if (
			!declaration ||
			!ts.isVariableDeclaration(declaration) ||
			!declaration.initializer ||
			!(declaration.parent.flags & ts.NodeFlags.Const)
		)
			return undefined;

		return this.staticText(declaration.initializer, bindings);
	};

	private symbolOf(node: TS.Node) {
		return this.checker.getSymbolAtLocation(node);
	}
}

const findServerApp = (
	reader: RouteGraphReader,
	exported: ReadonlyMap<string, TS.Symbol>
) => {
	for (const name of SERVER_EXPORTS) {
		const symbol = exported.get(name);
		if (!symbol) continue;
		const value = reader.evaluateSymbol(symbol, NO_BINDINGS);
		if (value.kind === 'app') return { name, routes: value.routes };
		if (value.kind !== 'external' && value.kind !== 'unknown') continue;
		const declaration = symbol.declarations?.[0];
		if (declaration)
			reader.record(
				declaration,
				`the \`${name}\` export is not built from \`new Elysia()\` in project source`,
				true
			);

		return undefined;
	}

	return undefined;
};

/** A project file whose page routes the walk from the entry never met. */
const recordUnreachedPages = (
	program: TS.Program,
	reader: RouteGraphReader
) => {
	const visit = (node: TS.Node) => {
		if (isPageRouteCall(node) && !reader.hasReached(node))
			reader.record(
				node.expression.getLastToken() ?? node,
				'a page route whose mount could not be followed from the server export',
				true
			);
		ts.forEachChild(node, visit);
	};
	for (const sourceFile of program.getSourceFiles())
		ts.forEachChild(sourceFile, visit);
};

const pageRoutes = (routes: readonly RegisteredRoute[]) => {
	const unique = new Map<string, AbsoluteMobileSourceRoute>();
	for (const { method, page, pattern } of routes) {
		if (!page || (method !== 'GET' && method !== 'HEAD')) continue;
		unique.set(
			`${method} ${pattern} ${pageRouteKey(page.file, page.span)}`,
			{ file: page.file, method, pattern, span: page.span }
		);
	}

	return [...unique.values()];
};

/** Read the mobile route graph of a server entry without running it. */
export const readAbsoluteMobileRouteGraph = (options: {
	entry: string;
	projectRoot: string;
}): AbsoluteMobileRouteGraph => {
	const projectRoot = resolve(options.projectRoot);
	const entry = resolve(projectRoot, options.entry);
	const program = createSourceProgram(entry, projectRoot);
	const checker = program.getTypeChecker();
	const reader = new RouteGraphReader(checker, projectRoot);
	const source = program.getSourceFile(entry);
	const module = source && checker.getSymbolAtLocation(source);
	const exported = new Map(
		(module ? checker.getExportsOfModule(module) : []).map((symbol) => [
			symbol.name,
			symbol
		])
	);
	const server = findServerApp(reader, exported);
	recordUnreachedPages(program, reader);
	const routes = server?.routes ?? [];
	const serves = (matches: (pattern: string) => boolean) =>
		routes.some(({ pattern }) => matches(pattern));

	return {
		complete: server !== undefined && !reader.blocked,
		...(server ? { exportName: server.name } : {}),
		exportsServer: SERVER_EXPORTS.some((name) => exported.has(name)),
		oidc: serves((pattern) => pattern === OIDC_PATTERN)
			? 'mounted'
			: reader.oidc,
		push: serves((pattern) => PUSH_PATTERNS.has(pattern))
			? 'mounted'
			: reader.push,
		routes: pageRoutes(routes),
		unresolved: reader.unresolved
	};
};
