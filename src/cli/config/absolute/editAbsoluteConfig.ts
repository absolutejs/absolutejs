import type TS from 'typescript';
import { ts } from '../../../utils/lazyTypescript';
import { readFileSync, writeFileSync } from 'node:fs';
import { findConfigObject } from './resolveAbsoluteConfig';
import { serializeValue } from '../schema/serialize';
import type { AbsoluteConfigEditRequest } from '../../../../types/absoluteConfig';

const lineStartOffset = (text: string, position: number) => {
	let index = position;
	while (index > 0 && text[index - 1] !== '\n') index -= 1;

	return index;
};

const indentBefore = (text: string, position: number) =>
	text.slice(lineStartOffset(text, position), position);

const findProperty = (object: TS.ObjectLiteralExpression, name: string) =>
	object.properties.find(
		(property): property is TS.PropertyAssignment =>
			ts.isPropertyAssignment(property) &&
			(ts.isIdentifier(property.name) ||
				ts.isStringLiteral(property.name)) &&
			property.name.text === name
	);

/* Returns the text with `name: valueText` set in `object`: the value
 * replaced when the key exists, otherwise a new entry after the last one. */
const setProperty = (
	text: string,
	sourceFile: TS.SourceFile,
	object: TS.ObjectLiteralExpression,
	name: string,
	valueText: string
) => {
	const existing = findProperty(object, name);
	if (existing) {
		const start = existing.initializer.getStart(sourceFile);
		const end = existing.initializer.getEnd();

		return text.slice(0, start) + valueText + text.slice(end);
	}
	const entry = `${name}: ${valueText}`;
	const last = object.properties[object.properties.length - 1];
	if (last) {
		const indent = indentBefore(text, last.getStart(sourceFile));
		let insertionIndex = last.getEnd();
		const hasComma = text[insertionIndex] === ',';
		if (hasComma) insertionIndex += 1;
		const insertion = `${hasComma ? '' : ','}\n${indent}${entry}`;

		return (
			text.slice(0, insertionIndex) +
			insertion +
			text.slice(insertionIndex)
		);
	}
	const objectIndent = indentBefore(text, object.getStart(sourceFile));
	const insertionIndex = object.getStart(sourceFile) + 1;
	const insertion = `\n${objectIndent}\t${entry}\n${objectIndent}`;

	return (
		text.slice(0, insertionIndex) + insertion + text.slice(insertionIndex)
	);
};

// Edits the `defineConfig({...})` object literal by splicing the source text
// around TypeScript AST node positions — so imports, comments, and the rest of
// the file are untouched. With `parent`, the key is set inside that
// top-level object, which keeps the object's other entries.
export const applyAbsoluteConfigEdit = (
	configPath: string,
	request: AbsoluteConfigEditRequest
) => {
	try {
		const text = readFileSync(configPath, 'utf-8');
		const sourceFile = ts.createSourceFile(
			configPath,
			text,
			ts.ScriptTarget.Latest,
			true
		);
		const object = findConfigObject(sourceFile);
		if (!object) {
			return {
				message:
					'Could not find defineConfig({ ... }) in the config file.',
				ok: false
			};
		}

		const existing = findProperty(object, request.name);

		if (request.remove) {
			if (!existing)
				return { message: `${request.name} is not set`, ok: true };
			const start = lineStartOffset(text, existing.getStart(sourceFile));
			let end = existing.getEnd();
			if (text[end] === ',') end += 1;
			if (text[end] === '\n') end += 1;
			writeFileSync(
				configPath,
				text.slice(0, start) + text.slice(end),
				'utf-8'
			);

			return { message: `Removed ${request.name}`, ok: true };
		}

		const parent = request.parent
			? findProperty(object, request.parent)
			: undefined;
		if (request.parent && parent === undefined) {
			const created = setProperty(
				text,
				sourceFile,
				object,
				request.parent,
				serializeValue({ [request.name]: request.value })
			);
			writeFileSync(configPath, created, 'utf-8');

			return { message: `Updated ${request.parent}`, ok: true };
		}
		const target = parent?.initializer ?? object;
		if (!ts.isObjectLiteralExpression(target)) {
			return {
				message: `${request.parent} is not an object literal; set ${request.name} in it by hand.`,
				ok: false
			};
		}
		const level = request.parent ? 2 : 1;
		writeFileSync(
			configPath,
			setProperty(
				text,
				sourceFile,
				target,
				request.name,
				serializeValue(request.value, level)
			),
			'utf-8'
		);

		return { message: `Updated ${request.name}`, ok: true };
	} catch (error) {
		return { message: String(error), ok: false };
	}
};
