/* `@absolutejs/absolute/next/action`: a converted Next.js server action
 * where anything but the server calls it (docs/NEXTJS_MIGRATION_PLAN.md,
 * "Server actions").
 *
 * The conversion gives every `'use server'` module a stand-in beside it,
 * `actions.action.ts`, and points the app's pages and client components
 * at it. Each export is `nextAction<typeof Server.create>(path)`: typed as
 * the original, and
 *
 * - called (`await create(data)`, `useActionState(create, …)`), it posts
 *   its arguments to the action's route and resolves to what the action
 *   returned; a `redirect()` in the action navigates, and a
 *   `revalidatePath()` refreshes the page in place;
 * - in a form (`<form {...nextForm(create)}>`, which the conversion
 *   writes for `<form action={create}>`), it is the action's form route:
 *   a form action that works without JavaScript;
 * - `bind(null, id)` gives the same with `id` first, as in Next;
 * - passed to an island it travels as `{ __nextAction: path }` and is a
 *   stand-in again inside it. */

import { invalidate } from '../client/invalidate';
import {
	NEXT_ACTION_ARGS_FIELD,
	NEXT_ACTION_BOUND_PARAM,
	NEXT_ACTION_HEADER,
	NEXT_ACTION_PROP,
	type NextActionAnswer
} from './actionProtocol';
import { fromWire, toWire } from './actionValues';

type AnyAction = (...args: never[]) => unknown;

/** A server action where the browser calls it. */
export type NextAction<Action extends AnyAction> = Action & {
	bind(thisArg: unknown, ...args: unknown[]): NextAction<AnyAction>;
	/** The action's form route, bound arguments included. */
	readonly path: string;
	toJSON(): { [NEXT_ACTION_PROP]: string };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

const isAnswer = (value: unknown): value is NextActionAnswer =>
	isRecord(value) &&
	['error', 'not-found', 'ok', 'redirect'].includes(String(value.status));

type EncodedArgs = { body: FormData | string; headers: Record<string, string> };

/* The arguments as JSON, or multipart when one holds a Blob, a File or a
 * FormData: those go as parts beside it (actionValues.ts). */
const encodeArgs = (args: readonly unknown[]) => {
	const binaries: (Blob | FormData)[] = [];
	const wire = toWire([...args], (value) => binaries.push(value) - 1);
	if (binaries.length === 0) {
		const json: EncodedArgs = {
			body: JSON.stringify({ args: wire }),
			headers: { 'content-type': 'application/json' }
		};

		return json;
	}
	const body = new FormData();
	body.append(NEXT_ACTION_ARGS_FIELD, JSON.stringify(wire));
	binaries.forEach((binary, index) => {
		if (binary instanceof Blob) body.append(String(index), binary);
		else
			for (const [name, value] of binary)
				body.append(`${index}:${name}`, value);
	});
	const multipart: EncodedArgs = { body, headers: {} };

	return multipart;
};

const callPath = (path: string) => {
	const [route = path, query] = path.split('?');

	return `${route}/call${query ? `?${query}` : ''}`;
};

const send = async (path: string, args: readonly unknown[]) => {
	const { body, headers } = encodeArgs(args);
	const response = await fetch(callPath(path), {
		body,
		headers: { ...headers, [NEXT_ACTION_HEADER]: '1' },
		method: 'POST'
	});
	const answer: unknown = await response.json().catch(() => undefined);
	if (!isAnswer(answer))
		throw new Error(
			`The server action at ${path} answered ${response.status} without a result.`
		);
	if (answer.status === 'error') throw new Error(answer.message);
	if (answer.status === 'not-found')
		throw new Error(`The server action at ${path} called notFound().`);
	if (answer.status === 'redirect') {
		window.location.assign(answer.location);

		return undefined;
	}
	if (answer.refresh) await invalidate();

	return fromWire(answer.result);
};

/* One action at a time from this page, in the order called, as Next runs
 * them: an action sees what the one before it did. */
let queue: Promise<unknown> = Promise.resolve();

const callAction = (path: string, args: readonly unknown[]) => {
	const run = queue.then(() => send(path, args));
	queue = run.catch(() => undefined);

	return run;
};

/* The action's path: its route, then the captured values its server
 * component sealed (`nextCapture`: `e`), then any bound arguments. */
const pathWith = (base: string, sealed: string, bound: readonly unknown[]) => {
	const query = new URLSearchParams(sealed);
	if (bound.length > 0)
		query.set(NEXT_ACTION_BOUND_PARAM, JSON.stringify(toWire([...bound])));
	const encoded = query.toString();

	return encoded ? `${base}?${encoded}` : base;
};

/* What React renders a form or button with for an action. `data` is an
 * empty FormData so React adds useActionState's key (`$ACTION_KEY`) to it
 * as a hidden field. */
const formFieldsOf = (path: string) => ({
	action: path,
	data: new FormData(),
	encType: 'multipart/form-data',
	method: 'POST',
	// React renders a hidden field by this name; the route drops it.
	name: `$ACTION_ID_${path.split('?')[0] ?? path}`
});

const standIn = (base: string, sealed: string, bound: readonly unknown[]) => {
	const path = pathWith(base, sealed, bound);
	const call = (...args: unknown[]) => callAction(path, [...bound, ...args]);
	const bind = (_thisArg: unknown, ...more: unknown[]) =>
		standIn(base, sealed, [...bound, ...more]);

	return Object.assign(call, {
		bind,
		path,
		/* React's hook for a server reference in a form (react-dom/server):
		 * the form renders posting to the action's form route, so it works
		 * before hydration and without JavaScript, and after hydration React
		 * still calls the stand-in as a function action (useFormStatus,
		 * useActionState and the form reset all apply). */
		$$FORM_ACTION: () => formFieldsOf(path),
		/* useActionState's check that a postback's state is this action's
		 * (the `formState` a page renders with). */
		$$IS_SIGNATURE_EQUAL: (referenceId: unknown, boundCount: unknown) =>
			referenceId === base && boundCount === bound.length,
		toJSON: () => ({ [NEXT_ACTION_PROP]: path })
	});
};

/** A server action's stand-in, typed as the action (`typeof Server.x`). */
export function nextAction<Action extends AnyAction>(
	path: string
): NextAction<Action>;
export function nextAction(path: string) {
	const [base = path, query = ''] = path.split('?');
	const params = new URLSearchParams(query);
	const bound = fromWire(
		JSON.parse(params.get(NEXT_ACTION_BOUND_PARAM) ?? '[]')
	);
	params.delete(NEXT_ACTION_BOUND_PARAM);

	return standIn(base, params.toString(), Array.isArray(bound) ? bound : []);
}

const isStandIn = (value: unknown): value is { path: string } =>
	typeof value === 'function' &&
	typeof Reflect.get(value, 'path') === 'string';

/** `<form action={create}>`, as the conversion writes it: the action's
 *  form route, posted, and enhanced by the page's form runtime. */
export const nextForm = (action: unknown) => {
	if (!isStandIn(action))
		throw new Error(
			'nextForm: give it a server action from a converted `.action` module.'
		);

	return {
		action: action.path,
		'data-absolute-action': '',
		method: 'post'
	};
};

/** `{ __nextAction: path }` from island props, back to a stand-in. */
export const reviveNextAction = (value: unknown) => {
	if (!isRecord(value) || Object.keys(value).length !== 1) return value;
	const path = value[NEXT_ACTION_PROP];

	return typeof path === 'string' ? nextAction(path) : value;
};
