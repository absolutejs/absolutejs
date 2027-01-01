import { importServerPage } from '../core/importServerPage';
import { markPageHydrates } from '../utils/scriptHydrationRef';
import { guardProbeAnswer } from '../core/guardProbe';
import {
	getBasePath,
	withBasePath,
	withBasePathHeadTags
} from '../utils/basePath';
import { answerPageSignal } from '../core/pageSignal';
import { insertBeforeMarker } from '../utils/insertBeforeMarker';
import { clientOnlyResponse } from '../core/clientOnlyPage';
import type {
	PageSsrOption,
	PageTypeRequired
} from '../../types/pageRendering';
import {
	clearingSetupStateOnFailure,
	clearLeakedVueSetupState
} from './clearLeakedSetupState';
import { HTML_CONTENT_TYPE } from '../constants';
import { requestRenderUrl } from '../utils/requestRenderUrl';
import { escapeScriptContent } from '../utils/escapeScriptContent';
import { nonceAttr, readCspNonce } from '../utils/cspNonceRef';
import {
	insertIntoHead,
	SERVER_ONLY_PAGE_MARKER,
	serverOnlyPageHmrShim
} from '../core/serverOnlyPageHmr';
import { serializeInitialProps } from '../utils/initialProps';
import { htmlLangAttributes } from '../utils/localeRef';
import { isDevelopmentRuntime } from '../utils/runtimeMode';
import type { Component as VueComponent } from 'vue';
import type { SSRContext } from 'vue/server-renderer';
import type { VuePropsOf, VueSetupApp } from '../../types/vue';
import { injectInlineCss, readSiblingCss } from '../utils/inlinePageCss';
import { resolveSpaPageCss } from '../utils/spaRouteCss';
import { renderSpaNotFound } from '../utils/spaRouteManifest';
import {
	injectIslandPageContext,
	injectIslandPageContextStream
} from '../core/islandPageContext';
import { INLINE_ISLAND_STYLES_CONTEXT_KEY } from '../core/islandStylesheet';
import { getCurrentRouteRegistrationCallsite } from '../core/devRouteRegistrationCallsite';
import {
	devBuildErrorResponse,
	getCurrentAbsoluteRequest,
	resolveDeferredPageAssets,
	setPageEntry,
	withDeferredStylesheets
} from '../core/requestContext';
import type { AbsoluteMobileBuildPageMetadata } from '../mobile/buildMetadata';
import {
	ABSOLUTE_MOBILE_PAGE_PROTOCOL_VERSION,
	finalizeAbsoluteMobilePage
} from '../mobile/pageProtocol';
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
import { ssrErrorPage } from '../utils/ssrErrorPage';
import {
	derivePageName,
	renderFirstNotFound,
	renderConventionError
} from '../utils/resolveConvention';
import { readHeadStylesheets, readHeadTitle } from '../core/routeAssets';
import { resolveGeneratedVueModulePath } from './resolveGeneratedVueModulePath';
import {
	ABSOLUTE_TELEPORT_TARGET_ID,
	BODY_TELEPORT_TARGET,
	reportUnplaceableTeleports,
	sortTeleports
} from './teleports';
import { BROWSER_TRANSLATION_BASELINE_SCRIPT } from '../core/browserTranslation';
import {
	createServerDataCollector,
	SERVER_DATA_CONTEXT_KEY,
	serializeServerDataScript,
	throwServerDataFailure
} from './serverDataPayload';
import {
	createAppStateTransfer,
	serializeAppStateScript
} from './appStateTransfer';
import { reportServerError } from '../core/errorReporter';
import { ABS_RENDER_ATTRS, withRenderSpan } from '../core/renderTracing';
import type { RenderSpan } from '../../types/tracing';
import { documentRequestFor, regionsOfDocument } from '../core/hydrateRegion';

