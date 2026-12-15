/* `<Hydrate never>` in a browser build: its children are removed.
 *
 * The browser's `Hydrate` never renders its children (react/components/
 * Hydrate.browser.tsx), so writing them into the browser's code changes
 * nothing it does — and taking them out lets the bundler drop every
 * import only they used: a heavy component, a markdown renderer, a
 * database client. The server build keeps them. */

import type TS from 'typescript';
import { ts } from '../utils/lazyTypescript';

const isHydrateNever = (opening: TS.JsxOpeningElement) => {
	const tag = opening.tagName.getText();
	const named = tag === 'Hydrate' || tag.endsWith('.Hydrate');

	return (
		named &&
		opening.attributes.properties.some(
			(attribute) =>
				ts.isJsxAttribute(attribute) &&
				attribute.name.getText() === 'never'
		)
	);
};

/** `source` with the children of each outermost `<Hydrate never>`
 *  removed, or null when it has none. */
export const stripHydrateRegions = (source: string, fileName: string) => {
	if (!source.includes('<Hydrate')) return null;
	const file = ts.createSourceFile(
		fileName,
		source,
		ts.ScriptTarget.Latest,
		true,
		fileName.endsWith('.jsx') ? ts.ScriptKind.JSX : ts.ScriptKind.TSX
	);
	const cuts: Array<{ end: number; start: number }> = [];
	const visit = (node: TS.Node) => {
		if (ts.isJsxElement(node) && isHydrateNever(node.openingElement)) {
			if (node.children.length > 0)
				cuts.push({
					end: node.closingElement.getStart(file),
					start: node.openingElement.end
				});

			return;
		}
		ts.forEachChild(node, visit);
	};
	visit(file);
	if (cuts.length === 0) return null;

	return cuts.reduceRight(
		(text, cut) => text.slice(0, cut.start) + text.slice(cut.end),
		source
	);
};
