import { HTML_CONTENT_TYPE } from '../../constants';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { readCspNonce } from '../../utils/cspNonceRef';
import { isProductionRuntime } from '../../utils/runtimeMode';
import { getCurrentAbsoluteRequest } from '../../core/requestContext';
import {
	streamingPageHeaders,
	withPageCacheHeaders
} from '../../core/pageResponseCache';
import {
	type StreamingSlotEnhancerOptions,
	withRegisteredStreamingSlots
} from '../../core/responseEnhancers';
import {
	captureStreamingSlotWarningCallsite,
	runWithStreamingSlotWarningScope
} from '../../core/streamingSlotWarningScope';
import { getCurrentRouteRegistrationCallsite } from '../../core/devRouteRegistrationCallsite';
import { ssrErrorPage } from '../../utils/ssrErrorPage';
import { BROWSER_TRANSLATION_BASELINE_SCRIPT } from '../../core/browserTranslation';
import { renderConventionError } from '../../utils/resolveConvention';
import { registerReactServerConventionRenderer } from '../../utils/reactServerConventionRef';
import {
	REACT_SERVER_FORM_STATE_GLOBAL,
	REACT_SERVER_FORM_STATE_KEY,
	REACT_SERVER_FORM_STATE_PAGE_KEY,
	REACT_SERVER_RUNTIME_FILE,
	type ReactServerRuntimeFile
} from './constants';
import { takeFormState } from './formStateRef';
import { injectFlightPayload } from './flightPayload';
import {
	type ReactServerNodeRenderer,
	runWithReactServerNodeRenderer
} from './nodeRendererRef';

type ReactServerPageBaseInput = StreamingSlotEnhancerOptions & {
	/** Buffer the response so it can carry a content-hash `ETag`. */
	bufferStreamForEtag?: boolean;
	/** Collect streaming slots rendered by the page. On by default; set
	 *  `false` to turn it off (slots then keep their fallback). */
	collectStreamingSlots?: boolean;
	/** `asset(manifest, '<Page>RSC')`: the page's react-server bundle. */
	page: string;
	request?: Request;
};

export type ReactServerPageRequestInput<
	Props extends Record<string, unknown> = Record<never, never>
> = ReactServerPageBaseInput &
	(keyof Props extends never
		? { props?: NoInfer<Props> }
		: { props: NoInfer<Props> });

type RenderInput = ReactServerPageBaseInput & {
	props?: Record<string, unknown>;
};