type VuePageRenderOptions = StreamingSlotEnhancerOptions &
	PageSsrOption & {
		collectStreamingSlots?: boolean;
		/** Stream this page's HTML instead of rendering it atomically: the
		 *  shell arrives before the page's slowest async boundary resolves
		 *  (measured at 11ms to first byte against 616ms buffered, on a page
		 *  with a 600ms boundary).
		 *
		 *  The default is atomic for a reason worth knowing before switching:
		 *  a render that fails ASYNCHRONOUSLY — an async component or a
		 *  `setup` that throws after the first chunk has gone out — can no
		 *  longer be answered with an error page, because the 200 and the
		 *  opening markup are already committed. Buffered, the same failure
		 *  returns a 500. Streaming makes that trade on purpose, the way
		 *  React's streaming renderer does; a failure BEFORE the first chunk
		 *  is still answerable either way, because the stream is primed
		 *  before the response is committed. */
		streaming?: boolean;
		/** Buffer this page's stream so it can carry a content-hash `ETag` and
		 *  serve a `304` on repeat visits, at the cost of streaming's fast first
		 *  byte. Only worth it on pages static enough that the 304 beats the
		 *  stream. See {@link PageCacheOptions.bufferStreamForEtag}. */
		bufferStreamForEtag?: boolean;
	};
/** Hydration mode for the page bundle.
 *  - `'auto'` (default): emit `<script>window.__INITIAL_PROPS__=…</script>`
 *    plus the page's `<script type="module">` index, mounting Vue on the
 *    client.
 *  - `'none'`: SSR-only. Skip both scripts entirely so the page ships
 *    pure HTML — useful for marketing / docs pages that use Vue
 *    templating + Tailwind without paying the runtime cost. The build
 *    pipeline also skips emitting the per-page client bundle (and its
 *    manifest entry) when this option is set at registration time —
 *    `scanServerOnlyPages` reads the literal `client: 'none'` token
 *    from the handler source and excludes the matching .vue entry
 *    from the client bundler pass. */
type VuePageClientMode =
	| { client: 'none'; indexPath?: string }
	| { client?: 'auto'; indexPath: string };

export type VuePageRequestInput<Component extends VueComponent> =
	/* Neither `Page` nor a type argument: nothing to check props against. */
	([Component] extends [never]
		? PageTypeRequired<'Give handleVuePageRequest the page: handleVuePageRequest<typeof Page>({ … }), or pass `Page`.'>
		: unknown) &
		VuePageRenderOptions &
		VuePageClientMode & {
			/** @internal Build-generated mobile identity. Application code must not set this. */
			__absoluteMobile?: AbsoluteMobileBuildPageMetadata;
			headTag?: `<head>${string}</head>`;
			pagePath: string;
			Page?: Component;
			/** The incoming Elysia request. Forwarded into the page
			 *  module's exported `setupApp(app, { url, isServer })` hook
			 *  (see compileVue's index generation) so plugins like
			 *  vue-router can navigate to the correct route before SSR. */
			request?: Request;
			/** Sitemap metadata for this route. Statically read from the
			 *  handler source at registration time, so only literal-object
			 *  values are honoured. */
			sitemap?: import('../../types/sitemap').PageHandlerSitemapMetadata;
		} & ([Component] extends [never]
			? { props?: unknown }
			: keyof VuePropsOf<Component> extends never
				? { props?: NoInfer<VuePropsOf<Component>> }
				: { props: NoInfer<VuePropsOf<Component>> });
type GenericVueComponent = VueComponent;
const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

const isGenericVueComponent = (value: unknown): value is GenericVueComponent =>
	typeof value === 'function' || isRecord(value);

const readHasIslands = (value: unknown) => {
	if (!isRecord(value)) return false;
	const hasIslands = value['__ABSOLUTE_PAGE_HAS_ISLANDS__'];

	return typeof hasIslands === 'boolean' ? hasIslands : false;
};
const isVueSetupApp = (value: unknown): value is VueSetupApp =>
	typeof value === 'function';

