/* Inline server actions in the App Router conversion
 * (docs/NEXTJS_MIGRATION_PLAN.md, "Server actions"): a `'use server'`
 * function inside a server component.
 *
 * Next compiles each into a module-level action and binds what it closes
 * over, encrypted. The conversion does the same in source, before the
 * rest of it runs:
 *
 * - each action moves to a generated `'use server'` module beside its file
 *   (`page.actions.ts`), with what it captured from the component as its
 *   first parameters, typed as they were where the checker can say;
 * - where it was, `const remove = nextCapture(removeAction, id)`: the
 *   captured values bound, encrypted with a key from `ABSOLUTE_SECRET` so the browser can
 *   neither change them nor move them to another action.
 *
 * The generated module is then a `'use server'` module like any other:
 * routed, with a stand-in, its forms rewritten (serverActions.ts). A route
 * with one renders on the server only, so the signing never runs in a
 * browser (appRouter.ts). An action that uses something declared at the
 * top of its file other than an import, or a function or class from the
 * component, cannot move and is reported. */

import type TypeScript from 'typescript';
import { ts } from '../../utils/lazyTypescript';
import { isClientModule } from './fallback';
import type { PathAlias } from './imports';
import { insertAfterImports, NEXT, SCRIPT_RE } from './pagesRouter';
import { isServerActionModule } from './serverActions';
import { applyEdits, type NextFinding, type TextEdit } from './source';

const ROOT = '/__next_conversion__/';

type FunctionLike =
	| TypeScript.ArrowFunction
	| TypeScript.FunctionDeclaration
	| TypeScript.FunctionExpression;

const isInlineAction = (node: TypeScript.Node): node is FunctionLike => {
	if (
		!ts.isFunctionDeclaration(node) &&
		!ts.isArrowFunction(node) &&
		!ts.isFunctionExpression(node)
	)
		return false;
	const { body } = node;
	const [first] = body && ts.isBlock(body) ? body.statements : [];

	return (
		first !== undefined &&
		ts.isExpressionStatement(first) &&
		ts.isStringLiteral(first.expression) &&
		first.expression.text === 'use server'
	);
};

/* ---- The program the checker reads: the project, from the files map. */

const programOver = (
	files: ReadonlyMap<string, string>,
	roots: readonly string[],
	aliases: readonly PathAlias[]
) => {
	const options: TypeScript.CompilerOptions = {
		allowJs: true,
		baseUrl: ROOT,
		jsx: ts.JsxEmit.Preserve,
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		noEmit: true,
		paths: Object.fromEntries(
			aliases.map((alias) => [`${alias.prefix}*`, [`${alias.dir}*`]])
		),
		skipLibCheck: true,
		strict: true,
		target: ts.ScriptTarget.ESNext
	};
	const base = ts.createCompilerHost(options);
	const inProject = (fileName: string) =>
		fileName.startsWith(ROOT) ? fileName.slice(ROOT.length) : undefined;
	const host: TypeScript.CompilerHost = {
		...base,
		fileExists: (fileName) => {
			const path = inProject(fileName);

			return path === undefined
				? base.fileExists(fileName)
				: files.has(path);
		},
		getCurrentDirectory: () => ROOT,
		getSourceFile: (fileName, languageVersion, onError) => {
			const path = inProject(fileName);
			if (path === undefined)
				return base.getSourceFile(fileName, languageVersion, onError);
			const text = files.get(path);

			return text === undefined
				? undefined
				: ts.createSourceFile(fileName, text, languageVersion, true);
		},
		readFile: (fileName) => {
			const path = inProject(fileName);

			return path === undefined
				? base.readFile(fileName)
				: files.get(path);
		}
	};

	return ts.createProgram(
		roots.map((root) => `${ROOT}${root}`),
		options,
		host
	);
};

/* ---- What an action uses from around it. */

const DECLARATION_KINDS = new Set<TypeScript.SyntaxKind>();
const declarationKinds = () => {
	if (DECLARATION_KINDS.size === 0)
		for (const kind of [
			ts.SyntaxKind.BindingElement,
			ts.SyntaxKind.ClassDeclaration,
			ts.SyntaxKind.EnumDeclaration,
			ts.SyntaxKind.FunctionDeclaration,
			ts.SyntaxKind.ImportClause,
			ts.SyntaxKind.ImportEqualsDeclaration,
			ts.SyntaxKind.ImportSpecifier,
			ts.SyntaxKind.InterfaceDeclaration,
			ts.SyntaxKind.NamespaceImport,
			ts.SyntaxKind.Parameter,
			ts.SyntaxKind.TypeAliasDeclaration,
			ts.SyntaxKind.VariableDeclaration
		])
			DECLARATION_KINDS.add(kind);

	return DECLARATION_KINDS;
};

const isImportDeclarationNode = (node: TypeScript.Node) =>
	ts.isImportSpecifier(node) ||
	ts.isImportClause(node) ||
	ts.isNamespaceImport(node) ||
	ts.isImportEqualsDeclaration(node);

/* Whether a declaration is at the top of its file: no function or class
 * between it and the file. */
