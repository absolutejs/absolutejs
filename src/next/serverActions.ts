/* The routes of a converted Next.js app's server actions
 * (docs/NEXTJS_MIGRATION_PLAN.md, "Server actions"). The conversion
 * mounts `nextServerActions({ 'lib-actions': actions, … })` in the server
 * entry, one entry per `'use server'` module, and for every function the
 * module exports there are two routes:
 *
 * - `POST /_next/action/<module>/<name>`, a form action (the `form`
 *   option): a form posts here, with or without JavaScript, and the
 *   action gets the FormData it would in Next (bound arguments first). A
 *   `redirect()` in it sends the browser there; otherwise back to the
 *   page, which the form runtime refreshes in place.
 * - `POST /_next/action/<module>/<name>/call`, for the stand-in called as
 *   a function: the arguments come as JSON (FormData ones by reference,
 *   in a multipart body), and the answer says what the action returned,
 *   where it redirected, and whether it revalidated anything (`next/cache`
 *   reaches the running action through `NEXT_ACTION_SCOPE`). Same-origin
 *   only. */

import { AsyncLocalStorage } from 'node:async_hooks';
import { Elysia, NotFound, status, t } from 'elysia';
import { formActionMacro, isCrossOriginRequest } from '../core/formActions';
import { absoluteRequestContext } from '../core/requestContext';
import { REACT_FORM_STATE_KEY } from '../utils/reactFormState';
import { isProductionRuntime } from '../utils/runtimeMode';
import {
	createCipheriv,
	createDecipheriv,
	createHash,
	randomBytes
} from 'node:crypto';
import { signingSecret } from '../utils/signingSecret';
import { fromWire, type Resolve, toWire } from './actionValues';
import { type NextAction, nextAction } from './action';
import { runWithCookieScope } from './cookieScope';
import {
	NEXT_ACTION_ARGS_FIELD,
	NEXT_ACTION_BOUND_PARAM,
	NEXT_ACTION_ROUTE_PREFIX,
	NEXT_ACTION_SCOPE,
	NEXT_ACTION_SEALED_PARAM,
	type NextActionAnswer
} from './actionProtocol';
import { NextNavigationSignal } from './navigation';
import { recordAbsoluteProblem, recordAbsoluteSuccess } from '../health/log';

const HTTP_FORBIDDEN = 403;
const CAPTURE_PURPOSE = 'next-action-capture';
const REDIRECT_KEY = '__nextRedirect';

type ActionScope = { revalidated: boolean };

const actionScope = new AsyncLocalStorage<ActionScope>();
Reflect.set(globalThis, NEXT_ACTION_SCOPE, () => {
	const scope = actionScope.getStore();
	if (scope) scope.revalidated = true;
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

/* What a route can put on its response: Elysia's `set`. */
type ResponseSet = { headers: Record<string, unknown> };

/* The action run, the cookies it set put on the response (also when it
 * redirects or fails). */
const runAction = async (
	action: (...args: never[]) => unknown,
	args: readonly unknown[],
	set: ResponseSet
) => {
	const scope: ActionScope = { revalidated: false };
	const setCookies: string[] = [];
	try {
		const result = await runWithCookieScope(
			() =>
				actionScope.run(scope, () => {
					const value: unknown = Reflect.apply(
						action,
						undefined,
						args
					);

					return value;
				}),
			setCookies
		);

		return { result, revalidated: scope.revalidated };
	} finally {
		if (setCookies.length > 0) set.headers['set-cookie'] = setCookies;
	}
};

/* ---- Captured values (inline actions). */

/* An inline action's captured values travel encrypted (AES-GCM, a key
 * derived from ABSOLUTE_SECRET) with the action's name as associated
 * data, as Next encrypts a closure: a visitor can neither read them, nor
 * alter them, nor move them to another action. */
const IV_BYTES = 12;
const TAG_BYTES = 16;
const CIPHER = 'aes-256-gcm';

const captureKey = () =>
	createHash('sha256')
		.update(`${CAPTURE_PURPOSE}:${signingSecret()}`)
		.digest();

const seal = (text: string, action: string) => {
	const vector = randomBytes(IV_BYTES);
	const cipher = createCipheriv(CIPHER, captureKey(), vector);
	cipher.setAAD(Buffer.from(action));
	const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);

	return Buffer.concat([vector, cipher.getAuthTag(), body]).toString(
		'base64url'
	);
};

const unseal = (sealed: string, action: string) => {
	try {
		const raw = Buffer.from(sealed, 'base64url');
		const decipher = createDecipheriv(
			CIPHER,
			captureKey(),
			raw.subarray(0, IV_BYTES)
		);
		decipher.setAAD(Buffer.from(action));
		decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));

		const text = Buffer.concat([
			decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)),
			decipher.final()
		]).toString('utf8');
		recordAbsoluteSuccess('captures', 'unseal');

		return text;
	} catch {
		/* One visitor's altered capture is theirs; most of them failing is
		 * instances holding different ABSOLUTE_SECRET values
		 * (absolute_action_captures judges the share). */
		recordAbsoluteProblem('captures', 'unseal', 'key');

		return undefined;
	}
};

