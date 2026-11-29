import type TypeScript from 'typescript';
import { ts } from '../utils/lazyTypescript';
import { isProductionRuntime } from '../utils/runtimeMode';

/*
 * Where each JSX element was written, for a visual editor (Absolute Studio)
 * to find the code behind what someone clicked.
 *
 * React 19 dropped `_debugSource`, and Bun's JSX transform never passes
 * jsxDEV its `source` argument, so the browser has no way to know which line
 * made an element. When ABSOLUTE_SOURCE_LOCATIONS is on in dev, each JSX
 * element in the app's own files gets one more prop,
 * `__absoluteSource="src/pages/Home.tsx:42:7"`, before Bun compiles it. The
 * framework's jsxDEV (react/jsxDevRuntimeCompat.ts) takes it off before
 * React sees it and records it against the element's props, so nothing is
 * rendered, nothing reaches a component, and hydration is unchanged. Only
 * browser builds are annotated; the server renders the code as written.
 *
 * Positions are of the original file: annotate before any other rewrite
 * (route page splitting moves imports, not JSX).
 */

export const SOURCE_LOCATION_PROP = '__absoluteSource';

/** Whether this dev server annotates JSX: Studio turns it on per project. */
export const sourceLocationsEnabled = () =>
	process.env.ABSOLUTE_SOURCE_LOCATIONS === '1' && !isProductionRuntime();

type Insertion = { offset: number; text: string };

/** `code` with `__absoluteSource="<file>:<line>:<column>"` (1-based line and
 *  column of the `<`) on every element and component in it. Fragments
 *  can't take props and are left alone; code that doesn't parse is returned
 *  as it was. */
export const annotateJsxSources = (code: string, file: string) => {
	if (!code.includes('<')) return code;
	const source = ts.createSourceFile(
		file,
		code,
		ts.ScriptTarget.Latest,
		false,
		file.endsWith('.tsx') || file.endsWith('.jsx')
			? ts.ScriptKind.TSX
			: ts.ScriptKind.JSX
	);
	const insertions: Insertion[] = [];
	const visit = (node: TypeScript.Node) => {
		if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
			const start = node.getStart(source);
			const { character, line } =
				source.getLineAndCharacterOfPosition(start);
			const location = `${file}:${line + 1}:${character + 1}`;
			// Where the attributes start: after the tag name and any type
			// arguments, before every attribute, so a later spread can't
			// drop it.
			const after = node.attributes.pos;
			insertions.push({
				offset: after,
				text: ` ${SOURCE_LOCATION_PROP}=${JSON.stringify(location)}`
			});
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	if (insertions.length === 0) return code;

	return insertions
		.sort((left, right) => right.offset - left.offset)
		.reduce(
			(annotated, { offset, text }) =>
				annotated.slice(0, offset) + text + annotated.slice(offset),
			code
		);
};