type FlightRenderOptions = {
	debugChannel?: { writable: WritableStream<Uint8Array> };
	filterStackFrame?: (url: string, functionName: string) => boolean;
	onError: (error: unknown) => void;
};
type ReactServerPageModule = {
	Page: unknown;
	clientManifest: Record<string, unknown>;
	createElement: (type: unknown, props?: unknown) => unknown;
	/** Set by bundles built with React's development Flight server. Absent
	 *  from bundles built before the dev payload was stripped. */
	developmentFlight?: boolean;
	renderToReadableStream: (
		model: unknown,
		manifest: Record<string, unknown>,
		options: FlightRenderOptions
	) => ReadableStream<Uint8Array>;
};
type HtmlRenderOptions = {
	bootstrapModules: string[];
	bootstrapScriptContent: string;
	nonce: string | undefined;
	onError: (error: unknown) => void;
	/** The Flight root carries a form state (formStateRef.ts). */
	withFormState?: boolean;
};
type ReactServerRendererModule = {
	renderHtml: (
		flight: ReadableStream<Uint8Array>,
		options: HtmlRenderOptions,
		debug?: ReadableStream<Uint8Array>
	) => Promise<ReadableStream<Uint8Array>>;
	/** Absent from renderers built before SuspenseSlot rendered in RSC. */
	renderStaticHtml?: (flight: ReadableStream<Uint8Array>) => Promise<string>;
};
type ReactServerRuntime = {
	client: string;
	ssr: string;
	/** The stylesheet URLs this page links, in order. */
	styles: string[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

const isPageModule = (value: unknown): value is ReactServerPageModule =>
	isRecord(value) &&
	typeof value.Page === 'function' &&
	isRecord(value.clientManifest) &&
	typeof value.createElement === 'function' &&
	typeof value.renderToReadableStream === 'function';

const isRendererModule = (value: unknown): value is ReactServerRendererModule =>
	isRecord(value) && typeof value.renderHtml === 'function';

const isStringList = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((entry) => typeof entry === 'string');

const isStyleMap = (value: unknown): value is Record<string, string[]> =>
	isRecord(value) && Object.values(value).every(isStringList);

const isRuntime = (value: unknown): value is ReactServerRuntimeFile =>
	isRecord(value) &&
	typeof value.client === 'string' &&
	typeof value.ssr === 'string' &&
	(value.styles === undefined || isStyleMap(value.styles));

const runtimeCache = new Map<string, Promise<ReactServerRuntime>>();

const loadRuntime = async (pagePath: string) => {
	const runtimeDir = dirname(pagePath);
	const parsed: unknown = JSON.parse(
		await readFile(join(runtimeDir, REACT_SERVER_RUNTIME_FILE), 'utf8')
	);
	if (!isRuntime(parsed)) {
		throw new Error(
			`Invalid ${REACT_SERVER_RUNTIME_FILE} in ${runtimeDir}`
		);
	}

	const runtime: ReactServerRuntime = {
		client: parsed.client,
		ssr: join(runtimeDir, parsed.ssr),
		styles: parsed.styles?.[basename(pagePath)] ?? []
	};

	return runtime;
};

/* Production builds never change under a running server; dev rebuilds
 * rewrite the runtime file whenever a client component changes, so it is
 * read per request there. */
const readRuntime = (pagePath: string) => {
	if (!isProductionRuntime()) return loadRuntime(pagePath);
	const cached = runtimeCache.get(pagePath);
	if (cached) return cached;
	const loading = loadRuntime(pagePath);
	runtimeCache.set(pagePath, loading);
	loading.catch(() => runtimeCache.delete(pagePath));

	return loading;
};

const loadPageModule = async (pagePath: string) => {
	const loaded: unknown = await import(pagePath);
	if (!isPageModule(loaded)) {
		throw new Error(
			`${pagePath} is not a React Server Components page bundle. ` +
				'Pass asset(manifest, "<Page>RSC") and give the page a default export.'
		);
	}

	return loaded;
};

const loadRenderer = async (rendererPath: string) => {
	const loaded: unknown = await import(rendererPath);
	if (!isRendererModule(loaded)) {
		throw new Error(
			`${rendererPath} is not a React Server Components renderer.`
		);
	}

	return loaded;
};

/* The stylesheets the page's server and client components import, as
 * React 19 stylesheet resources beside the page: React puts them in the
 * document's `<head>`, ahead of the content, and holds back revealing
 * streamed content until they have loaded, so nothing paints unstyled.
 * They are part of the Flight root, so the browser renders the same links
 * and hydration matches. */
const withStylesheets = (
	pageModule: ReactServerPageModule,
	styles: string[],
	props: Record<string, unknown>
) => {
	if (styles.length === 0)
		return pageModule.createElement(pageModule.Page, props);
	const links = styles.map((href) =>
		pageModule.createElement('link', {
			href,
			key: href,
			precedence: 'default',
			rel: 'stylesheet'
		})
	);

	return [
		...links,
		pageModule.createElement(pageModule.Page, { ...props, key: 'page' })
	];
};

const logRenderError = (error: unknown) => {
	console.error('[SSR] React Server Components error:', error);
};

/* What a SuspenseSlot rendered by this page uses to turn its resolved node
 * into HTML (see nodeRendererRef): the node goes through the page's own
 * Flight server and the build's SSR renderer. */
const createNodeRenderer = (
	pageModule: ReactServerPageModule,
	renderer: ReactServerRendererModule
) => {
	const { renderStaticHtml } = renderer;
	if (!renderStaticHtml) return undefined;
	const render: ReactServerNodeRenderer = (node) =>
		renderStaticHtml(
			pageModule.renderToReadableStream(node, pageModule.clientManifest, {
				onError: logRenderError
			})
		);

	return render;
};

/* React's development Flight server writes debug info into the payload:
 * per server component its name, owner, timing, props (a function prop as
 * `$E` plus its source) and stack frames with absolute source paths. The
 * payload is inlined into the page, so that would hand the browser the
 * project's file paths and server function source.
 *
 * Given a debug channel, React writes all of that to a second stream
 * instead and leaves only references to it in the payload, which the
 * Flight client skips when it has no debug channel of its own. That stream
 * goes to the SSR renderer (server-rendered errors keep their server
 * component owners) and never reaches the browser. Error rows (`E`) stay in
 * the payload, so stack frames are dropped: the browser gets a server
 * error's message, and the terminal logs the full error via onError. */
const dropAllStackFrames = () => false;

const createDevelopmentDebugChannel = (pageModule: ReactServerPageModule) => {
	if (pageModule.developmentFlight !== true) return undefined;

	return new TransformStream<Uint8Array, Uint8Array>();
};

const createRendererStorage = () =>
	new AsyncLocalStorage<ReactServerNodeRenderer>();

type RenderOptions = {
	/** Answer a failed render with the `error` convention of the file
	 *  route being served, when it has one. Off for rendering a
	 *  convention itself, which would otherwise answer its own failure
	 *  with itself. */
	conventionFallback: boolean;
	status?: number;
};

const renderReactServerPage = async (
	input: RenderInput,
	options: RenderOptions
) => {
	const request = input.request ?? getCurrentAbsoluteRequest();
	if (input.page === '') {
		throw new Error(
			'React Server Components page bundle not found in manifest. ' +
				'Is reactServerComponentsDirectory set in absolute.config.ts?'
		);
	}

	try {
		// Slot collection is on unless the handler opts out with `false`:
		// installing the collector costs nothing when no slot registers.
		const collectStreamingSlots = input.collectStreamingSlots !== false;
		const handlerCallsite = collectStreamingSlots
			? undefined
			: (getCurrentRouteRegistrationCallsite() ??
				captureStreamingSlotWarningCallsite());
		// Set when this render follows a form posted without JavaScript:
		// the page goes in the Flight root with the action's form state,
		// for useActionState.
		const formState = takeFormState(request);
		const renderPageResponse = async () => {
			const [pageModule, runtime] = await Promise.all([
				loadPageModule(input.page),
				readRuntime(input.page)
			]);
			const renderer = await loadRenderer(runtime.ssr);
			const nonce = readCspNonce();
			const debugChannel = createDevelopmentDebugChannel(pageModule);
			const page = withStylesheets(
				pageModule,
				runtime.styles,
				input.props ?? {}
			);
			const model = formState
				? {
						[REACT_SERVER_FORM_STATE_KEY]: formState,
						[REACT_SERVER_FORM_STATE_PAGE_KEY]: page
					}
				: page;
			const renderFlight = () =>
				pageModule.renderToReadableStream(
					model,
					pageModule.clientManifest,
					debugChannel
						? {
								debugChannel: {
									writable: debugChannel.writable
								},
								filterStackFrame: dropAllStackFrames,
								onError: logRenderError
							}
						: { onError: logRenderError }
				);
			const nodeRenderer = createNodeRenderer(pageModule, renderer);
			const flight = nodeRenderer
				? runWithReactServerNodeRenderer(
						nodeRenderer,
						createRendererStorage,
						renderFlight
					)
				: renderFlight();
			const [forHtml, forPayload] = flight.tee();
			const html = await renderer.renderHtml(
				forHtml,
				{
					bootstrapModules: [runtime.client],
					// Streamed slots wait for hydration (released by the
					// client entry), as on Svelte and Vue pages.
					bootstrapScriptContent: `${BROWSER_TRANSLATION_BASELINE_SCRIPT}window.__ABS_SLOT_HYDRATION_PENDING__=true;${formState ? `self.${REACT_SERVER_FORM_STATE_GLOBAL}=true;` : ''}`,
					nonce,
					onError: logRenderError,
					withFormState: formState !== undefined
				},
				debugChannel?.readable
			);

			return new Response(injectFlightPayload(html, forPayload, nonce), {
				headers: streamingPageHeaders(),
				...(options.status === undefined
					? {}
					: { status: options.status })
			});
		};

		const pageResponse = await runWithStreamingSlotWarningScope(
			() =>
				collectStreamingSlots
					? withRegisteredStreamingSlots(renderPageResponse, input)
					: renderPageResponse(),
			{ explicitlyDisabled: !collectStreamingSlots, handlerCallsite }
		);

		return withPageCacheHeaders(pageResponse, request, {
			bufferStreamForEtag: input.bufferStreamForEtag
		});
	} catch (error) {
		logRenderError(error);
		/* Only an error in the shell gets here — a page or layout that
		 * throws before anything is written, which is what an async page
		 * that fails to load its data does. The nearest `error` in its
		 * route folder answers it, or else the app's `error.html`. */
		const conventionResponse = options.conventionFallback
			? await renderConventionError('react-server', '', error)
			: null;
		if (conventionResponse)
			return withPageCacheHeaders(conventionResponse, request);

		return withPageCacheHeaders(
			new Response(ssrErrorPage('react', error), {
				headers: { 'Content-Type': HTML_CONTENT_TYPE },
				status: 500
			}),
			request
		);
	}
};

export const handleReactServerPageRequest = async <
	Props extends Record<string, unknown> = Record<never, never>
>(
	input: ReactServerPageRequestInput<Props>
) => {
	const { props, ...rest } = input;

	return renderReactServerPage(
		{ ...rest, props },
		{ conventionFallback: true }
	);
};

/* A route folder's `error` or `not-found`: a react-server bundle like a
 * page, answered with its own status. */
registerReactServerConventionRenderer(({ page, props, status }) =>
	renderReactServerPage(
		{ page, props },
		{ conventionFallback: false, status }
	)
);
