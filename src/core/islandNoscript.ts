import { splitIslandAtSlots } from './islandSlots';
import {
	ISLAND_SLOT_OWNER_ATTRIBUTE,
	ISLAND_SLOT_SOURCE_ATTRIBUTE,
	ISLAND_SLOT_SOURCE_NAME_ATTRIBUTE
} from './islandSlotSources';

/* The opt-in `<noscript>` copy of an island with slots
 * (docs/ISLAND_SLOTS_PLAN.md): `noscriptSlots` on a React, Vue or Svelte
 * page's `<Island>`. Without JavaScript a page shows slot content where it
 * was rendered, after the island in slot order; with this the island also
 * carries a copy that has the content inside its slots, and a style that
 * hides the normal island and its content. A browser running JavaScript
 * never builds `<noscript>` content, and the relocation script removes
 * the copy (core/islandSlotSources.ts).
 *
 * Content for a slot the island does not render (a tab not shown at
 * first) follows the island in the copy, so it is still there to read. */

const escapeAttribute = (value: string) =>
	value
		.replaceAll('&', '&amp;')
		.replaceAll('"', '&quot;')
		.replaceAll('<', '&lt;');

/** The copy's markup with each slot's HTML in place, for a page that
 *  renders slot content separately (React). */
export const islandNoscriptHtml = (
	islandHtml: string,
	slots: Record<string, string>
) =>
	islandNoscriptPieces(islandHtml, Object.keys(slots))
		.map(
			({ html, slot }) =>
				html + (slot === null ? '' : (slots[slot] ?? ''))
		)
		.join('');

/** The copy's markup as pieces, for a page that renders slot content in
 *  its own tree (Vue, Svelte): HTML to write as it is, and after each
 *  piece with a `slot`, that slot's content. Unplaced slots come last,
 *  each in a wrapper naming it. */
export const islandNoscriptPieces = (islandHtml: string, names: string[]) => {
	const { parts, placed, unplaced } = splitIslandAtSlots(islandHtml, names);
	const inIsland = parts.map((html, index) => ({
		html,
		slot: placed[index] ?? null
	}));
	const after = unplaced.flatMap((name) => [
		{
			html: `<div ${ISLAND_SLOT_SOURCE_NAME_ATTRIBUTE}="${escapeAttribute(name)}">`,
			slot: name
		},
		{ html: '</div>', slot: null }
	]);

	return [...inIsland, ...after];
};

/** Hides the island `key` and its slot content where the page rendered
 *  them: what the copy replaces. */
export const islandNoscriptStyle = (key: string, nonce?: string) =>
	`<style${nonce ? ` nonce="${escapeAttribute(nonce)}"` : ''}>[${ISLAND_SLOT_OWNER_ATTRIBUTE}="${key}"],[${ISLAND_SLOT_SOURCE_ATTRIBUTE}="${key}"]{display:none!important}</style>`;
