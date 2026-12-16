/* The wire protocol between a converted Next.js app's server actions and
 * their stand-ins (action.ts, serverActions.ts). No imports: both the
 * browser stand-in and the server routes read it. */

/** The multipart field holding the arguments, FormData ones by reference. */
export const NEXT_ACTION_ARGS_FIELD = '__nextArgs';
/** The query parameter holding bound arguments, on the form route. */
export const NEXT_ACTION_BOUND_PARAM = 'args';
/** The query parameter holding the values a server component captured
 *  for an inline action (`nextCapture`), as JSON. */
export const NEXT_ACTION_CAPTURED_PARAM = 'c';
/** An argument that was a FormData: its entries are `${index}:${name}`. */
export const NEXT_ACTION_FORM_ARG = '__nextForm';
/** Marks a call from a stand-in (an action called as a function). */
export const NEXT_ACTION_HEADER = 'x-absolute-next-action';
/** What an action becomes in island props (JSON). */
export const NEXT_ACTION_PROP = '__nextAction';
/** The URL prefix of every action route. */
export const NEXT_ACTION_ROUTE_PREFIX = '/_next/action';
/** The key `next/cache` reaches the running action's scope through. */
export const NEXT_ACTION_SCOPE = Symbol.for('absolutejs.next-action-scope');
/** The query parameter holding the captured values' signature. */
export const NEXT_ACTION_SIGNATURE_PARAM = 's';

/** What the action's route answers a call with. */
export type NextActionAnswer =
	| { refresh: boolean; result: unknown; status: 'ok' }
	| { location: string; status: 'redirect' }
	| { message: string; status: 'error' }
	| { status: 'not-found' };
