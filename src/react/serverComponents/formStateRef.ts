/* A form posted without JavaScript runs its server action in
 * actionEndpoint.ts, and the page is then rendered by sending the request
 * through the server again as a GET (React re-renders the page the form was
 * on). This is how the action's form state, for `useActionState`, gets from
 * one to the other: held here under a random key, which the GET carries in
 * a header, and taken by the page handler.
 *
 * On globalThis, because the endpoint and the page handler can be in
 * different bundles of the package, each with its own copy of this module.
 * A request from outside cannot use the header to reach a state: the key is
 * random, made per submission, and gone once read. */

/** React's form state: the action's result, the form's key path, the
 *  action's id, and how many arguments were bound to it. */
export type ReactFormState = [unknown, string, string, number];

export const REACT_SERVER_FORM_STATE_HEADER = 'x-absolute-form-state';

const STORE_KEY = Symbol.for('absolutejs.reactServerFormStates');

const store = () => {
	const existing: unknown = Reflect.get(globalThis, STORE_KEY);
	if (existing instanceof Map) return existing;
	const created = new Map<string, unknown>();
	Reflect.set(globalThis, STORE_KEY, created);

	return created;
};

const isFormState = (value: unknown): value is ReactFormState =>
	Array.isArray(value) &&
	value.length === 4 &&
	typeof value[1] === 'string' &&
	typeof value[2] === 'string' &&
	typeof value[3] === 'number';

/** Holds `formState` for the render that follows; returns its key. */
export const holdFormState = (formState: ReactFormState) => {
	const key = crypto.randomUUID();
	store().set(key, formState);

	return key;
};

/** Forgets a held state, read or not. */
export const releaseFormState = (key: string) => {
	store().delete(key);
};

/** The form state `request` was sent with, taken: a second read gets
 *  nothing. */
export const takeFormState = (request: Request | undefined) => {
	const key = request?.headers.get(REACT_SERVER_FORM_STATE_HEADER);
	if (!key) return undefined;
	const held: unknown = store().get(key);
	releaseFormState(key);

	return isFormState(held) ? held : undefined;
};
