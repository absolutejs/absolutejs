/* The status code a page asks its response to carry, noted while it
 * renders: a router in data mode learns, while the page renders, that
 * a loader failed or answered 404, and the response is built after.
 *
 * Noted against the request's own entry in the request storage, reached
 * through the storage's global key: this module is bundled into browser
 * code (the React router) and must not pull the server in with it. */

const STORAGE_KEY = Symbol.for('absolutejs.requestAsyncLocalStorage');
const STATUSES_KEY = Symbol.for('absolutejs.pageStatusOfRequest');

type Statuses = WeakMap<object, number>;

const isObject = (value: unknown): value is object =>
	typeof value === 'object' && value !== null;

const isStatuses = (value: unknown): value is Statuses =>
	value instanceof WeakMap;

const statuses = () => {
	const existing: unknown = Reflect.get(globalThis, STATUSES_KEY);
	if (isStatuses(existing)) return existing;
	const created: Statuses = new WeakMap();
	Reflect.set(globalThis, STATUSES_KEY, created);

	return created;
};

/** The status the current request's page asked for, if it asked. */
export const currentPageStatus = () => {
	const entry = currentRequestEntry();

	return entry ? statuses().get(entry) : undefined;
};

/** The request being handled, when there is one. */
export const currentRequest = () => {
	const request: unknown = Reflect.get(
		currentRequestEntry() ?? {},
		'request'
	);

	return request instanceof Request ? request : undefined;
};

/** The current request's entry in the request storage, when there is one. */
export const currentRequestEntry = () => {
	const storage: unknown = Reflect.get(globalThis, STORAGE_KEY);
	if (!isObject(storage)) return undefined;
	const getStore: unknown = Reflect.get(storage, 'getStore');
	if (typeof getStore !== 'function') return undefined;
	const entry: unknown = Reflect.apply(getStore, storage, []);

	return isObject(entry) ? entry : undefined;
};

/** Notes the status the current request's page should answer with. Does
 *  nothing outside a request. */
export const notePageStatus = (status: number) => {
	const entry = currentRequestEntry();
	if (entry) statuses().set(entry, status);
};
