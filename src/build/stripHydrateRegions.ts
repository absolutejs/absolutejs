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

	return pruneRegionImports(
		source,
		cuts.reduceRight(
			(text, cut) => text.slice(0, cut.start) + text.slice(cut.end),
			source
		)
	);
};

const MARKUP_OPEN = /<Hydrate(?=[\s/>])([^>]*?)(\/?)>/g;
const MARKUP_TAG = /<Hydrate(?=[\s/>])[^>]*?(\/?)>|<\/Hydrate\s*>/g;

/** Where a `<Hydrate never>` sits in template markup (Svelte, Vue). */
export type MarkupRegion = {
	/** Start of `<Hydrate`. */
	open: number;
	/** Just past the start tag. */
	contentStart: number;
	/** Start of `</Hydrate>` (`contentStart` when self-closing). */
	contentEnd: number;
	/** Just past `</Hydrate>`. */
	end: number;
};

/* Where the `</Hydrate>` closing the tag whose start ends at `from` is.
 * Nested `<Hydrate>`s are counted. */
const closingMarkupTag = (source: string, from: number) => {
	MARKUP_TAG.lastIndex = from;
	let depth = 1;
	for (
		let tag = MARKUP_TAG.exec(source);
		tag;
		tag = MARKUP_TAG.exec(source)
	) {
		if (tag[0].startsWith('</')) depth -= 1;
		else if (tag[1] !== '/') depth += 1;
		if (depth === 0) return { end: MARKUP_TAG.lastIndex, start: tag.index };
	}

	return undefined;
};

/** Every outermost `<Hydrate never>` in template markup, in order. */
export const findMarkupRegions = (source: string) => {
	const regions: MarkupRegion[] = [];
	if (!source.includes('<Hydrate')) return regions;
	MARKUP_OPEN.lastIndex = 0;
	for (
		let open = MARKUP_OPEN.exec(source);
		open;
		open = MARKUP_OPEN.exec(source)
	) {
		const [, attributes = '', selfClosing] = open;
		if (!/(^|\s)never(\s|=|$)/.test(attributes)) continue;
		const contentStart = MARKUP_OPEN.lastIndex;
		const closed =
			selfClosing === '/'
				? { end: contentStart, start: contentStart }
				: closingMarkupTag(source, contentStart);
		if (!closed) break;
		regions.push({
			contentEnd: closed.start,
			contentStart,
			end: closed.end,
			open: open.index
		});
		MARKUP_OPEN.lastIndex = closed.end;
	}

	return regions;
};

/** Template markup with the children of each `<Hydrate never>` removed
 *  and the tag kept, or null when it has none. */
export const stripHydrateRegionMarkup = (source: string) => {
	const regions = findMarkupRegions(source);
	if (regions.length === 0) return null;

	return pruneRegionImports(
		source,
		regions.reduceRight(
			(text, region) =>
				text.slice(0, region.contentStart) +
				text.slice(region.contentEnd),
			source
		),
		{ kebab: true }
	);
};

const IMPORT_STATEMENT =
	/^[ \t]*import\s+(?!type\s)([\w$*{}\s,]+?)\s+from\s+(['"])[^'"]+\2[ \t]*;?[ \t]*$/gm;

/* The local names an import clause binds: `A`, `* as B`, `{ c, d as e }`. */
const boundNames = (clause: string) =>
	clause
		.replace(/[{}]/g, ',')
		.split(',')
		.map((part) => part.trim())
		.filter((part) => part !== '' && !part.startsWith('type '))
		.map((part) => part.split(/\s+as\s+/).at(-1) ?? part)
		.map((name) => name.replace(/^\*\s*/, '').trim())
		.filter((name) => /^[\w$]+$/.test(name));

const kebabOf = (name: string) =>
	name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();

const escapeRegExp = (value: string) =>
	value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/* Whether `name` is used in `text`: as an identifier, a Svelte store
 * (`$name`), or — for Vue templates — a kebab-case tag. */
const isUsed = (text: string, name: string, kebab: boolean) =>
	new RegExp(`(?<![\\w$])\\$?${escapeRegExp(name)}(?![\\w$])`).test(text) ||
	(kebab && name !== kebabOf(name) && text.includes(`<${kebabOf(name)}`));

/** `stripped` without the imports only a removed region used: every name
 *  the import binds was used in `original` and is used nowhere in
 *  `stripped`. An import with no bindings, or one still used anywhere,
 *  stays. Without this the bundler keeps the module, since it cannot
 *  know importing it has no effect. */
export const pruneRegionImports = (
	original: string,
	stripped: string,
	{ kebab = false }: { kebab?: boolean } = {}
) => {
	const withoutImports = (text: string) => text.replace(IMPORT_STATEMENT, '');
	const before = withoutImports(original);
	const after = withoutImports(stripped);

	return stripped.replace(IMPORT_STATEMENT, (statement, clause: string) => {
		const names = boundNames(clause);
		const onlyInRegions =
			names.length > 0 &&
			names.every(
				(name) =>
					isUsed(before, name, kebab) && !isUsed(after, name, kebab)
			);

		return onlyInRegions ? '' : statement;
	});
};