const isModuleScoped = (node: TypeScript.Node) => {
	let { parent } = node;
	while (parent && !ts.isSourceFile(parent)) {
		if (
			ts.isFunctionLike(parent) ||
			ts.isClassLike(parent) ||
			ts.isModuleBlock(parent)
		)
			return false;
		({ parent } = parent);
	}

	return true;
};

const isWithin = (node: TypeScript.Node, container: TypeScript.Node) =>
	node.getStart() >= container.getStart() &&
	node.getEnd() <= container.getEnd();

/* An identifier that names something rather than reading it: `a.b`'s `b`,
 * an object key, a destructured property's key. */
const isNamePosition = (node: TypeScript.Identifier) => {
	const { parent } = node;

	return (
		(ts.isPropertyAccessExpression(parent) && parent.name === node) ||
		(ts.isPropertyAssignment(parent) && parent.name === node) ||
		(ts.isBindingElement(parent) && parent.propertyName === node) ||
		(ts.isQualifiedName(parent) && parent.right === node) ||
		ts.isJsxAttribute(parent)
	);
};

type Uses = {
	/** Values from the component, in the order first used. */
	captured: { name: string; type: string }[];
	/** Local names of imports it uses. */
	imports: Set<string>;
	/** The component's functions and classes it uses, copied into it. */
	local: TypeScript.Statement[];
	/** Why it cannot move, if it cannot. */
	problems: string[];
	/** The file's state it uses: moved to a module the file shares. */
	shared: TypeScript.Statement[];
	/** The file's declarations it uses, copied into the module. */
	topLevel: TypeScript.Statement[];
};

const SAFE_TYPE_WORDS = new Set([
	'Array',
	'Blob',
	'Date',
	'File',
	'FormData',
	'Map',
	'Promise',
	'ReadonlyArray',
	'Record',
	'Set',
	'URLSearchParams',
	'any',
	'bigint',
	'boolean',
	'false',
	'never',
	'null',
	'number',
	'object',
	'readonly',
	'string',
	'symbol',
	'true',
	'undefined',
	'unknown'
]);

/* A type as text that the generated module can write: only global names
 * and property keys. Anything else (a type from the component's file)
 * becomes `any`, which the finding names. */
const portableType = (text: string) => {
	const unquoted = text.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
	const words = [...unquoted.matchAll(/[A-Za-z_$][\w$]*(\??:)?/g)];
	const portable = words.every(
		([word, key]) =>
			key !== undefined || SAFE_TYPE_WORDS.has(word.replace(/\??:$/, ''))
	);

	return portable ? text : 'any';
};

const typeOf = (
	symbol: TypeScript.Symbol,
	node: TypeScript.Node,
	checker: TypeScript.TypeChecker
) =>
	portableType(
		checker.typeToString(
			checker.getBaseTypeOfLiteralType(
				checker.getTypeOfSymbolAtLocation(symbol, node)
			),
			undefined,
			ts.TypeFormatFlags.NoTruncation
		)
	);

/* The statement that declares `declaration`: a variable's statement, or
 * the function, class or type itself. */
const statementOf = (declaration: TypeScript.Node) => {
	let node: TypeScript.Node | undefined = declaration;
	while (node && !ts.isSourceFile(node.parent) && !ts.isBlock(node.parent))
		node = node.parent;

	return node && ts.isStatement(node) ? node : undefined;
};

const isFunctionValue = (expression: TypeScript.Expression | undefined) =>
	expression !== undefined &&
	(ts.isArrowFunction(expression) ||
		ts.isFunctionExpression(expression) ||
		ts.isClassExpression(expression));

const unwrapped = (expression: TypeScript.Expression): TypeScript.Expression =>
	ts.isParenthesizedExpression(expression) ||
	ts.isAsExpression(expression) ||
	ts.isSatisfiesExpression(expression)
		? unwrapped(expression.expression)
		: expression;

/* A value a copy cannot split: written out in full, holding nothing. */
const isPlainValue = (input: TypeScript.Expression): boolean => {
	const expression = unwrapped(input);
	if (
		ts.isStringLiteral(expression) ||
		ts.isNumericLiteral(expression) ||
		ts.isBigIntLiteral(expression) ||
		ts.isNoSubstitutionTemplateLiteral(expression) ||
		expression.kind === ts.SyntaxKind.TrueKeyword ||
		expression.kind === ts.SyntaxKind.FalseKeyword ||
		expression.kind === ts.SyntaxKind.NullKeyword
	)
		return true;
	if (ts.isPrefixUnaryExpression(expression))
		return isPlainValue(expression.operand);
	if (ts.isArrayLiteralExpression(expression))
		return expression.elements.every(isPlainValue);
	if (ts.isObjectLiteralExpression(expression))
		return expression.properties.every(
			(property) =>
				ts.isPropertyAssignment(property) &&
				!ts.isComputedPropertyName(property.name) &&
				isPlainValue(property.initializer)
		);

	return false;
};

/* A constant a copy cannot split: a primitive, or a literal frozen by
 * `as const`. A plain array or object can be changed, so it is state. */
