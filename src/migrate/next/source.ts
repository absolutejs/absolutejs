/* Parsing and text edits shared by the Next.js conversion. Edits are
 * ranges over the original text, applied back to front, so each pass reads
 * one parse and writes one result. */

import type TypeScript from 'typescript';
import { ts } from '../../utils/lazyTypescript';

export type TextEdit = { end: number; start: number; text: string };

/** Something the conversion could not do itself, for the report. */
export type NextFinding = {
	file: string;
	/** What needs a person, in one line. */
	message: string;
	/** `converted` notes what was done that changes behaviour; `manual` needs work. */
	severity: 'converted' | 'manual';
};

export const scriptKindOf = (path: string) => {
	if (path.endsWith('.tsx')) return ts.ScriptKind.TSX;
	if (path.endsWith('.ts') || path.endsWith('.mts') || path.endsWith('.cts')) return ts.ScriptKind.TS;

	// Next lets `.js` files hold JSX.
	return ts.ScriptKind.JSX;
};

export const parseSource = (path: string, text: string) =>
	ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKindOf(path));

export const applyEdits = (text: string, edits: readonly TextEdit[]) => {
	const sorted = [...edits].sort((left, right) => right.start - left.start || right.end - left.end);
	let result = text;
	let floor = Number.POSITIVE_INFINITY;
	for (const edit of sorted) {
		// Overlapping edits: the later-starting one won; skip the rest.
		if (edit.end > floor) continue;
		result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
		floor = edit.start;
	}

	return result;
};

export const visit = (node: TypeScript.Node, callback: (node: TypeScript.Node) => void) => {
	callback(node);
	node.forEachChild((child) => visit(child, callback));
};

/** Every identifier name a node mentions (an over-approximation of what it uses). */
export const identifiersIn = (node: TypeScript.Node) => {
	const names = new Set<string>();
	visit(node, (child) => {
		if (ts.isIdentifier(child)) names.add(child.text);
	});

	return names;
};

/** The names a top-level statement declares. */
export const declaredNames = (statement: TypeScript.Statement) => {
	const names: string[] = [];
	if (
		(ts.isFunctionDeclaration(statement) ||
			ts.isClassDeclaration(statement) ||
			ts.isInterfaceDeclaration(statement) ||
			ts.isTypeAliasDeclaration(statement) ||
			ts.isEnumDeclaration(statement)) &&
		statement.name
	) {
		names.push(statement.name.text);
	}
	if (ts.isVariableStatement(statement)) {
		for (const declaration of statement.declarationList.declarations) {
			visit(declaration.name, (child) => {
				if (ts.isIdentifier(child)) names.push(child.text);
			});
		}
	}

	return names;
};

export const hasExportModifier = (statement: TypeScript.Statement) =>
	ts.canHaveModifiers(statement) &&
	(ts.getModifiers(statement) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);

export const hasDefaultModifier = (statement: TypeScript.Statement) =>
	ts.canHaveModifiers(statement) &&
	(ts.getModifiers(statement) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword);

/** A statement's range with its leading trivia (the line break before it
 *  and its comments), so removing it leaves the next line intact and two
 *  removed neighbours never overlap. */
export const fullRange = (statement: TypeScript.Node) => ({ end: statement.getEnd(), start: statement.getFullStart() });
