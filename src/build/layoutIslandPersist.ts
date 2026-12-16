/* Islands a file-route layout renders persist across the routes under it,
 * with no `persist` key written by hand (docs/FILE_ROUTER_PLAN.md).
 *
 * The navigation layer keeps an island alive when the page being swapped in
 * renders an island with the same `persist` key (client/navigation.ts), and
 * hands it the incoming page's props. A layout's islands are exactly the ones
 * that should survive: every route under the layout renders them, and a route
 * outside it does not, so the island goes away with the layout. What was
 * missing is the key, and the build can write it: a layout file knows the URL
 * it wraps, and each island in it names its framework and component.
 *
 * The key is `layout:<scope>:<framework>:<component>`, plus `#<n>` for the
 * second and later island of one component in the same layout. It does not
 * name the layout's own framework, so the React and Svelte root layouts
 * (both `/`) rendering the same React navbar keep ONE instance across a
 * navigation from a React route to a Svelte one.
 *
 * Only a static tag is keyed: `framework` and `component` written as plain
 * strings. An island that already says `persist` in any form — a key,
 * `persist={false}`, Vue's `:persist`, Angular's `[persist]` — is left as
 * written, which is the opt-out. */

import { fileRouteLayoutScope } from './fileRoutes';

export type LayoutIslandSyntax = 'angular' | 'jsx' | 'svelte' | 'vue';

const TAG_NAME: Record<LayoutIslandSyntax, string> = {
	angular: 'absolute-island',
	jsx: 'Island',
	svelte: 'Island',
	vue: 'Island'
};

/* JSX and Svelte attribute values can be `{…}` expressions holding `>`;
 * Vue and Angular templates only quote. */
const BRACES: Record<LayoutIslandSyntax, boolean> = {
	angular: false,
	jsx: true,
	svelte: true,
	vue: false
};

const PERSIST_ATTRIBUTE = /(?:^|\s)(?::|v-bind:|\[)?persist\]?(?=[\s=/>]|$)/;

const staticAttribute = (attributes: string, name: string) => {
	const match = new RegExp(
		`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`
	).exec(attributes);

	return match ? (match[1] ?? match[2]) : undefined;
};

/** Where the tag that starts at `start` (its `<`) ends: the index of its
 *  closing `>`, or -1 when the source ends first. */
const QUOTES = new Set(['"', "'"]);

type ScanState = { depth: number; quote: string };

/* One character of a tag; true when it is the tag's closing `>`. */
const stepTag = (state: ScanState, char: string, braces: boolean) => {
	if (state.quote !== '') {
		state.quote = char === state.quote ? '' : state.quote;

		return false;
	}
	if (QUOTES.has(char) || (braces && char === '`')) {
		state.quote = char;

		return false;
	}
	if (braces && char === '{') state.depth += 1;
	if (braces && char === '}') state.depth -= 1;

	return char === '>' && state.depth <= 0;
};

const tagEnd = (source: string, start: number, braces: boolean) => {
	const state: ScanState = { depth: 0, quote: '' };
	for (let index = start; index < source.length; index += 1) {
		if (stepTag(state, source[index] ?? '', braces)) return index;
	}

	return -1;
};

const escapeAttribute = (value: string) =>
	value.replaceAll('&', '&amp;').replaceAll('"', '&quot;');

const formatKey = (
	scope: string,
	framework: string,
	component: string,
	occurrence: number
) =>
	`layout:${scope}:${framework}:${component}${occurrence > 1 ? `#${occurrence}` : ''}`;

/* The ` persist="…"` to add to a tag with these attributes, if any. */
const persistInsert = (
	attributes: string,
	scope: string,
	occurrences: Map<string, number>
) => {
	const framework = staticAttribute(attributes, 'framework');
	const component = staticAttribute(attributes, 'component');
	if (framework === undefined || component === undefined) return undefined;
	if (PERSIST_ATTRIBUTE.test(attributes)) return undefined;
	const id = `${framework}:${component}`;
	const occurrence = (occurrences.get(id) ?? 0) + 1;
	occurrences.set(id, occurrence);
	const key = formatKey(scope, framework, component, occurrence);

	return ` persist="${escapeAttribute(key)}"`;
};

export const addLayoutIslandPersist = (
	source: string,
	scope: string,
	syntax: LayoutIslandSyntax
) => {
	const tag = TAG_NAME[syntax];
	const opening = new RegExp(`<${tag}(?=[\\s/>])`, 'g');
	const occurrences = new Map<string, number>();
	const inserts: { at: number; text: string }[] = [];
	let match = opening.exec(source);
	while (match) {
		const nameEnd = match.index + match[0].length;
		const end = tagEnd(source, nameEnd, BRACES[syntax]);
		if (end === -1) break;
		const attributes = source.slice(nameEnd, end);
		const insert = persistInsert(attributes, scope, occurrences);
		if (insert !== undefined) inserts.push({ at: nameEnd, text: insert });
		opening.lastIndex = end + 1;
		match = opening.exec(source);
	}
	if (inserts.length === 0) return null;

	return inserts
		.reverse()
		.reduce(
			(text, insert) =>
				`${text.slice(0, insert.at)}${insert.text}${text.slice(insert.at)}`,
			source
		);
};
export const layoutIslandPersistKey = (
	scope: string,
	framework: string,
	component: string,
	occurrence = 1
) => formatKey(scope, framework, component, occurrence);
export const withLayoutIslandPersist = (
	source: string,
	fileName: string,
	syntax: LayoutIslandSyntax
) => {
	const scope = fileRouteLayoutScope(fileName);
	if (scope === undefined) return source;

	return addLayoutIslandPersist(source, scope, syntax) ?? source;
};
