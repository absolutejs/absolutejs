import type TS from 'typescript';
import { resolve } from 'node:path';
import { ts } from '../utils/lazyTypescript';

const shadowsGlobal = (name: TS.BindingName): boolean => {
	if (ts.isIdentifier(name))
		return name.text === 'Symbol' || name.text === 'globalThis';

	return name.elements.some(
		(element) => ts.isBindingElement(element) && shadowsGlobal(element.name)
	);
};

const shadowed = (statement: TS.Statement) => {
	if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement))
		return statement.name !== undefined && shadowsGlobal(statement.name);
	if (ts.isVariableStatement(statement))
		return statement.declarationList.declarations.some((binding) =>
			shadowsGlobal(binding.name)
		);
	if (!ts.isImportDeclaration(statement)) return false;
	const clause = statement.importClause;
	if (clause?.name && shadowsGlobal(clause.name)) return true;
	const named = clause?.namedBindings;
	if (!named) return false;

	return ts.isNamespaceImport(named)
		? shadowsGlobal(named.name)
		: named.elements.some((item) => shadowsGlobal(item.name));
};

const constants = (statement: TS.Statement) =>
	ts.isVariableStatement(statement) &&
	statement.declarationList.flags & ts.NodeFlags.Const
		? Array.from(statement.declarationList.declarations)
		: [];

const symbolCall = (call: TS.Expression | undefined) => {
	if (
		!call ||
		!ts.isCallExpression(call) ||
		!ts.isIdentifier(call.expression) ||
		call.expression.text !== 'Symbol' ||
		call.arguments.length > 1
	)
		return undefined;
	const [description] = call.arguments;
	if (description && !ts.isStringLiteral(description)) return undefined;

	return { call, description: description?.text };
};

/** A dev page starts bundled. A hot child imports its helpers again through
 * /@src/, while its parent still provides the bundled key. Reuse only
 * module constants, keyed by declaration, never by description alone.
 * Keep Symbol() semantics for factories and per-instance setup code. */
export const preserveVueSymbols = (code: string, path: string) => {
	if (!/\bSymbol\s*\(/u.test(code)) return code;
	const source = ts.createSourceFile(
		path,
		code,
		ts.ScriptTarget.Latest,
		false,
		ts.ScriptKind.JS
	);
	if (source.statements.some(shadowed)) return code;

	return source.statements
		.flatMap(constants)
		.reduceRight((output, binding) => {
			if (!ts.isIdentifier(binding.name)) return output;
			const symbol = symbolCall(binding.initializer);
			if (!symbol) return output;
			const { call, description } = symbol;
			const key = JSON.stringify([
				'absolute.vue.symbol',
				resolve(path),
				binding.name.text,
				description
			]);
			const text = `(globalThis[Symbol.for(${JSON.stringify(key)})] ??= ${call.getText(source)})`;

			return (
				output.slice(0, call.getStart(source)) +
				text +
				output.slice(call.end)
			);
		}, code);
};
