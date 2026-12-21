import type { RouteDataEntry } from '../../../types/svelteRouter';

/* What each route's `load` returned in the browser, keyed by the route
 * and the address it was loaded for. A navigation writes the target
 * route's entry before it commits, so the route renders with its data
 * in the same swap; the route itself loads when it finds no entry (a
 * nested router the navigation rendered, a page rendered in the
 * browser). One entry per route: loading a route for a new address
 * drops its entry for the old one. */

const SEED_GLOBAL = '__ABS_SVELTE_ROUTE_DATA__';

let entries = $state.raw<Record<string, RouteDataEntry>>({});

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

/* The data the server loaded for this page, written into it for the
 * first render to hydrate with. Cleared by the navigation layer when it
 * swaps in another page (client/navigation.ts). */
const seed = () => {
	if (typeof window === 'undefined') return undefined;
	const value: unknown = Reflect.get(window, SEED_GLOBAL);

	return isRecord(value) ? value : undefined;
};

/** Forgets a route's data for `key`, so the route loads again. */
export const forgetRouteData = (key: string) => {
	if (!(key in entries)) return;
	const { [key]: _forgotten, ...rest } = entries;
	entries = rest;
};

/** A route's data for a key: loaded in the browser, or sent by the server
 *  with the page. */
export const readRouteData = (key: string) => {
	const held = entries[key];
	if (held) return held;
	const seeded = seed();
	if (!seeded || !(key in seeded)) return undefined;
	const entry: RouteDataEntry = { data: seeded[key] };

	return entry;
};

/** The key a route's data is kept under for `url`. */
export const routeDataKey = (fullPath: string, url: URL) =>
	`${fullPath}\u0000${url.pathname}${url.search}`;

/** Keeps a route's data for `key`, dropping its entry for any other
 *  address. */
export const writeRouteData = (
	fullPath: string,
	key: string,
	entry: RouteDataEntry
) => {
	const prefix = `${fullPath}\u0000`;
	const kept = Object.entries(entries).filter(
		([existing]) => !existing.startsWith(prefix)
	);
	entries = { ...Object.fromEntries(kept), [key]: entry };
	// The server's copy is for the first render only: coming back to the
	// address later loads again.
	const seeded = seed();
	Object.keys(seeded ?? {})
		.filter((existing) => existing.startsWith(prefix))
		.forEach((existing) => {
			if (seeded) delete seeded[existing];
		});
};
