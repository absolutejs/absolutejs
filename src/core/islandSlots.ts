/* Server-rendered children for islands (prototype).
 *
 * An island's component marks where outside content goes with an
 * `<absolute-slot name="…">` element, rendered empty. The page passes that
 * content, rendered on the server by the page's own framework, and it is
 * placed inside the matching element in the island's markup. The island
 * never receives it as a prop, never downloads its code and never hydrates
 * it: in the browser the islands runtime lifts it out before the island
 * hydrates (so the framework finds the empty element it rendered) and puts
 * it back after (client/islandSlots.ts). */

export const ISLAND_SLOT_TAG = 'absolute-slot';
export const ISLAND_SLOT_TEMPLATE_ATTRIBUTE = 'data-absolute-slot';

const escapeRegExp = (value: string) =>
	value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const slotPattern = (name: string) =>
	new RegExp(
		`(<${ISLAND_SLOT_TAG}\\b[^>]*\\bname="${escapeRegExp(name)}"[^>]*>)(</${ISLAND_SLOT_TAG}>)`
	);

/** The island's markup with each slot's HTML inside its element. A slot
 *  the island does not render yet (a tab shown later) is kept in an inert
 *  `<template>` at the end, for the browser to place when the island
 *  renders it. */
export const fillIslandSlots = (
	islandHtml: string,
	slots: Record<string, string>
) => {
	let html = islandHtml;
	const unplaced: string[] = [];
	for (const [name, content] of Object.entries(slots)) {
		const pattern = slotPattern(name);
		if (pattern.test(html))
			html = html.replace(
				pattern,
				(_match, open: string, close: string) =>
					`${open}${content}${close}`
			);
		else
			unplaced.push(
				`<template ${ISLAND_SLOT_TEMPLATE_ATTRIBUTE}="${name.replaceAll('"', '&quot;')}">${content}</template>`
			);
	}

	return html + unplaced.join('');
};

/** The island's markup cut at each slot it renders, in document order:
 *  `parts[i]` is the markup before the `placed[i]` slot's content goes,
 *  and the last part closes it. Slots the island does not render are
 *  `unplaced`. For the `<noscript>` copy (core/islandNoscript.ts), which
 *  puts each slot's content between the parts. */
export const splitIslandAtSlots = (islandHtml: string, names: string[]) => {
	const found = names
		.flatMap((name) => {
			const match = slotPattern(name).exec(islandHtml);

			return match?.[1] === undefined
				? []
				: [{ name, offset: match.index + match[1].length }];
		})
		.sort((first, second) => first.offset - second.offset);
	const cuts = [0, ...found.map(({ offset }) => offset), islandHtml.length];
	const parts = cuts
		.slice(1)
		.map((end, index) => islandHtml.slice(cuts[index], end));

	return {
		parts,
		placed: found.map(({ name }) => name),
		unplaced: names.filter(
			(name) => !found.some((slot) => slot.name === name)
		)
	};
};