const capturedOf = (
	query: Record<string, string | undefined>,
	action: string
) => {
	const sealed = query[NEXT_ACTION_SEALED_PARAM];
	if (sealed === undefined) return [];
	const text = unseal(sealed, action);
	if (text === undefined)
		throw status(
			HTTP_FORBIDDEN,
			'The server action was given values this server did not seal.'
		);
	const values = fromWire(JSON.parse(text));

	return Array.isArray(values) ? values : [];
};

type AnyAction = (...args: never[]) => unknown;

/** An inline action's values from its server component, bound first and
 *  encrypted (`ABSOLUTE_SECRET`), as Next binds and encrypts a closure. The
 *  conversion writes it where an inline `'use server'` function was. */
export function nextCapture<
	Captured extends unknown[],
	Rest extends unknown[],
	Result
>(
	action: NextAction<(...args: [...Captured, ...Rest]) => Result>,
	...captured: Captured
): NextAction<(...args: Rest) => Result>;
export function nextCapture(
	action: NextAction<AnyAction>,
	...captured: unknown[]
) {
	const [route = action.path, query = ''] = action.path.split('?');
	const name = route.slice(NEXT_ACTION_ROUTE_PREFIX.length + 1);
	const params = new URLSearchParams(query);
	params.set(
		NEXT_ACTION_SEALED_PARAM,
		seal(JSON.stringify(toWire(captured)), name)
	);

	return nextAction(`${route}?${params.toString()}`);
}

/* ---- The form route. */

/* A field as the browser sent it. Elysia parses a field that reads as
 * JSON, so an object goes back to its JSON text. */
const formValueOf = (value: unknown) => {
	if (value instanceof Blob) return value;

	return typeof value === 'object' && value !== null
		? JSON.stringify(value)
		: String(value);
};

const formDataOf = (body: unknown) => {
	const form = new FormData();
	if (!isRecord(body)) return form;
	for (const [name, value] of Object.entries(body))
		for (const item of Array.isArray(value) ? value : [value])
			form.append(name, formValueOf(item));

	return form;
};

const boundArgsOf = (query: Record<string, string | undefined>) => {
	const encoded = query[NEXT_ACTION_BOUND_PARAM];
	if (!encoded) return [];
	const bound = fromWire(JSON.parse(encoded));

	return Array.isArray(bound) ? bound : [];
};

/* React's fields on a form it rendered for an action ($$FORM_ACTION):
 * `$ACTION_KEY` names the useActionState hook. Next keeps them from the
 * action; so does this. */
const REACT_FIELD_PREFIX = '$ACTION_';
const REACT_KEY_FIELD = '$ACTION_KEY';

const withoutReactFields = (body: unknown) =>
	isRecord(body)
		? Object.fromEntries(
				Object.entries(body).filter(
					([name]) => !name.startsWith(REACT_FIELD_PREFIX)
				)
			)
		: body;

const runFormAction = async (
	action: (...args: never[]) => unknown,
	route: { captured: readonly unknown[]; path: string },
	body: unknown,
	query: Record<string, string | undefined>,
	set: ResponseSet
) => {
	try {
		const bound = boundArgsOf(query);
		const { result } = await runAction(
			action,
			[...route.captured, ...bound, formDataOf(withoutReactFields(body))],
			set
		);
		const key = isRecord(body) ? body[REACT_KEY_FIELD] : undefined;

		/* Posted without JavaScript from a useActionState form: the page
		 * it goes back to renders the hook with this result
		 * (utils/reactFormState.ts). */
		return typeof key === 'string'
			? {
					// The bound count leaves out the state useActionState bound.
					[REACT_FORM_STATE_KEY]: [
						result ?? null,
						key,
						route.path,
						Math.max(0, bound.length - 1)
					],
					result: result ?? null
				}
			: /* The result, as a form binding given the action reads it
				 * (`useFormAction(action)`: formBindingTarget). */
				toWire(result);
	} catch (error) {
		if (!(error instanceof NextNavigationSignal)) throw error;
		if (error.kind === 'not-found') throw new NotFound();

		return { [REDIRECT_KEY]: error.location ?? '/' };
	}
};

