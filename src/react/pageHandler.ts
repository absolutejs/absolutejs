import { guardProbeAnswer } from '../core/guardProbe';
import {
	currentReactFormState,
	reactFormStateScript
} from '../utils/reactFormState';
import { answerPageSignal, pageSignalOf } from '../core/pageSignal';
import {
	basePathHeadTags,
	getBasePath,
	insertAfterHeadOpen,
	withBasePath
} from '../utils/basePath';
import { HTML_CONTENT_TYPE } from '../constants';
import { markPageHydrates } from '../utils/scriptHydrationRef';
import { requestRenderUrl } from '../utils/requestRenderUrl';
import { nonceAttr, readCspNonce } from '../utils/cspNonceRef';
import { currentPageStatus } from '../utils/pageStatusRef';
import { serializeInitialProps } from '../utils/initialProps';
import { isProductionRuntime } from '../utils/runtimeMode';
import { serverOnlyPageHead } from '../core/serverOnlyPageHmr';
import type { ComponentType as ReactComponent } from 'react';
import { injectIslandPageContextStream } from '../core/islandPageContext';
import { getCurrentRouteRegistrationCallsite } from '../core/devRouteRegistrationCallsite';
import {
	devBuildErrorResponse,
	getCurrentAbsoluteRequest,
	resolveDeferredPageAssets,
	setPageEntry
} from '../core/requestContext';
import {
	ABSOLUTE_MOBILE_PAGE_PROTOCOL_VERSION,
	finalizeAbsoluteMobilePage
} from '../mobile/pageProtocol';
import type { AbsoluteMobileBuildPageMetadata } from '../mobile/buildMetadata';
import {
	streamingPageHeaders,
	withPageCacheHeaders
} from '../core/pageResponseCache';
import {
	type StreamingSlotEnhancerOptions,
	withRegisteredStreamingSlots
} from '../core/responseEnhancers';
import {
	captureStreamingSlotWarningCallsite,
	runWithStreamingSlotWarningScope
} from '../core/streamingSlotWarningScope';
import { clientOnlyResponse } from '../core/clientOnlyPage';
import type { PageSsrOption } from '../../types/pageRendering';
import { ssrErrorPage } from '../utils/ssrErrorPage';
import { renderSpaNotFound } from '../utils/spaRouteManifest';
import { renderConventionError } from '../utils/resolveConvention';
import { createRenderAbort } from '../core/renderTimeout';
import { BROWSER_TRANSLATION_BASELINE_SCRIPT } from '../core/browserTranslation';
import { reportServerError } from '../core/errorReporter';
import { ABS_RENDER_ATTRS, withRenderSpan } from '../core/renderTracing';
import type { RenderSpan } from '../../types/tracing';
import { extractRegionHtml } from '../core/hydrateRegion';
import { builtPageStylesheet, linkPageStylesheet } from './pageStylesheet';

// nginx's status for a request whose client went away before the answer.
const CLIENT_CLOSED_REQUEST = 499;

type ReactPageRenderOptions = StreamingSlotEnhancerOptions &
	PageSsrOption & {
		/** Collect `<SuspenseSlot>` / `<StreamSlot>` registrations during the
		 *  render and stream their resolved content after the shell. On by
		 *  default: a page that renders no slot gets byte-identical output and
		 *  no extra work. Set `false` to turn collection off for this route;
		 *  slots then stay on their fallback and a warning is logged once. */
		collectStreamingSlots?: boolean;
		/** Buffer this page's stream so it can carry a content-hash `ETag` and
		 *  serve a `304` on repeat visits, at the cost of streaming's fast first
		 *  byte. Only worth it on pages static enough that the 304 beats the
		 *  stream. See {@link PageCacheOptions.bufferStreamForEtag}. */
		bufferStreamForEtag?: boolean;
	};
/** Whether the page hydrates.
 *  - `'auto'` (default): the page's entry (`index`) loads in the browser
 *    and React hydrates the whole page.
 *  - `'none'`: rendered on the server only. No page JavaScript ships and
 *    nothing on the page hydrates except its islands, so `index` is not
 *    needed. For a page whose interactivity is all in islands
 *    (docs/ISLAND_SLOTS_PLAN.md). In dev the page gets the small HMR
 *    client HTML pages get, and an edit to it reloads it. */
type ReactPageClientMode =
	{ client: 'none'; index?: string } | { client?: 'auto'; index: string };
export type ReactPageRequestInput<
	Props extends Record<string, unknown> = Record<never, never>
