/* Whether the page the current request renders will hydrate, for
 * `<Script>` (react/components/Script.tsx), which renders an
 * `afterInteractive` script inert on such a page and runs it after
 * hydration.
 *
 * Noted against the request's own entry in the request storage, reached
 * through the storage's global key, as utils/fileRouteRef.ts does: the
 * component also ships to the browser and must not pull the server in. */

const STORAGE_KEY = Symbol.for('absolutejs.requestAsyncLocalStorage');
const HYDRATING_KEY = Symbol.for('absolutejs.pageHydratesOfRequest');

const isObject = (value: unknown): value is object =>
	typeof value === 'object' && value !== null;

const hydrating = () => {
	const existing: unknown = Reflect.get(globalThis, HYDRATING_KEY);
	if (existing instanceof WeakSet) return existing;
	const created = new WeakSet<object>();
	Reflect.set(globalThis, HYDRATING_KEY, created);

	return created;
};

const currentEntry = () => {
	const storage: unknown = Reflect.get(globalThis, STORAGE_KEY);
	if (!isObject(storage)) return undefined;
	const getStore: unknown = Reflect.get(storage, 'getStore');
	if (typeof getStore !== 'function') return undefined;
	const entry: unknown = Reflect.apply(getStore, storage, []);

	return isObject(entry) ? entry : undefined;
};

/** Notes that the page this request renders will hydrate. Does nothing
 *  outside a request. */
export const markPageHydrates = () => {
	const entry = currentEntry();
	if (entry) hydrating().add(entry);
};

/** Whether the page this request renders will hydrate: false outside a
 *  request, and on a page rendered on the server only. */
export const pageHydrates = () => {
	const entry = currentEntry();

	return entry !== undefined && hydrating().has(entry);
};
