/* Islands that an HTMX swap replaces with markup for the same island.
 *
 * A swap throws away the old markup and puts the server's new markup in
 * its place: an island in it would be a new instance, starting its state
 * over. An island with a `persist` key is the one way to say "this is the
 * same island" across markup that changes — soft navigation already keeps
 * one alive across pages that way (client/navigation.ts) — so the same key
 * keeps it alive across a swap: when the swapped-in markup has an island
 * with the key a live island had, the live island takes its place and is
 * given its props (client/islandPropsUpdates.ts). Its state stays.
 *
 * Done in HTMX's own swap events: `htmx:beforeSwap` notes the live
 * islands, `htmx:afterSwap` puts them back, both in the task the swap runs
 * in — before the islands runtime's observer would hydrate the new copy. */

const PERSIST_ATTRIBUTE = 'data-absolute-persist';
const PERSISTED = `[${PERSIST_ATTRIBUTE}][data-island="true"]`;
const INSTALLED_KEY = Symbol.for('absolute.islandSwapsInstalled');

let held = new Map<string, HTMLElement>();

const keyOf = (island: Element) => island.getAttribute(PERSIST_ATTRIBUTE) ?? '';

const islandName = (island: Element) =>
	`${island.getAttribute('data-framework')}:${island.getAttribute('data-component')}`;

const persistedIslands = () =>
	Array.from(document.querySelectorAll<HTMLElement>(PERSISTED));

const holdLiveIslands = () => {
	held = new Map();
	for (const island of persistedIslands()) {
		const key = keyOf(island);
		// First wins, as for a navigation.
		if (island.dataset.hydrated === 'true' && key !== '' && !held.has(key))
			held.set(key, island);
	}
};

const keepLiveIslands = () => {
	if (held.size === 0) return;
	for (const incoming of persistedIslands()) {
		const live = held.get(keyOf(incoming));
		if (
			!live ||
			live === incoming ||
			live.isConnected ||
			incoming.dataset.hydrated === 'true' ||
			islandName(live) !== islandName(incoming)
		)
			continue;
		held.delete(keyOf(incoming));
		const props = incoming.getAttribute('data-props');
		incoming.replaceWith(live);
		if (props !== null && live.getAttribute('data-props') !== props)
			live.setAttribute('data-props', props);
	}
};

/** Listens for HTMX swaps, once per document whichever copy of the
 *  islands runtime asks. Harmless on a page without HTMX: its events
 *  never come. */
export const keepIslandsAcrossHtmxSwaps = () => {
	if (typeof document === 'undefined') return;
	if (Reflect.get(globalThis, INSTALLED_KEY) === true) return;
	Reflect.set(globalThis, INSTALLED_KEY, true);
	document.addEventListener('htmx:beforeSwap', holdLiveIslands);
	document.addEventListener('htmx:afterSwap', keepLiveIslands);
};