> = ReactPageRenderOptions &
	ReactPageClientMode & {
		/** @internal Build-generated mobile identity. Application code must not set this. */
		__absoluteMobile?: AbsoluteMobileBuildPageMetadata;
		Page: ReactComponent<Props>;
		/** The incoming Elysia request. When provided, the request's pathname
		 *  is auto-injected into props as `url` so the Page can wire
		 *  `<StaticRouter location={url}>` on the server without the caller
		 *  threading the URL by hand. User-supplied `props.url` (if present)
		 *  takes precedence — the auto-injection only fills in when missing. */
		request?: Request;
		/** Sitemap metadata for this route. Statically read from the handler
		 *  source at registration time, so only literal-object values are
		 *  honoured. */
		sitemap?: import('../../types/sitemap').PageHandlerSitemapMetadata;
	} & (keyof Props extends never
		? { props?: NoInfer<Props> }
		: { props: NoInfer<Props> });
type PropsWithUrlBuilder = <Props extends Record<string, unknown>>(
	props: Props | undefined,
	url: string
) => Props;
const withRequestUrl: PropsWithUrlBuilder = (props, url) =>
	Object.assign(Object.create(null), props, { url });

const resolveRequestPathname = (request: Request | undefined) =>
	requestRenderUrl(request);

const buildRefreshSetup = () => {
	if (isProductionRuntime()) {
		return '';
	}

	return (
		'window.__REFRESH_BUFFER__=[];' +
		'window.$RefreshReg$=function(t,i){window.__REFRESH_BUFFER__.push([t,i])};' +
		'window.$RefreshSig$=function(){return function(t){return t}};'
	);
};

/* `ssr: false`. A React page is a document component — it renders
 * `<html>` itself — so the shell here is as empty as a document can be,
 * and the entry renders the page into `document`. Only what cannot come
 * from the component is sent: the base path's import map, the props, and
 * in dev the Fast Refresh buffer the entry expects to exist. */
const clientOnlyReactPage = (
	index: string,
	props: Record<string, unknown> | undefined,
	label: string
) => {
	setPageEntry(withBasePath(index));
	const propsScript = props
		? `window.__INITIAL_PROPS__=${serializeInitialProps(props, `The React page ${label}`)};`
		: '';

	return clientOnlyResponse({
		bootstrap: `${propsScript}${buildRefreshSetup()}`,
		head: `<head>${basePathHeadTags(getBasePath(), readCspNonce())}</head>`,
		islandHost: 'react',
		root: '',
		tail: `<script${nonceAttr()} type="module" src="${withBasePath(index)}"></script>`
	});
};

export const handleReactPageRequest = async <
	Props extends Record<string, unknown> = Record<never, never>
>(
	input: ReactPageRequestInput<Props>
) =>
	// A guard probe stops here: every guard let it through (guardProbe.ts).
	guardProbeAnswer() ??
	withRenderSpan(
		'render.page',
		{ framework: 'react', phase: 'page' },
		(span) => renderReactPageRequest(input, span)
	);

const renderReactPageRequest = async <
	Props extends Record<string, unknown> = Record<never, never>
