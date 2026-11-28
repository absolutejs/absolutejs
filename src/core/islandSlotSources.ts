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
 * the island, in slot order, readable and indexed.
 *
 * `relocateIslandSlotSources` is the only implementation. The server
 * inlines its source into that script, so it must use nothing from outside
 * its own body; the runtime calls it on a page whose scripts did not run (a
 * refresh's parsed document, a soft navigation's incoming page). */

export const ISLAND_SLOT_HELD_ATTRIBUTE = 'data-absolute-slot-held';
export const ISLAND_SLOT_OWNER_ATTRIBUTE = 'data-absolute-slot-owner';
export const ISLAND_SLOT_SOURCE_ATTRIBUTE = 'data-absolute-slot-source';
export const ISLAND_SLOT_SOURCE_NAME_ATTRIBUTE = 'data-absolute-slot-name';
export const islandSlotRelocationScript = (key: string) =>
	`(${relocateIslandSlotSources.toString()})(document,${JSON.stringify(key)});document.currentScript&&document.currentScript.remove();`;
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
	const selector = key
		? `[data-absolute-slot-source="${key}"]`
		: '[data-absolute-slot-source]';
	Array.from(root.querySelectorAll(selector)).forEach(place);
};
