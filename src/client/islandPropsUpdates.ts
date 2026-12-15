/* Giving a live island new props without remounting it.
 *
 * An island's props are its marker's `data-props` attribute, on the server
 * and in the browser alike. When the page around an island refreshes —
 * new props for a framework page, a morph for a page without one — the
 * host changes that attribute and nothing else, and the islands runtime
 * (islandRuntime.ts) hands the new value to the island's framework: a
 * React root renders again, a Vue app's props change, a Svelte instance's
 * props change, an Angular component's inputs are set. The instance is
 * the same one throughout, so its own state stays.
 *
 * The same arrangement as client/islandDisposers.ts, for the same reasons:
 * each hydrator registers how to update what it mounted (so this module
 * imports no framework), and the registry is on `globalThis` (so every
 * bundled copy of the client shares it). */

type IslandPropsUpdater = (props: Record<string, unknown>) => unknown;

const STORE_KEY = Symbol.for('absolute.islandPropsUpdaters');

const isUpdaterStore = (
	value: unknown
): value is WeakMap<Element, IslandPropsUpdater> => value instanceof WeakMap;

const store = () => {
	const existing: unknown = Reflect.get(globalThis, STORE_KEY);
	if (isUpdaterStore(existing)) return existing;
	const created = new WeakMap<Element, IslandPropsUpdater>();
	Reflect.set(globalThis, STORE_KEY, created);

	return created;
};

/** Called by a hydrator once its island is mounted. A later call for the
 *  same element (a remount) replaces the earlier one. */
export const registerIslandPropsUpdater = (
	element: Element,
	update: IslandPropsUpdater
) => {
	store().set(element, update);
};

/** Hands `props` to the island mounted into `element`. False when nothing
 *  is mounted there to take them. */
export const updateIslandProps = async (
	element: Element,
	props: Record<string, unknown>
) => {
	const update = store().get(element);
	if (!update) return false;
	await update(props);

	return true;
};