const isFixedValue = (expression: TypeScript.Expression): boolean => {
	if (ts.isParenthesizedExpression(expression))
		return isFixedValue(expression.expression);
	if (
		ts.isAsExpression(expression) &&
		ts.isTypeReferenceNode(expression.type) &&
		expression.type.typeName.getText() === 'const'
	)
		return isPlainValue(expression.expression);
	const inner = unwrapped(expression);

	return (
		!ts.isArrayLiteralExpression(inner) &&
		!ts.isObjectLiteralExpression(inner) &&
		isPlainValue(inner)
	);
};

const isConst = (statement: TypeScript.VariableStatement) =>
	(statement.declarationList.flags & ts.NodeFlags.Const) !== 0;

const isTypeOrCode = (statement: TypeScript.Statement) =>
	ts.isFunctionDeclaration(statement) ||
	ts.isClassDeclaration(statement) ||
	ts.isInterfaceDeclaration(statement) ||
	ts.isTypeAliasDeclaration(statement) ||
	ts.isEnumDeclaration(statement);

/* A top-level declaration the module can hold a copy of: code and types,
 * or a constant written out in full. Shared state (a `let`, a `new Map()`,
 * a client) would split in two, so it cannot. */
const isCopyableTopLevel = (statement: TypeScript.Statement) =>
	isTypeOrCode(statement) ||
	(ts.isVariableStatement(statement) &&
		isConst(statement) &&
		statement.declarationList.declarations.every(
			(declaration) =>
				declaration.initializer !== undefined &&
				(isFixedValue(declaration.initializer) ||
					isFunctionValue(declaration.initializer))
		));

/* A component's function or class: copied into the action, its own
 * captures becoming the action's. */
const isLocalCode = (statement: TypeScript.Statement) =>
	isTypeOrCode(statement) ||
	(ts.isVariableStatement(statement) &&
		isConst(statement) &&
		statement.declarationList.declarations.every((declaration) =>
			isFunctionValue(declaration.initializer)
		));

/* The identifiers a variable statement declares, destructured ones too. */
const bindingIdentifiersOf = (statement: TypeScript.Statement) => {
	const names: TypeScript.Identifier[] = [];
	const bind = (name: TypeScript.BindingName) => {
		if (ts.isIdentifier(name)) {
			names.push(name);

			return;
		}
		name.elements
			.filter((element) => !ts.isOmittedExpression(element))
			.forEach((element) => {
				if (ts.isBindingElement(element)) bind(element.name);
			});
	};
	if (ts.isVariableStatement(statement))
		statement.declarationList.declarations.forEach((declaration) =>
			bind(declaration.name)
		);

	return names;
};

const declaredNames = (statement: TypeScript.Statement) =>
	bindingIdentifiersOf(statement).map((name) => name.text);

const isExported = (statement: TypeScript.Statement) =>
	(ts.canHaveModifiers(statement)
		? (ts.getModifiers(statement) ?? [])
		: []
	).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);

const ASSIGNMENTS = new Set<TypeScript.SyntaxKind>();
const isAssignment = (kind: TypeScript.SyntaxKind) => {
	if (ASSIGNMENTS.size === 0)
		for (
			let assignment: number = ts.SyntaxKind.FirstAssignment;
			assignment <= ts.SyntaxKind.LastAssignment;
			assignment += 1
		)
			ASSIGNMENTS.add(assignment);

	return ASSIGNMENTS.has(kind);
};

/* What the file assigns again after declaring it: state another module
 * could read but never write, so it cannot move. */
const reassignedIn = (
	source: TypeScript.SourceFile,
	checker: TypeScript.TypeChecker
) => {
	const reassigned = new Set<TypeScript.Symbol>();
	const target = (expression: TypeScript.Expression) => {
		const symbol = ts.isIdentifier(expression)
			? checker.getSymbolAtLocation(expression)
			: undefined;
		if (symbol) reassigned.add(symbol);
	};
	const visitNode = (node: TypeScript.Node) => {
		if (
			ts.isBinaryExpression(node) &&
			isAssignment(node.operatorToken.kind)
		)
			target(node.left);
		if (
			(ts.isPrefixUnaryExpression(node) ||
				ts.isPostfixUnaryExpression(node)) &&
			(node.operator === ts.SyntaxKind.PlusPlusToken ||
				node.operator === ts.SyntaxKind.MinusMinusToken)
		)
			target(node.operand);
		node.forEachChild(visitNode);
	};
	source.forEachChild(visitNode);

	return reassigned;
};

/* File state that can move to a shared module: variables nothing assigns
 * again. */
/* File state moves to a shared module; what the file assigns again
 * moves with a setter (setters below). */
const isShareable = (statement: TypeScript.Statement) =>
	ts.isVariableStatement(statement);

