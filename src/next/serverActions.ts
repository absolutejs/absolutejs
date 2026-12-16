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
import { Elysia, NotFound, t } from 'elysia';
import { formActionMacro, isCrossOriginRequest } from '../core/formActions';
import { isProductionRuntime } from '../utils/runtimeMode';
import {
	NEXT_ACTION_ARGS_FIELD,
	NEXT_ACTION_BOUND_PARAM,
	NEXT_ACTION_FORM_ARG,
	NEXT_ACTION_ROUTE_PREFIX,
	NEXT_ACTION_SCOPE,
	type NextActionAnswer
} from './actionProtocol';
import { NextNavigationSignal } from './navigation';

const HTTP_FORBIDDEN = 403;
const REDIRECT_KEY = '__nextRedirect';

type ActionScope = { revalidated: boolean };

const actionScope = new AsyncLocalStorage<ActionScope>();
Reflect.set(globalThis, NEXT_ACTION_SCOPE, () => {
	const scope = actionScope.getStore();
	if (scope) scope.revalidated = true;
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

const runAction = async (
	action: (...args: never[]) => unknown,
	args: readonly unknown[]
) => {
	const scope: ActionScope = { revalidated: false };
	const result: unknown = await actionScope.run(scope, () =>
		Reflect.apply(action, undefined, args)
	);

	return { result, revalidated: scope.revalidated };
};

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
	const bound: unknown = JSON.parse(encoded);

	return Array.isArray(bound) ? bound : [];
};

const runFormAction = async (
	action: (...args: never[]) => unknown,
	body: unknown,
	query: Record<string, string | undefined>
) => {
	try {
		const { result } = await runAction(action, [
			...boundArgsOf(query),
			formDataOf(body)
		]);

		return { result: result ?? null };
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

const formArgOf = (body: Record<string, unknown>, index: number) => {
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
 * fields, where FormData arguments are `{ __nextForm: index }`. */
const callArgsOf = (body: unknown) => {
	if (!isRecord(body)) return [];
	if (Array.isArray(body.args)) return body.args;
	// Elysia has usually parsed the field's JSON already.
	const field = body[NEXT_ACTION_ARGS_FIELD];
	const encoded: unknown =
		typeof field === 'string' ? JSON.parse(field) : field;
	if (!Array.isArray(encoded)) return [];

	return encoded.map((arg) => {
		const index = isRecord(arg) ? arg[NEXT_ACTION_FORM_ARG] : undefined;

		return typeof index === 'number' ? formArgOf(body, index) : arg;
	});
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
	body: unknown
) => {
	try {
		const { result, revalidated } = await runAction(
			action,
			callArgsOf(body)
		);
		const answer: NextActionAnswer = {
			refresh: revalidated,
			result: result ?? null,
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
	const app = new Elysia({ name: 'absolutejs-next-server-actions' }).use(
		formActionMacro()
	);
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
				({ body, query }) => runFormAction(action, body, query)
			);
			app.post(`${path}/call`, ({ body, request, set }) => {
				if (!isCrossOriginRequest(request))
					return callAction(action, body);
				set.status = HTTP_FORBIDDEN;

				return failedAnswer('a cross-origin call');
			});
		}

	return app;
};