>(
	input: ReactPageRequestInput<Props>,
	span: RenderSpan
) => {
	const { Page } = input;
	const clientNone = input.client === 'none';
	if (clientNone && input.ssr === false)
		throw new Error(
			"A React page cannot set both `client: 'none'` and `ssr: false`: one renders nothing in the browser, the other nothing on the server."
		);
	// Dev on-demand pages: `asset()` returned `''` for an index that has
	// not been built yet. Build the page now and re-read the manifest;
	// otherwise fall through to the manifest error so the overlay shows
	// the real cause. A page that does not hydrate has no entry to wait
	// for.
	const deferredAssets =
		!clientNone && input.index === ''
			? await resolveDeferredPageAssets()
			: null;
	const buildFailure = devBuildErrorResponse('react', deferredAssets);
	if (buildFailure) return buildFailure;
	const deferredIndex =
		deferredAssets && input.index === ''
			? deferredAssets.lookup(`${deferredAssets.name}Index`)
			: (input.index ?? '');
	const resolvedIndex = clientNone ? '' : deferredIndex;
	const pageStylesheet = builtPageStylesheet(resolvedIndex);
	const options = input;
	const userProps = input.props;
	const request = input.request ?? getCurrentAbsoluteRequest();
	const requestPathname = resolveRequestPathname(request);
	// Auto-inject `url` from the request when the caller didn't already
	// pass one in props. Lets users wire <StaticRouter location={url}>
	// just by forwarding `request` instead of unwrapping it themselves.
	const maybeProps =
		requestPathname !== undefined && (!userProps || !('url' in userProps))
			? withRequestUrl(userProps, requestPathname)
			: userProps;
	const pageName = Page.name || Page.displayName || '';
	/* Named on the span once it is known: the span opens before the
	 * manifest and the page are resolved, which is work worth having inside
	 * it. */
	if (pageName !== '') span.setAttribute(ABS_RENDER_ATTRS.page, pageName);
	if (!clientNone && resolvedIndex === '') {
		throw new Error(
			`Asset "${deferredAssets?.name || pageName || 'Page'}Index" not found in manifest.`
		);
	}
	const pageId =
		input.__absoluteMobile?.pageId ?? (pageName || resolvedIndex || 'page');
	const currentContract =
		input.__absoluteMobile?.contract ??
		`react:${pageId}:${ABSOLUTE_MOBILE_PAGE_PROTOCOL_VERSION}`;
	const mobileResponse = finalizeAbsoluteMobilePage({
		compatibility: {
			framework: 'react',
			pageId,
			representations: [
				{ contract: currentContract, mapProps: (props) => props }
			],
			runtimes: [String(ABSOLUTE_MOBILE_PAGE_PROTOCOL_VERSION)]
		},
		props: maybeProps ?? Object.create(null),
		request,
		// `<Hydrate never>` regions, for a page given new data in place:
		// the page is rendered and only the regions' markup is kept.
		regions: async () => {
			const { createElement } = await import('react');
			const { renderToReadableStream } = await import('react-dom/server');
			const stream = await renderToReadableStream(
				maybeProps !== undefined
					? createElement(Page, maybeProps)
					: createElement(Page)
			);
			await stream.allReady;

			return extractRegionHtml(await new Response(stream).text());
		},
		// Web route data: the assets a hovered `<Link>` warms before the
		// click. React pages own their `<head>` inside the component, so
		// the handler can only name the client entry (plus any stylesheet
		// an on-demand dev build just resolved).
		route: () => ({
			assets: {
				css: [
					...(deferredAssets?.cssHrefs() ?? []),
					...(pageStylesheet ? [pageStylesheet] : [])
				].map((href) => withBasePath(href)),
				...(clientNone ? {} : { index: withBasePath(resolvedIndex) })
			}
		})
	});
	if (mobileResponse) return mobileResponse;
	linkPageStylesheet(pageStylesheet);

	try {
		const spaNotFound = await renderSpaNotFound('react', pageName, request);
		if (spaNotFound) return withPageCacheHeaders(spaNotFound, request);
		if (input.ssr === false)
			return withPageCacheHeaders(
				clientOnlyReactPage(
					resolvedIndex,
					maybeProps,
					pageName || resolvedIndex
				),
				request
			);
		// Slot collection is on unless the handler opts out with `false`:
		// installing the collector costs nothing when no slot registers.
		const collectStreamingSlots = options?.collectStreamingSlots !== false;
		const handlerCallsite = collectStreamingSlots
			? undefined
			: (getCurrentRouteRegistrationCallsite() ??
				captureStreamingSlotWarningCallsite());
		const renderPageResponse = async () => {
			const { createElement } = await import('react');
			const { renderToReadableStream } = await import('react-dom/server');

			const element =
				maybeProps !== undefined
					? createElement(Page, maybeProps)
					: createElement(Page);

			// Props stay on the server when the page does not hydrate, so
			// they need not be serializable then.
			const propsScript =
				maybeProps && !clientNone
					? `window.__INITIAL_PROPS__=${serializeInitialProps(
							maybeProps,
							`The React page ${pageName || resolvedIndex}`
						)};`
					: '';

			// Buffer React Refresh registrations until the runtime loads.
			// Bun.build injects $RefreshReg$ calls in the bundle, but the
			// real runtime isn't ready yet. This buffering function captures
			// all registrations, then replays them when the runtime is set up.
			const refreshSetup = buildRefreshSetup();

			/* Recorded where the entry is known: a streamed page sends its
			 * headers long before this markup exists. */
			if (!clientNone) setPageEntry(withBasePath(resolvedIndex));
			// A page that hydrates runs its `afterInteractive` scripts after
			// hydration (components/Script.tsx).
			if (!clientNone) markPageHydrates();

			/* A render that never finishes otherwise never answers: the
			 * shell streams and then nothing, until Bun's idleTimeout
			 * reaps the socket without an error. Aborting instead makes
			 * React flush each pending boundary's fallback and close, so
			 * the visitor gets the page showing its loading state. */
			const abort = createRenderAbort();
			// A form posted without JavaScript: useActionState shows its
			// result, rendered and then hydrated with it.
			const formState = currentReactFormState();
			const formStateScript = formState
				? reactFormStateScript(formState)
				: '';
			// React also calls onError for a failed shell, then rejects the
			// render promise. Let the page catch report that rejection once.
			// Recoverable boundary errors can arrive before the shell resolves.
			let shellReady = false;
			let pending: unknown[] | undefined;
			const reportStream = (error: unknown) => {
				console.error('[SSR] React streaming error:', error);
				reportServerError({
					error,
					framework: 'react',
					kind: 'stream'
				});
			};
			const stream = await renderToReadableStream(element, {
				...(formState ? { formState } : {}),
				// Under a base path the browser reaches the entry through it.
				// A page that does not hydrate loads no entry and needs
				// none of what hydration reads.
				...(clientNone && formStateScript
					? { bootstrapScriptContent: formStateScript }
					: {}),
				...(clientNone
					? {}
					: {
							bootstrapModules: [withBasePath(resolvedIndex)],
							bootstrapScriptContent:
								BROWSER_TRANSLATION_BASELINE_SCRIPT +
								propsScript +
								formStateScript +
								refreshSetup
						}),
				// React writes this nonce on its bootstrap and streaming
				// scripts when secureHeaders() is on.
				nonce: readCspNonce(),
				...(abort === undefined ? {} : { signal: abort.signal }),
				onError(error: unknown) {
					if (pageSignalOf(error) || request?.signal.aborted) return;
					if (shellReady) reportStream(error);
					else (pending ??= []).push(error);
				}
			});
			shellReady = true;
			pending?.forEach(reportStream);
			pending = undefined;
			/* The budget covers the render, not the transfer: once the
			 * stream has finished the timer has nothing left to cut off,
			 * and leaving it armed would abort a controller nobody reads
			 * while holding a timer per in-flight page. */
			void stream.allReady.then(
				() => abort?.done(),
				() => abort?.done()
			);
			const htmlStream = insertAfterHeadOpen(
				injectIslandPageContextStream(stream, {
					host: 'react'
				}),
				// First in <head>: the import map must precede the entry's
				// modulepreload, or the browser ignores it.
				basePathHeadTags(getBasePath(), readCspNonce()) +
					(clientNone ? await serverOnlyPageHead('react') : '')
			);
			/* An error convention used to turn streaming off: the whole
			 * document was buffered with `await new Response(stream).text()`
			 * so the handler's `catch` could answer with the convention's
			 * error page instead of half a document. It cost every page in
			 * an app with an `error.tsx` its streaming, silently — adding
			 * that file is an unrelated-looking act, and the only symptom is
			 * a page that got slower.
			 *
			 * It also bought nothing. The only error that can be answered
			 * with an error page is one in the SHELL, and
			 * `renderToReadableStream` rejects for those before a byte is
			 * written — above, inside this same `try`, so the catch gets it
			 * either way. An error after the shell is React's to report
			 * through a boundary: by then the status and the opening markup
			 * are committed, and buffering changes nothing about that except
			 * when the user sees the part that worked. */

			/* The shell is ready, so a router in data mode has run its
			 * loaders and noted a status its matched route's error asks
			 * for (react/router/dataRouter.ts). */
			const status = currentPageStatus();

			return new Response(htmlStream, {
				headers: streamingPageHeaders(),
				...(status === undefined ? {} : { status })
			});
		};

		const pageResponse = await runWithStreamingSlotWarningScope(
			() =>
				collectStreamingSlots
					? withRegisteredStreamingSlots(renderPageResponse, options)
					: renderPageResponse(),
			{ explicitlyDisabled: !collectStreamingSlots, handlerCallsite }
		);

		return withPageCacheHeaders(pageResponse, request, {
			bufferStreamForEtag: input.bufferStreamForEtag
		});
	} catch (error) {
		// A 404 or redirect the page threw while it rendered (core/pageSignal.ts).
		const signalled = answerPageSignal(error);
		if (signalled) return signalled;
		/* The visitor left before the shell was ready (a prefetch the
		 * browser cancelled, say), which aborts what was waiting on the
		 * request, a data router's loaders included. Nobody reads the
		 * answer, and it is not a server error. */
		if (request?.signal.aborted)
			return new Response(null, { status: CLIENT_CLOSED_REQUEST });
		span.recordException(error);
		console.error('[SSR] React render error:', error);
		reportServerError({ error, framework: 'react', kind: 'page' });

		const conventionResponse = await renderConventionError(
			'react',
			pageName,
			error
		);
		if (conventionResponse) {
			return withPageCacheHeaders(conventionResponse, request);
		}

		return withPageCacheHeaders(
			new Response(ssrErrorPage('react', error), {
				headers: { 'Content-Type': HTML_CONTENT_TYPE },
				status: 500
			}),
			request
		);
	}
};