const usesOf = (
	roots: readonly TypeScript.Node[],
	checker: TypeScript.TypeChecker
) => {
	const uses: Uses = {
		captured: [],
		imports: new Set(),
		local: [],
		problems: [],
		shared: [],
		topLevel: []
	};
	const [first] = roots;
	if (!first) return uses;
	const seen = new Set<TypeScript.Symbol>();
	const kinds = declarationKinds();
	const inside: TypeScript.Node[] = [...roots];
	const pending: TypeScript.Node[] = [...roots];
	const outsideDeclaration = (node: TypeScript.Identifier) => {
		const symbol = ts.isShorthandPropertyAssignment(node.parent)
			? checker.getShorthandAssignmentValueSymbol(node.parent)
			: checker.getSymbolAtLocation(node);
		const declaration = symbol?.declarations?.find((candidate) =>
			kinds.has(candidate.kind)
		);
		if (
			!symbol ||
			!declaration ||
			declaration.getSourceFile() !== first.getSourceFile() ||
			inside.some((container) => isWithin(declaration, container)) ||
			seen.has(symbol)
		)
			return undefined;

		return { declaration, symbol };
	};
	const copy = (
		statement: TypeScript.Statement,
		into: TypeScript.Statement[]
	) => {
		into.push(statement);
		inside.push(statement);
		pending.push(statement);
	};
	const record = (
		node: TypeScript.Identifier,
		symbol: TypeScript.Symbol,
		declaration: TypeScript.Declaration
	) => {
		const statement = statementOf(declaration);
		if (isImportDeclarationNode(declaration)) uses.imports.add(node.text);
		else if (
			isModuleScoped(declaration) &&
			statement &&
			isCopyableTopLevel(statement)
		)
			copy(statement, uses.topLevel);
		else if (
			isModuleScoped(declaration) &&
			statement &&
			isShareable(statement)
		) {
			// Not read here: the shared module carries what it needs.
			uses.shared.push(statement);
			inside.push(statement);
		} else if (isModuleScoped(declaration))
			uses.problems.push(
				`\`${node.text}\`, declared at the top of the file`
			);
		else if (
			statement &&
			!ts.isParameter(declaration) &&
			isLocalCode(statement)
		)
			copy(statement, uses.local);
		else
			uses.captured.push({
				name: node.text,
				type: typeOf(symbol, node, checker)
			});
	};
	const read = (node: TypeScript.Node) => {
		const outside =
			ts.isIdentifier(node) && !isNamePosition(node)
				? outsideDeclaration(node)
				: undefined;
		if (outside && ts.isIdentifier(node)) {
			seen.add(outside.symbol);
			record(node, outside.symbol, outside.declaration);
		}
		node.forEachChild(read);
	};
	for (let next = pending.shift(); next; next = pending.shift())
		next.forEachChild(read);
	const byPosition = (one: TypeScript.Node, other: TypeScript.Node) =>
		one.getStart() - other.getStart();
	uses.local.sort(byPosition);
	uses.topLevel.sort(byPosition);

	return uses;
};

/* The shared state with everything it in turn needs, and how to build
 * its module. */
const sharedClosureOf = (
	statements: readonly TypeScript.Statement[],
	checker: TypeScript.TypeChecker
): Uses => {
	const shared = [...new Set(statements)];
	const uses = usesOf(shared, checker);
	const more = uses.shared.filter((statement) => !shared.includes(statement));
	if (more.length > 0) return sharedClosureOf([...shared, ...more], checker);

	return {
		...uses,
		shared: shared.sort((one, other) => one.getStart() - other.getStart())
	};
};

/* ---- Shared variables the file assigns again.
 *
 * Another module can read an imported binding but never assign it. The
 * module that declares it can, so the shared module exports a setter
 * beside it (`setHits`), every importer still reads the live value, and
 * each write outside the shared module becomes a call to the setter. */

type Setters = {
	checker: TypeScript.TypeChecker;
	/** The setter's name for each shared variable the file assigns again. */
	names: ReadonlyMap<TypeScript.Symbol, string>;
};

const setterOf = (expression: TypeScript.Expression, setters: Setters) => {
	const symbol = ts.isIdentifier(expression)
		? setters.checker.getSymbolAtLocation(expression)
		: undefined;

	return symbol ? setters.names.get(symbol) : undefined;
};

