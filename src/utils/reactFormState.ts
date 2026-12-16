/* React's `formState` for a page answering a form posted without
 * JavaScript: what lets `useActionState` show the action's result after
 * the round trip, as Next does.
 *
 * React renders a form whose action is a server reference
 * (`$$FORM_ACTION`) posting to a real URL, and adds a `$ACTION_KEY` field
 * naming the `useActionState` hook. The form route (here: a converted Next
 * app's server action, src/next/serverActions.ts) puts
 * `[state, key, action, boundCount]` in the result it flashes back
 * (`__reactFormState`); the page the browser is redirected to renders with
 * it (`renderToReadableStream({ formState })`), which leaves markers for
 * the hook that matched, and hydrates with it (`hydrateRoot({ formState })`)
 * from a global the page sets.
 *
 * Browser safe: the server reads the request through formActionState. */

import type { ReactFormState } from 'react-dom/client';
import { currentActionRequest, readActionFlash } from './formActionState';

/** Where the flashed result carries it. */
export const REACT_FORM_STATE_KEY = '__reactFormState';

const GLOBAL_KEY = '__ABSOLUTE_REACT_FORM_STATE__';

const FORM_STATE_LENGTH = 4;

/* React's ReactFormState, opaque in its types: the state, the hook's key,
 * the action's reference, and how many arguments it had bound. */
const isReactFormState = (value: unknown): value is ReactFormState =>
	Array.isArray(value) &&
	value.length === FORM_STATE_LENGTH &&
	typeof value[1] === 'string' &&
	typeof value[2] === 'string' &&
	typeof value[3] === 'number';

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

/** The form state the page set, in the browser; null when there is none,
 *  as `hydrateRoot` takes it. */
export const browserReactFormState = () => {
	const state: unknown = Reflect.get(globalThis, GLOBAL_KEY);

	return isReactFormState(state) ? state : null;
};

/** The form state the request being served carries, on the server. */
export const currentReactFormState = () => {
	const request = currentActionRequest();
	const flash = request ? readActionFlash(request) : undefined;
	const data =
		flash?.result.status === 'success' ? flash.result.data : undefined;
	const state = isRecord(data) ? data[REACT_FORM_STATE_KEY] : undefined;

	return isReactFormState(state) ? state : undefined;
};

/** The script that hands the form state to hydration. */
export const reactFormStateScript = (state: ReactFormState) =>
	`globalThis.${GLOBAL_KEY}=${JSON.stringify(state).replace(/</g, '\\u003c')};`;