const readSetupAppHook = (value: unknown) => {
	if (!isRecord(value)) return null;
	const { setupApp } = value;

	return isVueSetupApp(setupApp) ? setupApp : null;
};

const readDefaultExport = (value: unknown) =>
	isRecord(value) ? value.default : undefined;

const resolveRequestRenderUrl = (request: Request | undefined) =>
	requestRenderUrl(request) ?? '/';

const primeVueStream = async (stream: ReadableStream) => {
	const reader = stream.getReader();
	const firstChunk = await clearingSetupStateOnFailure(reader.read());

	return { firstChunk, reader };
};

type ClientOnlyVuePage = {
	clientMode: 'auto' | 'none';
	/** A complete `<head>`, with the page's compiled CSS already inlined. */
	head: string;
	indexPath: string | undefined;
	label: string;
	props: unknown;
};

/* `ssr: false`: the shell, with the mount point and the teleport target
 * a rendered page would have, and nothing in either. */
const clientOnlyVuePage = ({
	clientMode,
	head,
	indexPath,
	label,
	props
}: ClientOnlyVuePage) => {
	if (clientMode === 'none' || !indexPath)
		throw new Error(
			'handleVuePageRequest: `ssr: false` and `client: "none"` together leave nothing to render the page. Drop one of them.'
		);
	setPageEntry(indexPath);

	return clientOnlyResponse({
		bootstrap: `window.__INITIAL_PROPS__=${serializeInitialProps(props, `The Vue page ${label}`)};`,
		head,
		root: `<div id="root"></div><div id="${ABSOLUTE_TELEPORT_TARGET_ID}"></div>`,
		tail: `<script${nonceAttr()} type="module" src="${indexPath}"></script>`
	});
};

export const handleVuePageRequest = async <
	Component extends VueComponent = never
>(
	input: VuePageRequestInput<Component>
) =>
	// A guard probe stops here: every guard let it through (guardProbe.ts).
	guardProbeAnswer() ??
	withRenderSpan('render.page', { framework: 'vue', phase: 'page' }, (span) =>
		renderVuePageRequest(input, span)
	);

