import { Elysia } from 'elysia';
import { reportServerError } from '../../core/errorReporter';
import { requestOrigin } from '../../utils/requestOrigin';
import { ssrErrorPage } from '../../utils/ssrErrorPage';
import {
	holdFormState,
	REACT_SERVER_FORM_STATE_HEADER,
	type ReactFormState,
	releaseFormState
} from './formStateRef';
import {
	REACT_SERVER_ACTION_PATH,
	REACT_SERVER_ACTIONS_MANIFEST_KEY
} from './constants';

/* Where a React server action runs (Phase 2 of
 * docs/REACT_SERVER_COMPONENTS_PLAN.md).
 *
 * The browser posts an action's id in `x-absolute-action` and its
 * arguments, encoded by React, as the body. The answer is the action's
 * result as Flight, from the same React the pages are rendered with
 * (the actions bundle, reactServerActions.ts).
 *
 * An exported action is a public endpoint: anyone who loads a page that
 * uses it has its id. So what this checks is that the request came from a
 * page of this site, and the action itself must check its arguments and
 * who is asking, as an API route would.
 *
 *   - Same origin. `Origin` must be this site's; without it,
 *     `Sec-Fetch-Site` must say `same-origin`. A request with neither is
 *     refused: every current browser sends one on a POST, and server-side
 *     code calls an action by importing it, not over HTTP.
 *   - A body React encodes: `text/plain` or `multipart/form-data`.
 *   - An id the build registered. An unknown one is a 404 the browser
 *     reads as "this action no longer exists", which after a deploy means
 *     the page is older than the server.
 *
 * Passing one action as an argument to another is not supported yet; it
 * is refused with that said, rather than failing inside React's
 * decoder.
 *
 * A form whose action is a server action also works without JavaScript.
 * React renders it as a POST to the page's own address with the action's
 * id in a hidden field (`$ACTION_ID_…`, or `$ACTION_REF_…` with bound
 * arguments). Such a POST, to any address, runs its action under the same
 * rules, and the page is then rendered by sending the request through the
 * server again as a GET, with the action's form state for
 * `useActionState` (formStateRef.ts). Any other POST is left alone. */

/* The FormData a Request reads, which is Bun's and not the DOM's. */
type RequestFormData = Awaited<ReturnType<Request['formData']>>;