const isUpdate = (
	node: TypeScript.Node
): node is
	TypeScript.PostfixUnaryExpression | TypeScript.PrefixUnaryExpression =>
	(ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
	(node.operator === ts.SyntaxKind.PlusPlusToken ||
		node.operator === ts.SyntaxKind.MinusMinusToken);

/* `x++` whose value nothing reads: a statement, or a loop's step. */
const isValueUnused = (node: TypeScript.Node) =>
	ts.isExpressionStatement(node.parent) ||
	(ts.isForStatement(node.parent) && node.parent.incrementor === node);

const updateText = (
	node: TypeScript.PostfixUnaryExpression | TypeScript.PrefixUnaryExpression,
	setter: string
) => {
	const name = node.operand.getText();
	const step = node.operator === ts.SyntaxKind.PlusPlusToken ? '+' : '-';
	const back = step === '+' ? '-' : '+';
	const update = `${setter}(${name} ${step} 1)`;

	// The setter returns the new value: `x++` read as a value wants the old.
	return ts.isPostfixUnaryExpression(node) && !isValueUnused(node)
		? `(${update} ${back} 1)`
		: update;
};

/* An operand that needs no parentheses after an operator. */
const isSimple = (expression: TypeScript.Expression) =>
	ts.isIdentifier(expression) ||
	ts.isLiteralExpression(expression) ||
	ts.isPropertyAccessExpression(expression) ||
	ts.isCallExpression(expression) ||
	ts.isParenthesizedExpression(expression);

const writeEdit = (
	node: TypeScript.Node,
	source: TypeScript.SourceFile,
	setters: Setters
): TextEdit | undefined => {
	if (ts.isBinaryExpression(node) && isAssignment(node.operatorToken.kind)) {
		const setter = setterOf(node.left, setters);
		if (!setter) return undefined;
		const right = textWithSetters(node.right, source, setters);
		const operator = node.operatorToken.getText(source).slice(0, -1);

		return {
			end: node.getEnd(),
			start: node.getStart(source),
			text: operator
				? `${setter}(${node.left.getText(source)} ${operator} ${isSimple(node.right) ? right : `(${right})`})`
				: `${setter}(${right})`
		};
	}
	const setter = isUpdate(node) ? setterOf(node.operand, setters) : undefined;
	if (!setter || !isUpdate(node)) return undefined;

	return {
		end: node.getEnd(),
		start: node.getStart(source),
		text: updateText(node, setter)
	};
};

/* The writes within `node` (outside `skip`), each a call to its setter. */
const writeEditsIn = (
	node: TypeScript.Node,
	source: TypeScript.SourceFile,
	setters: Setters,
	skip: ReadonlySet<TypeScript.Node> = new Set()
) => {
	const edits: TextEdit[] = [];
	if (setters.names.size === 0) return edits;
	const visitNode = (current: TypeScript.Node) => {
		if (skip.has(current)) return;
		const edit = writeEdit(current, source, setters);
		if (edit) edits.push(edit);
		else current.forEachChild(visitNode);
	};
	visitNode(node);

	return edits;
};

/* A node's text from `start`, its writes through the setters. */
const textWithSetters = (
	node: TypeScript.Node,
	source: TypeScript.SourceFile,
	setters: Setters,
	start = node.getStart(source)
) => {
	const edits = writeEditsIn(node, source, setters).map((edit) => ({
		...edit,
		end: edit.end - start,
		start: edit.start - start
	}));

	return applyEdits(source.text.slice(start, node.getEnd()), edits);
};

/* A copied top-level declaration, no longer exported: a 'use server'
 * module exports its actions alone. */
const topLevelText = (
	statement: TypeScript.Statement,
	source: TypeScript.SourceFile,
	setters?: Setters
) =>
	(setters
		? textWithSetters(statement, source, setters)
		: statement.getText(source)
	).replace(/^export\s+(?:default\s+)?/, '');

/* ---- One file's actions. */

type Extracted = {
	action: FunctionLike;
	captured: Uses['captured'];
	imports: Set<string>;
	importName: string;
	name: string;
	/** The generated module's function. */
	text: string;
	topLevel: TypeScript.Statement[];
};

const nameOf = (action: FunctionLike, index: number) => {
	if (ts.isFunctionDeclaration(action) && action.name)
		return action.name.text;
	const { parent } = action;
	if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name))
		return parent.name.text;

	return `inlineAction${index + 1}`;
};

const paramText = (
	param: TypeScript.ParameterDeclaration,
	source: TypeScript.SourceFile,
	checker: TypeScript.TypeChecker
) =>
	param.type
		? param.getText(source)
		: `${param.getText(source)}: ${portableType(
				checker.typeToString(
					checker.getTypeAtLocation(param),
					undefined,
					ts.TypeFormatFlags.NoTruncation
				)
			)}`;

const functionText = (
	action: FunctionLike,
	name: string,
	{ captured, local }: Pick<Uses, 'captured' | 'local'>,
	source: TypeScript.SourceFile,
	setters: Setters,
	typed: boolean
) => {
	const { checker } = setters;
	const params = [
		...captured.map((value) =>
			typed ? `${value.name}: ${value.type}` : value.name
		),
		...action.parameters.map((param) =>
			typed ? paramText(param, source, checker) : param.getText(source)
		)
	];
	const body =
		action.body && ts.isBlock(action.body) ? action.body : undefined;
	const statements = [...local, ...(body?.statements ?? []).slice(1)].flatMap(
		(statement) => {
			const lines = textWithSetters(
				statement,
				source,
				setters,
				statement.getFullStart()
			)
				.replace(/^\n+/, '')
				.split('\n');
			const cut = Math.min(
				...lines
					.filter((line) => line.trim() !== '')
					.map((line) => /^[\t ]*/.exec(line)?.[0].length ?? 0)
			);

			return lines.map((line) =>
				line.trim() === ''
					? ''
					: `\t${line.slice(Number.isFinite(cut) ? cut : 0)}`
			);
		}
	);

	return [
		`export async function ${name}(${params.join(', ')}) {`,
		...statements,
		'}'
	].join('\n');
};

