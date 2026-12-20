/* Slot content a React page renders in its own tree (react/Island.tsx), so
 * it sees every context provider above the `<Island>`: emitted right after
 * the island's marker, in one wrapper per slot, followed by a script that
 * moves it into place while the page is still loading
 * (docs/ISLAND_SLOTS_PLAN.md).
 *
 *   <div data-island … data-absolute-slot-owner="k1">…island…</div>
 *   <div data-absolute-slot-source="k1" data-absolute-slot-name="first">…</div>
 *   <script>(relocate)(document, "k1")</script>
 *
 * React streams the same way: a Suspense boundary's content arrives late
 * in a hidden element and a script moves it into place by id. Moved nodes
 * keep their ids, so a boundary inside slot content still resolves where
 * the content now is.
 *
 * Without JavaScript the content stays where it was emitted: right after
 * the island, in slot order, readable and indexed. An island given
 * `noscriptSlots` also carries a `<noscript>` copy with the content in
 * place (core/islandNoscript.ts), which this removes.
 *
 * `relocateIslandSlotSources` is the only implementation. The server
 * inlines its source into that script, so it must use nothing from outside
 * its own body; the runtime calls it on a page whose scripts did not run (a
 * refresh's parsed document, a soft navigation's incoming page). */

/** A slot's content the island does not render yet, kept hidden inside the
 *  island's marker. Not a `<template>`: its content would be outside the
 *  document, where a Suspense boundary's late content could not find it. */
export const ISLAND_SLOT_HELD_ATTRIBUTE = 'data-absolute-slot-held';
/** On an island's opt-in `<noscript>` copy (core/islandNoscript.ts): the
 *  key of the island it copies. The relocation removes it: with
 *  JavaScript the copy is never wanted, and a page parsed without
 *  scripting (a refresh, a soft navigation) would read its content as
 *  elements, a second island among them. */
export const ISLAND_SLOT_NOSCRIPT_ATTRIBUTE = 'data-absolute-slot-noscript';
/** On the island's marker: the key its slot sources carry. */
export const ISLAND_SLOT_OWNER_ATTRIBUTE = 'data-absolute-slot-owner';
/** On each slot source wrapper: the key of the island it belongs to. */
export const ISLAND_SLOT_SOURCE_ATTRIBUTE = 'data-absolute-slot-source';
/** On each slot source wrapper: the slot it fills. */
export const ISLAND_SLOT_SOURCE_NAME_ATTRIBUTE = 'data-absolute-slot-name';

/** The inline script that moves one island's slot sources into place. */
export const islandSlotRelocationScript = (key: string) =>
	`(${relocateIslandSlotSources.toString()})(document,${JSON.stringify(key)});document.currentScript&&document.currentScript.remove();`;

let slotKeySequence = 0;

/** A key that pairs an island with the slot content rendered right after
 *  it: unique within the process, so within any page. */
export const nextIslandSlotKey = () => {
	slotKeySequence += 1;

	return `s${slotKeySequence.toString(36)}`;
};

/** Moves every slot source under `root` (or only `key`'s) into its island:
 *  into the matching `<absolute-slot>`, or a hidden holder inside the
 *  island's marker when the island renders no such slot yet. Uses nothing
 *  outside its own body: the server inlines its source. */
export const relocateIslandSlotSources = (
	root: Document | Element,
	key?: string | null
) => {
	const place = (source: Element) => {
		const owner = root.querySelector(
			`[data-absolute-slot-owner="${source.getAttribute('data-absolute-slot-source')}"]`
		);
		if (!owner) return;
		const name =
			source.getAttribute('data-absolute-slot-name') ?? 'default';
		const slot = Array.from(owner.querySelectorAll('absolute-slot')).find(
			(candidate) =>
				candidate.getAttribute('name') === name &&
				candidate.closest('[data-island="true"]') === owner
		);
		const target = slot ?? source.ownerDocument.createElement('div');
		if (!slot) {
			target.setAttribute('hidden', '');
			target.setAttribute('data-absolute-slot-held', name);
			owner.append(target);
		}
		target.append(...Array.from(source.childNodes));
		source.remove();
	};
	const copies = key
		? `noscript[data-absolute-slot-noscript="${key}"]`
		: 'noscript[data-absolute-slot-noscript]';
	Array.from(root.querySelectorAll(copies)).forEach((copy) => copy.remove());
	const selector = key
		? `[data-absolute-slot-source="${key}"]`
		: '[data-absolute-slot-source]';
	Array.from(root.querySelectorAll(selector)).forEach(place);
};

/* A browser that runs scripts reads a <noscript> as text up to the first
 * `</noscript`, so this ends each copy where such a browser ends it. */
const NOSCRIPT_COPY =
	/<noscript\b[^>]*\bdata-absolute-slot-noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/gi;

/** A page's HTML without its islands' no-JavaScript copies: for a page
 *  fetched to be parsed on a page that runs scripts, where the copies
 *  would be removed unseen anyway. Their `<style>` carries the fetched
 *  response's nonce, which the page's CSP reports the moment the HTML is
 *  parsed. */
export const stripIslandNoscriptCopies = (html: string) =>
	html.replace(NOSCRIPT_COPY, '');