type ActionsModule = {
	actions: Record<string, unknown>;
	clientManifest: Record<string, unknown>;
	decodeReply: (
		body: string | FormData | RequestFormData,
		serverManifest: Record<string, unknown>
	) => PromiseLike<unknown>;
	renderToReadableStream: (
		value: unknown,
		clientManifest: Record<string, unknown>,
		options: { onError: (error: unknown) => string | undefined }
	) => ReadableStream<Uint8Array>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

const isActionsModule = (value: unknown): value is ActionsModule =>
	isRecord(value) &&
	isRecord(value.actions) &&
	isRecord(value.clientManifest) &&
	typeof value.decodeReply === 'function' &&
	typeof value.renderToReadableStream === 'function';

const ACTION_HEADER = 'x-absolute-action';
const ACTION_FIELD_PREFIX = '$ACTION_';
const ACTION_ID_FIELD = '$ACTION_ID_';
const ACTION_REF_FIELD = '$ACTION_REF_';
const ACTION_KEY_FIELD = '$ACTION_KEY';
const MULTIPART_RE = /^multipart\/form-data(?:;|$)/i;
const SERVER_ERROR = 500;
const FORBIDDEN = 403;
const NOT_FOUND = 404;
const BAD_REQUEST = 400;
const UNSUPPORTED_MEDIA_TYPE = 415;
const ACCEPTED_TYPE_RE = /^(?:text\/plain|multipart\/form-data)(?:;|$)/i;

const refuse = (
	status: number,
	message: string,
	headers: Record<string, string> = {}
) =>
	new Response(message, {
		headers: {
			'cache-control': 'no-store',
			'content-type': 'text/plain; charset=utf-8',
			...headers
		},
		status
	});

/** Why a request is not from a page of this site, or nothing when it
 *  is. */
export const crossOriginReason = (request: Request) => {
	const origin = request.headers.get('origin');
	if (origin !== null)
		return origin === requestOrigin(request)
			? undefined
			: `Origin ${origin} is not this site.`;
	const site = request.headers.get('sec-fetch-site');
	if (site === 'same-origin') return undefined;
	if (site !== null) return `Sec-Fetch-Site is ${site}, not same-origin.`;

	return 'The request has neither an Origin nor a Sec-Fetch-Site header, so it cannot be told to come from this site. A browser sends one; from a script, send Origin set to this site’s address.';
};

class ServerReferenceArgument extends Error {}

/* What decodeReply asks for when an argument is itself a server action:
 * not supported yet, and said so. */
const noServerReferences = new Proxy(
	{},
	{
		get: () => {
			throw new ServerReferenceArgument(
				'Passing a server action as an argument to another is not supported yet.'
			);
		}
	}
);

const loaded = new Map<string, Promise<ActionsModule>>();

const loadActions = (path: string) => {
	const cached = loaded.get(path);
	if (cached) return cached;
	const loading = import(path).then((module: unknown) => {
		if (!isActionsModule(module))
			throw new Error(`${path} is not a server actions bundle.`);

		return module;
	});
	loaded.set(path, loading);
	loading.catch(() => loaded.delete(path));

	return loading;
};

const decodeArguments = async (request: Request, module: ActionsModule) => {
	const type = request.headers.get('content-type') ?? '';
	const body = type.toLowerCase().startsWith('multipart/form-data')
		? await request.formData()
		: await request.text();
	const decoded = await module.decodeReply(body, noServerReferences);

	return Array.isArray(decoded) ? decoded : [decoded];
};

const actionById = (module: ActionsModule, id: string) => {
	const action = Object.hasOwn(module.actions, id)
		? module.actions[id]
		: undefined;

	return typeof action === 'function' ? action : undefined;
};

const missingAction = () =>
	refuse(NOT_FOUND, 'This server action does not exist.', {
		'x-absolute-action-missing': '1'
	});

const reportActionError = (error: unknown) => {
	console.error('[server action]', error);
	reportServerError({ error, framework: 'react', kind: 'action' });
};

const run = async (request: Request, id: string, module: ActionsModule) => {
	const action = actionById(module, id);
	if (!action) return missingAction();
	let args: unknown[];
	try {
		args = await decodeArguments(request, module);
	} catch (error) {
		return refuse(
			BAD_REQUEST,
			error instanceof ServerReferenceArgument
				? error.message
				: 'The action’s arguments could not be read.'
		);
	}
	// A promise, so a throw is the caller's rejection, sent as Flight.
	const result = Promise.resolve().then(() =>
		Reflect.apply(action, undefined, args)
	);

	return new Response(
		module.renderToReadableStream(result, module.clientManifest, {
			onError: (error) => {
				reportActionError(error);

				return undefined;
			}
		}),
		{
			headers: {
				'cache-control': 'no-store',
				'content-type': 'text/x-component'
			}
		}
	);
};

type Dispatch = (request: Request) => Promise<Response> | Response;

/* A form submitted without JavaScript is a page navigation: a POST the
 * browser will show the answer to. Only those are read, through a copy, so
 * any other POST (an upload to an API route, say) reaches its route as it
 * came. */
const isFormNavigation = (request: Request) => {
	if (request.method !== 'POST') return false;
	if (!MULTIPART_RE.test(request.headers.get('content-type') ?? ''))
		return false;
	const mode = request.headers.get('sec-fetch-mode');

	return mode === null || mode === 'navigate';
};

const actionFieldOf = (body: FormData) => {
	let field: string | undefined;
	for (const key of body.keys())
		if (key.startsWith(ACTION_ID_FIELD) || key.startsWith(ACTION_REF_FIELD))
			field = key;

	return field;
};

/* `$ACTION_REF_<prefix>`: the action's id and bound arguments, encoded the
 * way React encodes an action's arguments, in fields named
 * `$ACTION_<prefix>:<n>`. */
const decodeBound = async (
	body: FormData,
	prefix: string,
	module: ActionsModule
) => {
	const fields = new FormData();
	for (const [key, value] of body.entries())
		if (key.startsWith(prefix))
			fields.append(key.slice(prefix.length), value);
	const decoded: unknown = await module.decodeReply(
		fields,
		noServerReferences
	);
	if (!isRecord(decoded) || typeof decoded.id !== 'string')
		throw new Error('Unreadable bound action.');
	const bound: unknown = await decoded.bound;

	return { bound: Array.isArray(bound) ? bound : [], id: decoded.id };
};

/* What decodeAction and decodeFormState in React's Flight server do, here
 * because they find actions through a global module loader that this
 * process's server render already uses for client components. */
const formSubmission = async (
	body: FormData,
	field: string,
	module: ActionsModule
) => {
	const fields = new FormData();
	for (const [key, value] of body.entries())
		if (!key.startsWith(ACTION_FIELD_PREFIX)) fields.append(key, value);
	if (field.startsWith(ACTION_ID_FIELD)) {
		const id = field.slice(ACTION_ID_FIELD.length);

		return { action: actionById(module, id), bound: [], fields, id };
	}
	const prefix = `${ACTION_FIELD_PREFIX}${field.slice(ACTION_REF_FIELD.length)}:`;
	const { bound, id } = await decodeBound(body, prefix, module);

	return { action: actionById(module, id), bound, fields, id };
};

type FormSubmission = { bound: unknown[]; id: string };

const formStateOf = (
	body: FormData,
	field: string,
	submission: FormSubmission,
	result: unknown
) => {
	const keyPath = body.get(ACTION_KEY_FIELD);
	if (typeof keyPath !== 'string' || !field.startsWith(ACTION_REF_FIELD))
		return undefined;
	const formState: ReactFormState = [
		result,
		keyPath,
		submission.id,
		submission.bound.length - 1
	];

	return formState;
};

/* The page, rendered for the GET the form's POST becomes. A response to a
 * POST, with one visitor's result in it: never stored. */
const renderAfterAction = async (
	request: Request,
	dispatch: Dispatch,
	formState: ReactFormState | undefined
) => {
	const headers = new Headers(request.headers);
	headers.delete('content-type');
	headers.delete('content-length');
	const key = formState ? holdFormState(formState) : undefined;
	if (key) headers.set(REACT_SERVER_FORM_STATE_HEADER, key);
	try {
		const page = await dispatch(
			new Request(request.url, { headers, method: 'GET' })
		);
		const response = new Response(page.body, page);
		response.headers.set('cache-control', 'no-store');

		return response;
	} finally {
		if (key) releaseFormState(key);
	}
};

const runFormAction = async (
	request: Request,
	body: FormData,
	field: string,
	module: ActionsModule,
	dispatch: Dispatch
) => {
	let submission: Awaited<ReturnType<typeof formSubmission>>;
	try {
		submission = await formSubmission(body, field, module);
	} catch (error) {
		return refuse(
			BAD_REQUEST,
			error instanceof ServerReferenceArgument
				? error.message
				: 'The form’s action could not be read.'
		);
	}
	const { action } = submission;
	if (!action) return missingAction();
	let result: unknown;
	try {
		result = await Reflect.apply(action, undefined, [
			...submission.bound,
			submission.fields
		]);
	} catch (error) {
		reportActionError(error);

		return new Response(ssrErrorPage('react', error), {
			headers: {
				'cache-control': 'no-store',
				'content-type': 'text/html; charset=utf-8'
			},
			status: SERVER_ERROR
		});
	}

	return renderAfterAction(
		request,
		dispatch,
		formStateOf(body, field, submission, result)
	);
};

const handleFormPost = async (
	request: Request,
	manifest: () => Record<string, string>,
	dispatch: Dispatch | undefined
) => {
	// The request's own FormData type cannot be iterated; the instance
	// is the global one, which can.
	const parsed: unknown = await request
		.clone()
		.formData()
		.catch(() => undefined);
	const body = parsed instanceof FormData ? parsed : undefined;
	const field = body && actionFieldOf(body);
	if (!body || !field) return undefined;
	const crossOrigin = crossOriginReason(request);
	if (crossOrigin) return refuse(FORBIDDEN, crossOrigin);
	const path = manifest()[REACT_SERVER_ACTIONS_MANIFEST_KEY];
	if (!path) return missingAction();
	if (!dispatch)
		return refuse(
			SERVER_ERROR,
			'There is no server to render the page with after the action.'
		);

	return runFormAction(
		request,
		body,
		field,
		await loadActions(path),
		dispatch
	);
};

/** Answers `POST /__absolute/action`, and a form posted without
 *  JavaScript to any page. `manifest` is read on each request, so a
 *  development rebuild's new bundle is the one used. */
export const reactServerActions = (manifest: () => Record<string, string>) =>
	new Elysia({ name: 'absolutejs-react-server-actions' }).onRequest(
		({ request, server }) => {
			if (request.method !== 'POST') return undefined;
			if (new URL(request.url).pathname !== REACT_SERVER_ACTION_PATH)
				return isFormNavigation(request)
					? handleFormPost(
							request,
							manifest,
							server ? (next) => server.fetch(next) : undefined
						)
					: undefined;
			const crossOrigin = crossOriginReason(request);
			if (crossOrigin) return refuse(FORBIDDEN, crossOrigin);
			const type = request.headers.get('content-type') ?? '';
			if (!ACCEPTED_TYPE_RE.test(type))
				return refuse(
					UNSUPPORTED_MEDIA_TYPE,
					'A server action’s body is text/plain or multipart/form-data, as React encodes it.'
				);
			const id = request.headers.get(ACTION_HEADER);
			if (!id) return refuse(BAD_REQUEST, `No ${ACTION_HEADER} header.`);
			const path = manifest()[REACT_SERVER_ACTIONS_MANIFEST_KEY];
			if (!path) return missingAction();

			return loadActions(path).then((module) => run(request, id, module));
		}
	);