const redirectOf = (data: unknown) => {
	if (!isRecord(data)) return undefined;
	const location = data[REDIRECT_KEY];

	return typeof location === 'string' ? location : undefined;
};

/* ---- The call route. */

/* A binary argument back from the multipart body: a Blob at its index,
 * a FormData's entries under `<index>:`. */
const binaryOf: (body: Record<string, unknown>) => Resolve =
	(body) => (index, kind) => {
		if (kind === 'Blob') return body[String(index)];
		const prefix = `${index}:`;

		return formDataOf(
			Object.fromEntries(
				Object.entries(body)
					.filter(([name]) => name.startsWith(prefix))
					.map(([name, value]) => [name.slice(prefix.length), value])
			)
		);
	};

/* The body as Elysia parsed it: `{ args }` from JSON, or the multipart
 * fields, the arguments under `__nextArgs` and their binary values beside
 * them (actionValues.ts). */
const callArgsOf = (body: unknown) => {
	if (!isRecord(body)) return [];
	// Elysia has usually parsed the multipart field's JSON already.
	const field = body[NEXT_ACTION_ARGS_FIELD];
	const parsed: unknown =
		typeof field === 'string' ? JSON.parse(field) : field;
	const args =
		field === undefined
			? fromWire(body.args)
			: fromWire(parsed, binaryOf(body));

	return Array.isArray(args) ? args : [];
};

const failedAnswer = (error: unknown) => {
	console.error('[next] server action failed:', error);
	// Next hides an action's error in production; so does this.
	const answer: NextActionAnswer = {
		message:
			isProductionRuntime() || !(error instanceof Error)
				? 'The server action failed.'
				: error.message,
		status: 'error'
	};

	return answer;
};

const signalAnswer = (signal: NextNavigationSignal) => {
	const answer: NextActionAnswer =
		signal.kind === 'not-found'
			? { status: 'not-found' }
			: { location: signal.location ?? '/', status: 'redirect' };

	return answer;
};

const callAction = async (
	action: (...args: never[]) => unknown,
	captured: readonly unknown[],
	body: unknown,
	set: ResponseSet
) => {
	try {
		const { result, revalidated } = await runAction(
			action,
			[...captured, ...callArgsOf(body)],
			set
		);
		const answer: NextActionAnswer = {
			refresh: revalidated,
			result: toWire(result),
			status: 'ok'
		};

		return answer;
	} catch (error) {
		return error instanceof NextNavigationSignal
			? signalAnswer(error)
			: failedAnswer(error);
	}
};

const isAction = (value: unknown): value is (...args: never[]) => unknown =>
	typeof value === 'function';

/** The routes of every function each `'use server'` module exports, by
 *  the module's id in the route path. */
export const nextServerActions = (
	modules: Record<string, Record<string, unknown>>
) => {
	// The request context: next/headers reads the request through it.
	const app = new Elysia({ name: 'absolutejs-next-server-actions' })
		.use(absoluteRequestContext)
		.use(formActionMacro());
	for (const [id, exports] of Object.entries(modules))
		for (const [name, action] of Object.entries(exports).filter(
			(entry): entry is [string, (...args: never[]) => unknown] =>
				isAction(entry[1])
		)) {
			const path = `${NEXT_ACTION_ROUTE_PREFIX}/${id}/${name}`;
			app.post(
				path,
				{
					form: {
						body: t.Object({}, { additionalProperties: true }),
						redirect: redirectOf
					}
				},
				({ body, query, set }) =>
					runFormAction(
						action,
						{ captured: capturedOf(query, `${id}/${name}`), path },
						body,
						query,
						set
					)
			);
			app.post(`${path}/call`, ({ body, query, request, set }) => {
				if (!isCrossOriginRequest(request))
					return callAction(
						action,
						capturedOf(query, `${id}/${name}`),
						body,
						set
					);
				set.status = HTTP_FORBIDDEN;

				return failedAnswer('a cross-origin call');
			});
		}

	return app;
};