const importText = (
	statement: TypeScript.ImportDeclaration,
	source: TypeScript.SourceFile,
	used: ReadonlySet<string>
) => {
	const clause = statement.importClause;
	if (!clause) return undefined;
	const parts: string[] = [];
	if (clause.name && used.has(clause.name.text)) parts.push(clause.name.text);
	const bindings = clause.namedBindings;
	if (
		bindings &&
		ts.isNamespaceImport(bindings) &&
		used.has(bindings.name.text)
	)
		parts.push(`* as ${bindings.name.text}`);
	if (bindings && ts.isNamedImports(bindings)) {
		const named = bindings.elements
			.filter((element) => used.has(element.name.text))
			.map((element) => element.getText(source));
		if (named.length > 0) parts.push(`{ ${named.join(', ')} }`);
	}
	if (parts.length === 0) return undefined;

	return `import ${clause.isTypeOnly ? 'type ' : ''}${parts.join(', ')} from ${statement.moduleSpecifier.getText(source)};`;
};

const importedNamesOf = (statement: TypeScript.ImportDeclaration) => {
	const clause = statement.importClause;
	const bindings = clause?.namedBindings;
	const named =
		bindings && ts.isNamedImports(bindings)
			? bindings.elements.map((element) => element.name.text)
			: [];
	const namespace =
		bindings && ts.isNamespaceImport(bindings) ? [bindings.name.text] : [];

	return [
		...(clause?.name ? [clause.name.text] : []),
		...namespace,
		...named
	];
};

/* The file without the imports only its moved actions used. */
const withoutUnusedImports = (
	path: string,
	text: string,
	moved: ReadonlySet<string>
) => {
	const source = ts.createSourceFile(
		path,
		text,
		ts.ScriptTarget.ESNext,
		true
	);
	const imports = source.statements.filter(ts.isImportDeclaration);
	const rest = text.slice(imports.at(-1)?.getEnd() ?? 0);
	const stillUsed = (name: string) =>
		!moved.has(name) || new RegExp(`\\b${name}\\b`).test(rest);
	const edits: TextEdit[] = imports.flatMap((statement) => {
		const names = importedNamesOf(statement);
		if (names.every(stillUsed)) return [];
		const kept = importText(
			statement,
			source,
			new Set(names.filter(stillUsed))
		);
		// A whole import gone takes its line with it.
		const lineEnd =
			kept === undefined && text[statement.getEnd()] === '\n' ? 1 : 0;

		return [
			{
				end: statement.getEnd() + lineEnd,
				start: statement.getStart(source),
				text: kept ?? ''
			}
		];
	});

	return applyEdits(text, edits);
};

const uniqueName = (wanted: string, text: string) => {
	let name = wanted;
	for (let suffix = 2; new RegExp(`\\b${name}\\b`).test(text); suffix += 1)
		name = `${wanted}${suffix}`;

	return name;
};

const actionsPathOf = (path: string, files: ReadonlyMap<string, string>) => {
	const stem = path.replace(/\.[cm]?[jt]sx?$/, '');
	const extension = /\.[cm]?tsx?$/.test(path) ? '.ts' : '.js';
	let candidate = `${stem}.actions${extension}`;
	for (let suffix = 2; files.has(candidate); suffix += 1)
		candidate = `${stem}.actions${suffix}${extension}`;

	return candidate;
};

const replacementOf = (action: FunctionLike, extracted: Extracted) => {
	const value =
		extracted.captured.length > 0
			? `nextCapture(${extracted.importName}, ${extracted.captured.map((entry) => entry.name).join(', ')})`
			: extracted.importName;

	return ts.isFunctionDeclaration(action)
		? `const ${extracted.name} = ${value};`
		: value;
};

const siblingPathOf = (
	path: string,
	suffix: string,
	files: ReadonlyMap<string, string>
) => {
	const stem = path.replace(/\.[cm]?[jt]sx?$/, '');
	const extension = /\.[cm]?tsx?$/.test(path) ? '.ts' : '.js';
	let candidate = `${stem}.${suffix}${extension}`;
	for (let count = 2; files.has(candidate); count += 1)
		candidate = `${stem}.${suffix}${count}${extension}`;

	return candidate;
};

const specifierOf = (path: string) =>
	`./${path.slice(path.lastIndexOf('/') + 1).replace(/\.[cm]?[jt]s$/, '')}`;

/* The file's state its actions use, moved to one module the file and the
 * actions both import: one instance still, as before. */
/* A setter for each shared variable the file assigns again. */
const settersFor = (
	shared: readonly TypeScript.Statement[],
	source: TypeScript.SourceFile,
	checker: TypeScript.TypeChecker,
	text: string
): Setters => {
	const reassigned = reassignedIn(source, checker);
	const names = new Map<TypeScript.Symbol, string>();
	let taken = text;
	for (const name of shared.flatMap(bindingIdentifiersOf)) {
		const symbol = checker.getSymbolAtLocation(name);
		if (!symbol || !reassigned.has(symbol)) continue;
		const setter = uniqueName(
			`set${name.text.charAt(0).toUpperCase()}${name.text.slice(1)}`,
			taken
		);
		names.set(symbol, setter);
		taken = `${taken}\n${setter}`;
	}

	return { checker, names };
};

