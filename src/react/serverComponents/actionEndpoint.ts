import { Elysia } from 'elysia';
import { reportServerError } from '../../core/errorReporter';
import { requestOrigin } from '../../utils/requestOrigin';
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
 * decoder. */

/* The FormData a Request reads, which is Bun's and not the DOM's. */
type RequestFormData = Awaited<ReturnType<Request['formData']>>;

type ActionsModule = {
	actions: Record<string, unknown>;
	clientManifest: Record<string, unknown>;
	decodeReply: (
		body: string | RequestFormData,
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

const run = async (request: Request, id: string, module: ActionsModule) => {
	const action = Object.hasOwn(module.actions, id)
		? module.actions[id]
		: undefined;
	if (typeof action !== 'function')
		return refuse(NOT_FOUND, 'This server action does not exist.', {
			'x-absolute-action-missing': '1'
		});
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
				console.error('[server action]', error);
				reportServerError({
					error,
					framework: 'react',
					kind: 'action'
				});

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

/** Answers `POST /__absolute/action`. `manifest` is read on each request,
 *  so a development rebuild's new bundle is the one used. */
export const reactServerActions = (manifest: () => Record<string, string>) =>
	new Elysia({ name: 'absolutejs-react-server-actions' }).onRequest(
		({ request }) => {
			if (request.method !== 'POST') return undefined;
			if (new URL(request.url).pathname !== REACT_SERVER_ACTION_PATH)
				return undefined;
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
			if (!path)
				return refuse(NOT_FOUND, 'This app has no server actions.', {
					'x-absolute-action-missing': '1'
				});

			return loadActions(path).then((module) => run(request, id, module));
		}
	);