const renderVuePageRequest = async <Component extends VueComponent>(
	input: VuePageRequestInput<Component>,
	span: RenderSpan
): Promise<Response> => {
	const passedPageComponent = input.Page;
	const request = input.request ?? getCurrentAbsoluteRequest();
	const clientMode: 'auto' | 'none' = input.client ?? 'auto';
	// A page that hydrates runs its `<Script>`s in the browser
	// (client/scriptLoader.ts); one that does not is sent them live.
	if (clientMode !== 'none') markPageHydrates();
	// Dev on-demand pages: `asset()` returned `''` for a page that has not
	// been built yet. Build it now and re-read the manifest; if that is
	// not possible (eager mode, production, build failure) fall through to
	// the manifest error below so the overlay shows the real cause.
	const deferredAssets =
		input.pagePath === '' ||
		(clientMode === 'auto' && input.indexPath === '')
			? await resolveDeferredPageAssets()
			: null;
	const buildFailure = devBuildErrorResponse('vue', deferredAssets);
	if (buildFailure) return buildFailure;
	const resolvedPagePath =
		deferredAssets && input.pagePath === ''
			? deferredAssets.lookup(deferredAssets.name)
			: input.pagePath;
	const lookedUpIndexPath =
		deferredAssets && input.indexPath === ''
			? deferredAssets.lookup(`${deferredAssets.name}Index`)
			: input.indexPath;
	// The entry the browser loads, under the app's `basePath`.
	const resolvedIndexPath =
		lookedUpIndexPath === undefined
			? undefined
			: withBasePath(lookedUpIndexPath);
	const resolvedOptions = input;
	const pageName = deferredAssets?.name ?? derivePageName(resolvedPagePath);
	/* Named on the span once it is known: the span opens before the
	 * manifest and the page are resolved, which is work worth having inside
	 * it. */
	if (pageName !== '') span.setAttribute(ABS_RENDER_ATTRS.page, pageName);
	const pageId = input.__absoluteMobile?.pageId ?? pageName;
	const currentContract =
		input.__absoluteMobile?.contract ??
		`vue:${pageId}:${ABSOLUTE_MOBILE_PAGE_PROTOCOL_VERSION}`;
	const mobileResponse = finalizeAbsoluteMobilePage({
		compatibility: {
			framework: 'vue',
			pageId,
			representations: [
				{ contract: currentContract, mapProps: (props) => props }
			],
			runtimes: [String(ABSOLUTE_MOBILE_PAGE_PROTOCOL_VERSION)]
		},
		props: input.props ?? Object.create(null),
		request,
		// `<Hydrate never>` regions, for a page given new data in place:
		// the page is rendered as a document and only the regions kept.
		regions: () =>
			regionsOfDocument(async () =>
				renderVuePageRequest(
					{
						...input,
						request: request ? documentRequestFor(request) : request
					},
					span
				)
			),
		// Web route data: the assets a hovered `<Link>` warms before the
		// click. Read back out of the head this handler is about to
		// render, so no manifest key is resolved twice.
		route: () => {
			const head = withDeferredStylesheets(
				input.headTag ?? '',
				deferredAssets
			);
			const title = readHeadTitle(head);

			return {
				assets: {
					css: readHeadStylesheets(head),
					...(clientMode === 'auto' && resolvedIndexPath
						? { index: resolvedIndexPath }
						: {})
				},
				...(title ? { head: { title } } : {})
			};
		}
	});
	if (mobileResponse) return mobileResponse;
	// The base path's tags first: its import map has to precede any
	// module script in the head.
	const userHeadTag = withBasePathHeadTags(
		withDeferredStylesheets(
			input.headTag ?? '<head></head>',
			deferredAssets
		),
		readCspNonce()
	);
	// Inline per-page compiled CSS so scoped styles ship in the SSR head
	// instead of loading after client hydration. See utils/inlinePageCss.
	//
	// For SPA-shell pages (those that export `routes = defineRoutes([...])`),
	// also inline the matched child route's compiled CSS so the rendered
	// child component paints styled on first paint instead of waiting for
	// the lazy chunk to land. The page's `.spa.json` side manifest, written
	// in core/build.ts, lists every child route's compiled CSS path.
	const siblingCss = await readSiblingCss(resolvedPagePath);
	const pageCss = await resolveSpaPageCss(
		resolvedPagePath,
		request?.url,
		siblingCss
	);
	const cssHeadTag = injectInlineCss(
		injectInlineCss(userHeadTag, pageCss.shellCss),
		pageCss.routeCss
	);
	const resolvedHeadTag = pageCss.runtimeCss
		? (insertBeforeMarker(cssHeadTag, '</head>', pageCss.runtimeCss) ??
			cssHeadTag)
		: cssHeadTag;
	const maybeProps = isRecord(input.props) ? input.props : undefined;
	if (resolvedPagePath === '') {
		throw new Error(`Asset "${pageName || 'Page'}" not found in manifest.`);
	}
	if (clientMode === 'auto' && resolvedIndexPath === '') {
		// Dev-mode `asset()` soft-returns '' for a manifest key that
		// hasn't been built yet (or whose build failed). Throw the
		// manifest-style error so the build-error-recovery plugin
		// renders the styled error page — the config advice below
		// would mislead a user whose actual problem is a build error.
		// Production never reaches this branch: prod `asset()` throws
		// this same error itself before the handler runs.
		throw new Error(
			`Asset "${pageName || 'Page'}Index" not found in manifest.`
		);
	}
	if (clientMode === 'auto' && !resolvedIndexPath) {
		throw new Error(
			'handleVuePageRequest: `indexPath` is required when `client` is `"auto"` (the default). Pass `client: "none"` to ship a SSR-only page with no client bundle.'
		);
	}

	try {
		const spaNotFound = await renderSpaNotFound('vue', pageName, request);
		if (spaNotFound) return withPageCacheHeaders(spaNotFound, request);
		if (input.ssr === false)
			return withPageCacheHeaders(
				clientOnlyVuePage({
					clientMode,
					head: resolvedHeadTag,
					indexPath: resolvedIndexPath,
					label: input.pagePath,
					props: maybeProps
				}),
				request
			);
		const handlerCallsite =
			resolvedOptions?.collectStreamingSlots === true
				? undefined
				: (getCurrentRouteRegistrationCallsite() ??
					captureStreamingSlotWarningCallsite());
		const renderPageResponse = async () => {
			const resolvePageComponent = async () => {
				if (isGenericVueComponent(passedPageComponent)) {
					const setupApp: VueSetupApp | null = null;

					return {
						component: passedPageComponent,
						hasIslands: readHasIslands(passedPageComponent),
						setupApp
					};
				}

				const generatedPagePath =
					await resolveGeneratedVueModulePath(resolvedPagePath);
				const importedPageModule: unknown =
					await importServerPage(generatedPagePath);
				const importedPageComponent =
					readDefaultExport(importedPageModule) ?? importedPageModule;
				if (!isGenericVueComponent(importedPageComponent)) {
					throw new Error(
						`Invalid Vue page module: ${generatedPagePath}`
					);
				}

				return {
					component: importedPageComponent,
					hasIslands: readHasIslands(importedPageModule),
					setupApp: readSetupAppHook(importedPageModule)
				};
			};

			const resolvedPage = await resolvePageComponent();
			const { createSSRApp } = await import('vue');
			const { renderToString, renderToWebStream } =
				await import('vue/server-renderer');

			// Match the generated client entry exactly: both sides must use the
			// page component itself as the app root. Wrapping it in an extra server-
			// only render component changes Vue's fragment boundaries for multi-root
			// pages and makes hydration walk into scripts after #root.
			const app = createSSRApp(
				resolvedPage.component,
				maybeProps ?? null
			);

			let pendingRedirect: { location: string; status: number } | null =
				null;
			let pendingNotFound = false;
			if (resolvedPage.setupApp) {
				const url = resolveRequestRenderUrl(request);
				// `router` is null here — when the page exports `routes`, the
				// auto-wrapper compileVue injects creates the router using the
				// page's bundled vue-router and rebinds ctx.router before
				// calling the user's setupApp. The runtime never sees its own
				// vue-router instance; that's by design — vue-router is
				// inlined in the page bundle, so a separate runtime instance
				// would carry mismatched provide/inject symbols.
				await resolvedPage.setupApp(app, {
					basePath: getBasePath(),
					isServer: true,
					router: null,
					url,
					restoredState: () => undefined,
					setNotFound: () => {
						pendingNotFound = true;
					},
					setRedirect: (location, status) => {
						pendingRedirect = {
							location,
							status: status ?? 302
						};
					},
					transferState: (key, snapshot) => {
						appState.snapshots.set(key, snapshot);
					}
				});
			}

			if (pendingRedirect !== null) {
				const redirect: { location: string; status: number } =
					pendingRedirect;

				return new Response(null, {
					headers: { Location: redirect.location },
					status: redirect.status
				});
			}

			if (pendingNotFound) {
				return (
					(await renderFirstNotFound()) ??
					new Response('Not found', {
						headers: { 'Content-Type': 'text/plain' },
						status: 404
					})
				);
			}

			// `useServerData` results for this request. Collected on every
			// render so server markup shows the data; only pages that hydrate
			// receive the serialized payload.
			const serverData = createServerDataCollector();
			/* App-level state a `setupApp` hook wants the browser to have:
			 * Pinia stores, most often. Vue's own SSR gets the markup
			 * across but not the stores behind it, so without this the
			 * browser creates fresh ones and every store resets on mount. */
			const appState = createAppStateTransfer();
			const ssrContext: SSRContext = {
				[SERVER_DATA_CONTEXT_KEY]: serverData
			};
			// `lang` and `dir` from the request's locale, as Svelte's
			// renderers do: without them a screen reader announces every
			// page in the browser's default language and an RTL locale
			// renders left to right.
			const headTag =
				clientMode === 'none'
					? insertIntoHead(resolvedHeadTag, SERVER_ONLY_PAGE_MARKER)
					: resolvedHeadTag;
			const documentStart = `<!DOCTYPE html><html${htmlLangAttributes()}>${headTag}<body>`;
			const head = `${documentStart}<div id="root">`;
			const ssrOnlyHmrShim =
				clientMode === 'none' && isDevelopmentRuntime()
					? await serverOnlyPageHmrShim('vue')
					: '';
			const buildTail = () => {
				throwServerDataFailure(serverData);
				// Vue collects SSR Teleport output separately from the page stream.
				// A dedicated target outside #root gives hydration an unambiguous
				// first anchor while preserving streaming for the page body.
				const teleports = sortTeleports(ssrContext.teleports);
				reportUnplaceableTeleports(
					pageName,
					teleports.unplaceable,
					'element'
				);
				const teleportHost = `<div id="${ABSOLUTE_TELEPORT_TARGET_ID}">${teleports.framework}</div>`;
				/* Recorded where the entry is known, so the response can
				 * carry preloads for what it will import. */
				if (clientMode !== 'none' && resolvedIndexPath !== undefined)
					setPageEntry(resolvedIndexPath);

				return clientMode === 'none'
					? `</div>${teleportHost}${ssrOnlyHmrShim}</body></html>`
					: `</div>${teleportHost}<script${nonceAttr()}>${BROWSER_TRANSLATION_BASELINE_SCRIPT}window.__INITIAL_PROPS__=${escapeScriptContent(
							serializeInitialProps(
								maybeProps,
								`The Vue page ${input.pagePath}`
							)
						)}</script>${serializeServerDataScript(serverData)}${serializeAppStateScript(appState)}<script${nonceAttr()} type="module" src="${resolvedIndexPath}"></script></body></html>`;
			};

			/* A page exporting `routes` used to ship an EMPTY #root here.
			 * The reason given was that the client boots it with
			 * `createApp` and renders from scratch, so the SSR body would
			 * be discarded and its CSS entrance animations would fire
			 * twice — server paint, then client mount. True, but it
			 * described the client's behaviour rather than a property of
			 * routed pages: `compileVue`'s generated index now hydrates
			 * one instead of re-mounting it, so the markup is reused, the
			 * animation fires once and the render is not thrown away.
			 *
			 * Nothing else was missing. The auto-synthesised `setupApp`
			 * (build/vueAutoRouterTransform.ts) already builds the router
			 * with a memory history on the server, pushes `ctx.url` and
			 * awaits `router.isReady()` before this point — it had to, for
			 * redirects and `setNotFound` to work — so the matched route
			 * was always ready to render and was simply not rendered.
			 *
			 * This was the largest single gap against Nuxt in the parity
			 * plan (item 3.8): a routed Vue page had no server HTML at
			 * all, so no content for a crawler, no first paint before
			 * JavaScript, and nothing for a soft navigation to swap in. */
			/* Atomic unless the page asks to stream.
			 *
			 * Buffering the whole document costs the page its first byte —
			 * 616ms against 11ms on a page with a 600ms boundary — and buys
			 * something streaming cannot give back: an async component or
			 * `setup` that throws deep in the render is still answered with
			 * a 500 error page, because nothing has been committed yet.
			 * Streaming commits the status and the opening markup before
			 * that failure happens, so the same page truncates instead.
			 *
			 * Which to prefer is the app's call rather than the
			 * framework's, so `streaming: true` opts in per page and the
			 * default keeps the guarantee. Pages collecting streaming slots
			 * stream regardless: their contract is patch delivery, which
			 * needs the response open. */
			const streamThisPage =
				resolvedOptions?.streaming === true ||
				resolvedOptions?.collectStreamingSlots === true;
			if (!streamThisPage) {
				const body = await clearingSetupStateOnFailure(
					renderToString(app, ssrContext)
				);
				// `<Teleport to="body">` content goes first in <body>, where
				// hydration looks for it (teleports.ts).
				const bodyTeleports = sortTeleports(ssrContext.teleports).body;
				// The whole document is at hand: link exactly the islands
				// it renders, and inject the manifest and bootstrap that
				// hydrate them.
				const html = injectIslandPageContext(
					`${documentStart}${bodyTeleports}<div id="root">${body}${buildTail()}`,
					{ hasIslands: resolvedPage.hasIslands ? true : undefined }
				);

				return new Response(html, {
					headers: streamingPageHeaders()
				});
			}

			// The head streams before the body exists, so each Island
			// renders its own stylesheet link, once per stylesheet.
			ssrContext[INLINE_ISLAND_STYLES_CONTEXT_KEY] = new Set<string>();
			const bodyStream = renderToWebStream(app, ssrContext);
			const { firstChunk, reader } = await primeVueStream(bodyStream);

			/* The start of <body> is sent before the render finishes, so
			 * `<Teleport to="body">` content has nowhere to go. */
			const reportStreamedBodyTeleports = () => {
				if (sortTeleports(ssrContext.teleports).body !== '')
					reportUnplaceableTeleports(
						pageName,
						[BODY_TELEPORT_TARGET],
						'streaming'
					);
			};
			const stream = new ReadableStream({
				start(controller) {
					controller.enqueue(head);
					if (!firstChunk.done) {
						controller.enqueue(firstChunk.value);
					}
					if (firstChunk.done) {
						reportStreamedBodyTeleports();
						controller.enqueue(buildTail());
						controller.close();

						return;
					}
					const pumpLoop = () => {
						reader
							.read()
							.then(({ done, value }) =>
								done
									? (reportStreamedBodyTeleports(),
										controller.enqueue(buildTail()),
										controller.close())
									: (controller.enqueue(value), pumpLoop())
							)
							.catch((err) => {
								void clearLeakedVueSetupState();
								console.error(
									'[SSR] Vue streaming render error:',
									err
								);
								reportServerError({
									error: err,
									framework: 'vue',
									kind: 'stream'
								});
								void reader.cancel(err).catch(() => undefined);
								controller.error(err);
							});
					};
					pumpLoop();
				}
			});
			const htmlStream = injectIslandPageContextStream(stream, {
				hasIslands: resolvedPage.hasIslands
			});

			return new Response(htmlStream, {
				headers: streamingPageHeaders()
			});
		};

		const pageResponse = await runWithStreamingSlotWarningScope(
			() =>
				resolvedOptions?.collectStreamingSlots === true
					? withRegisteredStreamingSlots(
							renderPageResponse,
							resolvedOptions
						)
					: renderPageResponse(),
			{ handlerCallsite }
		);

		return withPageCacheHeaders(pageResponse, request, {
			bufferStreamForEtag: input.bufferStreamForEtag
		});
	} catch (error) {
		// Wherever the render failed — `renderToWebStream` throws from its
		// own constructor when the root's setup does — Vue is left marked
		// as mid-setup. Clear that before anything else renders.
		await clearLeakedVueSetupState();
		// A 404 or redirect the page threw while it rendered (core/pageSignal.ts).
		const signalled = answerPageSignal(error);
		if (signalled) return signalled;
		console.error('[SSR] Vue render error:', error);
		reportServerError({ error, framework: 'vue', kind: 'page' });

		const conventionResponse = await renderConventionError(
			'vue',
			pageName,
			error
		);
		if (conventionResponse) {
			return withPageCacheHeaders(conventionResponse, request);
		}

		return withPageCacheHeaders(
			new Response(ssrErrorPage('vue', error), {
				headers: { 'Content-Type': HTML_CONTENT_TYPE },
				status: 500
			}),
			request
		);
	}
};