const setterLines = (
	statement: TypeScript.Statement,
	setters: Setters,
	typed: boolean
) =>
	bindingIdentifiersOf(statement).flatMap((name) => {
		const symbol = setters.checker.getSymbolAtLocation(name);
		const setter = symbol ? setters.names.get(symbol) : undefined;

		return setter
			? [
					`export const ${setter} = (value${typed ? `: typeof ${name.text}` : ''}) => (${name.text} = value);\n`
				]
			: [];
	});

const sharedModuleOf = (
	path: string,
	source: TypeScript.SourceFile,
	closure: Uses,
	files: ReadonlyMap<string, string>,
	setters: Setters
) => {
	if (closure.shared.length === 0) return undefined;
	const modulePath = siblingPathOf(path, 'shared', files);
	const typed = /\.[cm]?tsx?$/.test(path);
	const names = [
		...closure.shared.flatMap(declaredNames),
		...setters.names.values()
	];
	const exported = closure.shared.filter(isExported).flatMap(declaredNames);
	const imports = source.statements
		.filter(ts.isImportDeclaration)
		.flatMap(
			(statement) => importText(statement, source, closure.imports) ?? []
		);
	const text = [
		`// Moved by the Next.js conversion from ${path.slice(path.lastIndexOf('/') + 1)}: its state, which it shares with its inline server actions.`,
		...imports,
		'',
		...closure.topLevel.map(
			(statement) => `${topLevelText(statement, source)}\n`
		),
		...closure.shared.flatMap((statement) => [
			`export ${topLevelText(statement, source)}\n`,
			...setterLines(statement, setters, typed)
		])
	].join('\n');
	// What a file importing it uses of it.
	const importLine = (body: string) => {
		const used = names.filter((name) =>
			new RegExp(`\\b${name}\\b`).test(body)
		);

		return used.length > 0
			? [
					`import { ${used.join(', ')} } from '${specifierOf(modulePath)}';`
				]
			: [];
	};

	return {
		edits: closure.shared.map((statement) => ({
			end:
				statement.getEnd() +
				(source.text[statement.getEnd()] === '\n' ? 1 : 0),
			start: statement.getStart(source),
			text: ''
		})),
		importLine,
		pageExports:
			exported.length > 0 ? [`export { ${exported.join(', ')} };`] : [],

		path: modulePath,
		text
	};
};

const SECRET_EXAMPLE = [
	'# Signs the values inline server actions capture (nextCapture), so the browser',
	'# cannot alter them. Required in production: a long random string, the same on',
	'# every instance (openssl rand -hex 32).',
	'ABSOLUTE_SECRET=',
	''
].join('\n');

const SECRET_README = [
	'## ABSOLUTE_SECRET',
	'',
	"The Next.js conversion moved this app's inline server actions to modules. What each one captured from its component travels to the browser with it, encrypted with a key from `ABSOLUTE_SECRET`, so it can be neither read nor altered. Set it in production to a long random string, the same on every instance (`openssl rand -hex 32`); without it, the pages that bind those actions fail to render. See `.env.example`.",
	''
].join('\n');

const appended = (text: string | undefined, block: string) =>
	text === undefined || text === ''
		? block
		: `${text.replace(/\n*$/, '')}\n\n${block}`;

/** `.env.example` and the README, naming `ABSOLUTE_SECRET`, which the
 *  signed captures need in production. Left as they are when they already
 *  name it. */
export const secretSetupWrites = (files: ReadonlyMap<string, string>) => {
	const writes: Record<string, string> = {};
	const example = files.get('.env.example');
	if (!example?.includes('ABSOLUTE_SECRET'))
		writes['.env.example'] = appended(example, SECRET_EXAMPLE);
	const readmePath =
		[...files.keys()].find((path) => /^readme\.md$/i.test(path)) ??
		'README.md';
	const readme = files.get(readmePath);
	if (!readme?.includes('ABSOLUTE_SECRET'))
		writes[readmePath] = appended(
			readme ?? '# Converted from Next.js\n',
			SECRET_README
		);

	return writes;
};

export type InlineActionResult = {
	files: Map<string, string>;
	findings: NextFinding[];
	/** The files that had an action moved out. */
	modules: Set<string>;
	/** The generated modules, which Next's project never had. */
	generated: Set<string>;
};

/** The project with every inline server action that can move moved to a
 *  generated `'use server'` module, and its file rewritten to bind it. */
