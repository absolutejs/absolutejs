/* `<Hydrate never>` in a Svelte file, lowered per compile target.
 *
 * Svelte cannot render one template one way on the server and another in
 * the browser without hydration markers, and a marker the browser does
 * not expect is a mismatch. So the tag is rewritten before Svelte sees
 * it: the server compile gets the region element with the children in
 * it, the client compile gets the same element empty. The children are
 * then not in the browser's component at all, and their imports go with
 * them where nothing else uses them. The page bootstrap moves a region's
 * server markup out of the way while Svelte hydrates and puts it back
 * (build/compileSvelte.ts). See core/hydrateRegion.ts for the rest. */

import { REGION_ATTRIBUTE } from '../core/hydrateRegion';

const OPEN = /<Hydrate(?=[\s/>])([^>]*?)(\/?)>/g;
const TAG = /<Hydrate(?=[\s/>])[^>]*?(\/?)>|<\/Hydrate\s*>/g;
const REGION_OPEN = `<div ${REGION_ATTRIBUTE}="never" style="display: contents">`;

/* Where the `</Hydrate>` closing the tag whose start ends at `from` is:
 * its index and the index past it. Nested `<Hydrate>`s are counted. */
const closingTag = (source: string, from: number) => {
	TAG.lastIndex = from;
	let depth = 1;
	for (let tag = TAG.exec(source); tag; tag = TAG.exec(source)) {
		if (tag[0].startsWith('</')) depth -= 1;
		else if (tag[1] !== '/') depth += 1;
		if (depth === 0) return { end: TAG.lastIndex, start: tag.index };
	}

	return undefined;
};

export const lowerSvelteHydrateSyntax = (
	source: string,
	mode: 'server' | 'client'
) => {
	if (!source.includes('<Hydrate'))
		return { code: source, transformed: false };
	let output = '';
	let position = 0;
	OPEN.lastIndex = 0;
	for (let open = OPEN.exec(source); open; open = OPEN.exec(source)) {
		const [, attributes = '', selfClosing] = open;
		if (!/(^|\s)never(\s|=|$)/.test(attributes)) continue;
		const contentStart = OPEN.lastIndex;
		const closed =
			selfClosing === '/'
				? { end: contentStart, start: contentStart }
				: closingTag(source, contentStart);
		if (!closed) break;
		// A region inside a region is part of the outer one's markup.
		const children =
			mode === 'server'
				? lowerSvelteHydrateSyntax(
						source.slice(contentStart, closed.start),
						mode
					).code
				: '';
		output += `${source.slice(position, open.index)}${REGION_OPEN}${children}</div>`;
		position = closed.end;
		OPEN.lastIndex = closed.end;
	}

	if (position === 0) return { code: source, transformed: false };

	return { code: output + source.slice(position), transformed: true };
};
