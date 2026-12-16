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
 *   captured values bound, signed with `ABSOLUTE_SECRET` so the browser can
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
	/** Why it cannot move, if it cannot. */
	problems: string[];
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

/* One thing the action reads from outside itself, sorted into where it
 * comes from. */
const recordUse = (
	uses: Uses,
	node: TypeScript.Identifier,
	symbol: TypeScript.Symbol,
	declaration: TypeScript.Declaration,
	checker: TypeScript.TypeChecker
) => {
	if (isImportDeclarationNode(declaration)) uses.imports.add(node.text);
	else if (isModuleScoped(declaration))
		uses.problems.push(`\`${node.text}\`, declared at the top of the file`);
	else if (
		ts.isFunctionDeclaration(declaration) ||
		ts.isClassDeclaration(declaration)
	)
		uses.problems.push(
			`\`${node.text}\`, a function or class of the component`
		);
	else
		uses.captured.push({
			name: node.text,
			type: typeOf(symbol, node, checker)
		});
};

const usesOf = (action: FunctionLike, checker: TypeScript.TypeChecker) => {
	const uses: Uses = { captured: [], imports: new Set(), problems: [] };
	const seen = new Set<string>();
	const kinds = declarationKinds();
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
			declaration.getSourceFile() !== action.getSourceFile() ||
			isWithin(declaration, action) ||
			seen.has(symbol.name)
		)
			return undefined;

		return { declaration, symbol };
	};
	const read = (node: TypeScript.Node) => {
		const outside =
			ts.isIdentifier(node) && !isNamePosition(node)
				? outsideDeclaration(node)
				: undefined;
		if (outside && ts.isIdentifier(node)) {
			seen.add(outside.symbol.name);
			recordUse(uses, node, outside.symbol, outside.declaration, checker);
		}
		node.forEachChild(read);
	};
	action.forEachChild(read);

	return uses;
};

/* ---- One file's actions. */

type Extracted = {
	captured: Uses['captured'];
	imports: Set<string>;
	importName: string;
	name: string;
	/** The generated module's function. */
	text: string;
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
	captured: Uses['captured'],
	source: TypeScript.SourceFile,
	checker: TypeScript.TypeChecker,
	typed: boolean
) => {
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
	const lines = (body?.statements ?? [])
		.slice(1)
		.map((statement) => statement.getFullText(source).replace(/^\n+/, ''))
		.join('\n')
		.split('\n');
	const indents = lines
		.filter((line) => line.trim() !== '')
		.map((line) => /^[\t ]*/.exec(line)?.[0].length ?? 0);
	const cut = Math.min(...indents);
	const statements = lines.map((line) =>
		line.trim() === ''
			? ''
			: `\t${line.slice(Number.isFinite(cut) ? cut : 0)}`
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
		const edits: TextEdit[] = [];
		const extracted: Extracted[] = [];
		actions.forEach((action, index) => {
			const name = nameOf(action, index);
			const uses = usesOf(action, checker);
			if (uses.problems.length > 0) {
				result.findings.push({
					file: path,
					message: `The inline server action \`${name}\` uses ${uses.problems.join(', ')}: it cannot move to a module as it is. Move it to a \`'use server'\` module yourself.`,
					severity: 'manual'
				});

				return;
			}
			const entry: Extracted = {
				captured: uses.captured,
				importName: uniqueName(`${name}Action`, text),
				imports: uses.imports,
				name,
				text: functionText(
					action,
					name,
					uses.captured,
					source,
					checker,
					typed
				)
			};
			extracted.push(entry);
			edits.push({
				end: action.getEnd(),
				start: action.getStart(source),
				text: replacementOf(action, entry)
			});
		});
		if (extracted.length === 0) continue;
		const modulePath = actionsPathOf(path, result.files);
		const used = new Set(extracted.flatMap((entry) => [...entry.imports]));
		const imports = source.statements
			.filter(ts.isImportDeclaration)
			.flatMap((statement) => importText(statement, source, used) ?? []);
		result.files.set(
			modulePath,
			[
				"'use server';",
				'',
				`// Moved by the Next.js conversion from ${path.slice(path.lastIndexOf('/') + 1)}: its inline server actions, with what they captured first.`,
				...imports,
				'',
				extracted.map((entry) => entry.text).join('\n\n'),
				''
			].join('\n')
		);
		const specifier = `./${modulePath.slice(modulePath.lastIndexOf('/') + 1).replace(/\.[cm]?[jt]s$/, '')}`;
		const bindings = [
			`import { ${extracted.map((entry) => `${entry.name} as ${entry.importName}`).join(', ')} } from '${specifier}';`,
			...(extracted.some((entry) => entry.captured.length > 0)
				? [`import { nextCapture } from '${NEXT}';`]
				: [])
		];
		result.files.set(
			path,
			insertAfterImports(
				path,
				withoutUnusedImports(
					path,
					applyEdits(text, edits),
					new Set(extracted.flatMap((entry) => [...entry.imports]))
				),
				bindings.join('\n')
			)
		);
		result.generated.add(modulePath);
		result.modules.add(path);
		const anyTyped = extracted.flatMap((entry) =>
			entry.captured.filter((value) => value.type === 'any')
		);
		result.findings.push({
			file: path,
			message: `Inline server actions ${extracted.map((entry) => `\`${entry.name}\``).join(', ')} moved to ${modulePath}; what they capture is bound with \`nextCapture\`, signed with ABSOLUTE_SECRET (set it in production).${anyTyped.length > 0 ? ` Typed \`any\` there, as the type is the component's: ${anyTyped.map((value) => `\`${value.name}\``).join(', ')}.` : ''}`,
			severity: 'converted'
		});
	}

	return result;
};