export const extractInlineActions = (
	input: ReadonlyMap<string, string>,
	aliases: readonly PathAlias[]
) => {
	const result: InlineActionResult = {
		files: new Map(input),
		findings: [],
		generated: new Set(),
		modules: new Set()
	};
	const candidates = [...input].filter(
		([path, text]) =>
			SCRIPT_RE.test(path) &&
			!path.startsWith('node_modules/') &&
			/(['"])use server\1/.test(text) &&
			!isServerActionModule(text) &&
			!isClientModule(text)
	);
	if (candidates.length === 0) return result;
	const program = programOver(
		input,
		candidates.map(([path]) => path),
		aliases
	);
	const checker = program.getTypeChecker();
	for (const [path, text] of candidates) {
		const source = program.getSourceFile(`${ROOT}${path}`);
		if (!source) continue;
		const actions: FunctionLike[] = [];
		const collect = (node: TypeScript.Node) => {
			if (isInlineAction(node)) {
				actions.push(node);

				return;
			}
			node.forEachChild(collect);
		};
		source.forEachChild(collect);
		const typed = /\.[cm]?tsx?$/.test(path);
		/* First what moves, and the state it shares; then the text, once
		 * the setters for that state are known. */
		const moving = actions.flatMap((action, index) => {
			const name = nameOf(action, index);
			const uses = usesOf([action], checker);
			const sharing = sharedClosureOf(uses.shared, checker);
			const problems = [...uses.problems, ...sharing.problems];
			if (problems.length === 0) return [{ action, name, sharing, uses }];
			result.findings.push({
				file: path,
				message: `The inline server action \`${name}\` uses ${problems.join(', ')}: it cannot move to a module as it is. Move it to a \`'use server'\` module yourself.`,
				severity: 'manual'
			});

			return [];
		});
		if (moving.length === 0) continue;
		const closure = sharedClosureOf(
			moving.flatMap((entry) => entry.sharing.shared),
			checker
		);
		const setters = settersFor(closure.shared, source, checker, text);
		const extracted: Extracted[] = moving.map(({ action, name, uses }) => ({
			action,
			captured: uses.captured,
			importName: uniqueName(`${name}Action`, text),
			imports: uses.imports,
			name,
			text: functionText(action, name, uses, source, setters, typed),
			topLevel: uses.topLevel
		}));
		const modulePath = actionsPathOf(path, result.files);
		const sharedModule = sharedModuleOf(
			path,
			source,
			closure,
			result.files,
			setters
		);
		if (sharedModule)
			result.files.set(sharedModule.path, sharedModule.text);
		if (sharedModule) result.generated.add(sharedModule.path);
		const edits: TextEdit[] = [
			...extracted.map((entry) => ({
				end: entry.action.getEnd(),
				start: entry.action.getStart(source),
				text: replacementOf(entry.action, entry)
			})),
			...(sharedModule?.edits ?? []),
			// The page's own writes to what moved, through the setters.
			...writeEditsIn(
				source,
				source,
				setters,
				new Set<TypeScript.Node>([
					...extracted.map((entry) => entry.action),
					...closure.shared
				])
			)
		];
		const used = new Set(extracted.flatMap((entry) => [...entry.imports]));
		const imports = source.statements
			.filter(ts.isImportDeclaration)
			.flatMap((statement) => importText(statement, source, used) ?? []);
		const moduleBody = [
			...[...new Set(extracted.flatMap((entry) => entry.topLevel))]
				.sort((one, other) => one.getStart() - other.getStart())
				.map(
					(statement) =>
						`${topLevelText(statement, source, setters)}\n`
				),
			extracted.map((entry) => entry.text).join('\n\n'),
			''
		].join('\n');
		result.files.set(
			modulePath,
			[
				"'use server';",
				'',
				`// Moved by the Next.js conversion from ${path.slice(path.lastIndexOf('/') + 1)}: its inline server actions, with what they captured first.`,
				...imports,
				...(sharedModule ? sharedModule.importLine(moduleBody) : []),
				'',
				moduleBody
			].join('\n')
		);
		const specifier = `./${modulePath.slice(modulePath.lastIndexOf('/') + 1).replace(/\.[cm]?[jt]s$/, '')}`;
		const page = withoutUnusedImports(
			path,
			applyEdits(text, edits),
			new Set(extracted.flatMap((entry) => [...entry.imports]))
		);
		const bindings = [
			...(sharedModule
				? sharedModule.importLine(
						`${page}\n${sharedModule.pageExports.join('\n')}`
					)
				: []),
			`import { ${extracted.map((entry) => `${entry.name} as ${entry.importName}`).join(', ')} } from '${specifier}';`,
			...(extracted.some((entry) => entry.captured.length > 0)
				? [`import { nextCapture } from '${NEXT}';`]
				: []),
			...(sharedModule ? sharedModule.pageExports : [])
		];
		result.files.set(
			path,
			insertAfterImports(path, page, bindings.join('\n'))
		);
		result.generated.add(modulePath);
		result.modules.add(path);
		const anyTyped = extracted.flatMap((entry) =>
			entry.captured.filter((value) => value.type === 'any')
		);
		result.findings.push({
			file: path,
			message: `Inline server actions ${extracted.map((entry) => `\`${entry.name}\``).join(', ')} moved to ${modulePath}; what they capture is bound with \`nextCapture\`, encrypted with a key from ABSOLUTE_SECRET (set it in production).${anyTyped.length > 0 ? ` Typed \`any\` there, as the type is the component's: ${anyTyped.map((value) => `\`${value.name}\``).join(', ')}.` : ''}`,
			severity: 'converted'
		});
	}

	return result;
};
