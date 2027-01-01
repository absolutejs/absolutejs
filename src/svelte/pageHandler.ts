import { importServerPage } from '../core/importServerPage';
import { markPageHydrates } from '../utils/scriptHydrationRef';
import { guardProbeAnswer } from '../core/guardProbe';
import { answerPageSignal } from '../core/pageSignal';
import { clientOnlyResponse } from '../core/clientOnlyPage';
import type { PageSsrOption } from '../../types/pageRendering';
import { SVELTE_PAGE_ROOT_ID } from './renderToReadableStream';
import { HTML_CONTENT_TYPE } from '../constants';
import { requestRenderUrl } from '../utils/requestRenderUrl';
import { nonceAttr, readCspNonce } from '../utils/cspNonceRef';
import { withBasePath, withBasePathHeadTags } from '../utils/basePath';
import { withServerOnlyPageHead } from '../core/serverOnlyPageHmr';
import { serializeInitialProps } from '../utils/initialProps';
import type { Component as SvelteComponent } from 'svelte';
import type { SveltePropsOf } from '../../types/svelte';
import { compileSvelteServerModule } from '../core/svelteServerModule';
import { injectIslandPageContext } from '../core/islandPageContext';
import { getCurrentRouteRegistrationCallsite } from '../core/devRouteRegistrationCallsite';
import {
	devBuildErrorResponse,
	getCurrentAbsoluteRequest,
	resolveDeferredPageAssets,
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
import { readHeadStylesheets, readHeadTitle } from '../core/routeAssets';
import { readSiblingCss } from '../utils/inlinePageCss';
import { ssrErrorPage } from '../utils/ssrErrorPage';
import { renderSpaNotFound } from '../utils/spaRouteManifest';
import {
	derivePageName,
	renderConventionError
} from '../utils/resolveConvention';
import { BROWSER_TRANSLATION_BASELINE_SCRIPT } from '../core/browserTranslation';
import { createSvelteRouterSsr } from './routerSsr';
import { reportServerError } from '../core/errorReporter';
import { ABS_RENDER_ATTRS, withRenderSpan } from '../core/renderTracing';
import type { RenderSpan } from '../../types/tracing';
import { documentRequestFor, regionsOfDocument } from '../core/hydrateRegion';

type GenericSvelteComponent = SvelteComponent<Record<string, unknown>>;
type ResolvedSveltePage = {
	component: GenericSvelteComponent;
	hasIslands: boolean;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

const isGenericSvelteComponent = (
	value: unknown
): value is GenericSvelteComponent =>
	typeof value === 'function' || isRecord(value);

const readHasIslands = (value: unknown) => {
	if (!isRecord(value)) return false;
	const hasIslands = value['__ABSOLUTE_PAGE_HAS_ISLANDS__'];

	return typeof hasIslands === 'boolean' ? hasIslands : false;
};

const readDefaultExport = (value: unknown) =>
	isRecord(value) ? value.default : undefined;

export type SveltePageRenderOptions = {
	collectStreamingSlots?: boolean;
	bodyContent?: string;
	headContent?: string;
	/** Buffer this page's stream so it can carry a content-hash `ETag` and
	 *  serve a `304` on repeat visits, at the cost of streaming's fast first
	 *  byte. Only worth it on pages static enough that the 304 beats the
	 *  stream. See {@link PageCacheOptions.bufferStreamForEtag}. */
	bufferStreamForEtag?: boolean;
} & PageSsrOption &
	StreamingSlotEnhancerOptions;

type HasNoSvelteProps<Props> = [Props] extends [never]
	? true
	: keyof Props extends never
		? true
		: false;

/** Whether the page hydrates.
 *  - `'auto'` (default): the page's entry (`indexPath`) loads in the
 *    browser and Svelte hydrates the whole page.
 *  - `'none'`: rendered on the server only. No page JavaScript ships and
 *    nothing on the page hydrates except its islands, so `indexPath` is
 *    not needed. For a page whose interactivity is all in islands
 *    (docs/ISLAND_SLOTS_PLAN.md). In dev the page gets the small HMR
 *    client HTML pages get, and an edit to it reloads it. */
type SveltePageClientMode =
	| { client: 'none'; indexPath?: string }
	| { client?: 'auto'; indexPath: string };

export type SveltePageRequestInput<
	Component extends SvelteComponent<never> = SvelteComponent<
		Record<never, never>
	>
> = SveltePageRenderOptions &
	SveltePageClientMode & {
		/** @internal Build-generated mobile identity. Application code must not set this. */
		__absoluteMobile?: AbsoluteMobileBuildPageMetadata;
		pagePath: string;
		/** The incoming Elysia request. When provided, the request's pathname
		 *  is auto-injected into props as `url` so the page can pass it into
		 *  `<Router url={url}>` without the caller threading it by hand.
		 *  User-supplied `props.url` (if present) takes precedence. */
		request?: Request;
		/** Sitemap metadata for this route. Statically read from the handler
		 *  source at registration time, so only literal-object values are
		 *  honoured. */
		sitemap?: import('../../types/sitemap').PageHandlerSitemapMetadata;
	} & (HasNoSvelteProps<SveltePropsOf<Component>> extends true
		? { props?: NoInfer<SveltePropsOf<Component>> }
		: { props: NoInfer<SveltePropsOf<Component>> });

const resolveRequestPathname = (request: Request | undefined) =>
	requestRenderUrl(request);

type ClientOnlySveltePage = {
	head: string;
	indexPath: string;
	label: string;
	pagePath: string;
	props: unknown;
};

/* `ssr: false`. The page's compiled CSS still goes in the head: it is a
 * file beside the server module, not something the render produces, and
 * without it the page mounts unstyled until its entry has loaded the same
 * rules. `<svelte:head>` content is the component's, so it arrives when
 * the browser mounts it. */
const clientOnlySveltePage = async ({
	head,
	indexPath,
	label,
	pagePath,
	props
}: ClientOnlySveltePage) => {
	const siblingCss = await readSiblingCss(pagePath);
	const cssBlock = siblingCss
		? `<style data-absolute-page-css${nonceAttr()}>${siblingCss}</style>`
		: '';

	return clientOnlyResponse({
		bootstrap: `window.__INITIAL_PROPS__=${serializeInitialProps(props, `The Svelte page ${label}`)};import(${JSON.stringify(indexPath)});`,
		head: withBasePathHeadTags(
			`<head>${cssBlock}${head}</head>`,
			readCspNonce()
		),
		root: `<div id="${SVELTE_PAGE_ROOT_ID}"></div>`
	});
};

export const handleSveltePageRequest = async <
	Component extends SvelteComponent<never>
>(
	input: SveltePageRequestInput<Component>
) =>
	// A guard probe stops here: every guard let it through (guardProbe.ts).
	guardProbeAnswer() ??
	withRenderSpan(
		'render.page',
		{ framework: 'svelte', phase: 'page' },
		(span) => renderSveltePageRequest(input, span)
	);

const renderSveltePageRequest = async <
	Component extends SvelteComponent<never>
>(
	input: SveltePageRequestInput<Component>,
	span: RenderSpan
): Promise<Response> => {
	// Dev on-demand pages: `asset()` returned `''` for a page that has not
	// been built yet. Build it now and re-read the manifest; otherwise fall
	// through to the manifest error so the overlay shows the real cause.
	const clientNone = input.client === 'none';
	// A page that hydrates runs its `<Script>`s in the browser
	// (client/scriptLoader.ts); one that does not is sent them live.
	if (!clientNone) markPageHydrates();
	if (clientNone && input.ssr === false)
		throw new Error(
			"A Svelte page cannot set both `client: 'none'` and `ssr: false`: one renders nothing in the browser, the other nothing on the server."
		);
	const deferredAssets =
		input.pagePath === '' || (!clientNone && input.indexPath === '')
			? await resolveDeferredPageAssets()
			: null;
	const buildFailure = devBuildErrorResponse('svelte', deferredAssets);
	if (buildFailure) return buildFailure;
	const deferredIndexPath =
		deferredAssets && input.indexPath === ''
			? deferredAssets.lookup(`${deferredAssets.name}Index`)
			: (input.indexPath ?? '');
	// The entry the browser loads, under the app's `basePath`.
	const resolvedIndexPath = clientNone ? '' : withBasePath(deferredIndexPath);
	const resolvedOptions = input;
	const resolvedPagePath =
		deferredAssets && input.pagePath === ''
			? deferredAssets.lookup(deferredAssets.name)
			: input.pagePath;
	if (resolvedPagePath === '' || (!clientNone && resolvedIndexPath === '')) {
		const missingName = deferredAssets?.name || 'Page';
		const missingKey =
			resolvedPagePath === '' ? missingName : `${missingName}Index`;
		throw new Error(`Asset "${missingKey}" not found in manifest.`);
	}
	const userProps = input.props;
	const request = input.request ?? getCurrentAbsoluteRequest();
	const requestPathname = resolveRequestPathname(request);
	// Auto-inject `url` from the request when the caller didn't already
	// pass one in props. Lets users wire `<Router url={url}>` just by
	// forwarding `request` instead of unwrapping it themselves.
	const resolvedProps =
		requestPathname !== undefined &&
		(!isRecord(userProps) || !('url' in userProps))
			? {
					...(userProps ?? {}),
					url: requestPathname
				}
			: userProps;
	const pageId =
		input.__absoluteMobile?.pageId ?? derivePageName(resolvedPagePath);
	span.setAttribute(ABS_RENDER_ATTRS.page, derivePageName(resolvedPagePath));
	const currentContract =
		input.__absoluteMobile?.contract ??
		`svelte:${pageId}:${ABSOLUTE_MOBILE_PAGE_PROTOCOL_VERSION}`;
	const mobileResponse = finalizeAbsoluteMobilePage({
		compatibility: {
			framework: 'svelte',
			pageId,
			representations: [
				{ contract: currentContract, mapProps: (props) => props }
			],
			runtimes: [String(ABSOLUTE_MOBILE_PAGE_PROTOCOL_VERSION)]
		},
		props: resolvedProps ?? Object.create(null),
		request,
		// `<Hydrate never>` regions, for a page given new data in place:
		// the page is rendered as a document and only the regions kept.
		regions: () =>
			regionsOfDocument(async () =>
				renderSveltePageRequest(
					{
						...input,
						request: request ? documentRequestFor(request) : request
					},
					span
				)
			),
		// Web route data: the assets a hovered `<Link>` warms before the
		// click, read back out of the head content this handler is about
		// to render.
		route: () => {
			const head = withDeferredStylesheets(
				input.headContent ?? '',
				deferredAssets
			);
			const title = readHeadTitle(head);

			return {
				assets: {
					css: readHeadStylesheets(head),
					...(clientNone ? {} : { index: resolvedIndexPath })
				},
				...(title ? { head: { title } } : {})
			};
		}
	});
	if (mobileResponse) return mobileResponse;

	try {
		const spaNotFound = await renderSpaNotFound(
			'svelte',
			derivePageName(resolvedPagePath),
			request
		);
		if (spaNotFound) return withPageCacheHeaders(spaNotFound, request);
		if (input.ssr === false)
			return withPageCacheHeaders(
				await clientOnlySveltePage({
					head: withDeferredStylesheets(
						resolvedOptions?.headContent ?? '',
						deferredAssets
					),
					indexPath: resolvedIndexPath,
					label: input.pagePath,
					pagePath: resolvedPagePath,
					props: resolvedProps
				}),
				request
			);
		const handlerCallsite =
			resolvedOptions?.collectStreamingSlots === true
				? undefined
				: (getCurrentRouteRegistrationCallsite() ??
					captureStreamingSlotWarningCallsite());
		const renderPageResponse = async () => {
			const resolvePageComponent =
				async (): Promise<ResolvedSveltePage> => {
					const loadCompiledSourcePath = async (
						sourcePath: string
					): Promise<ResolvedSveltePage> => {
						const compiledModulePath =
							await compileSvelteServerModule(sourcePath);
						const loadedModule: unknown = await import(
							compiledModulePath
						);
						const loadedComponent =
							readDefaultExport(loadedModule) ?? loadedModule;
						if (!isGenericSvelteComponent(loadedComponent)) {
							throw new Error(
								`Invalid compiled Svelte page module: ${sourcePath}`
							);
						}

						return {
							component: loadedComponent,
							hasIslands: readHasIslands(loadedModule)
						};
					};

					const importedPageModule: unknown =
						await importServerPage(resolvedPagePath);
					const importedPageComponent =
						readDefaultExport(importedPageModule) ??
						importedPageModule;

					if (
						typeof importedPageComponent === 'string' &&
						importedPageComponent.endsWith('.svelte')
					) {
						return loadCompiledSourcePath(importedPageComponent);
					}

					if (!isGenericSvelteComponent(importedPageComponent)) {
						throw new Error(
							`Invalid Svelte page module: ${resolvedPagePath}`
						);
					}

					return {
						component: importedPageComponent,
						hasIslands: readHasIslands(importedPageModule)
					};
				};

			const { renderToReadableStream } =
				await import('./renderToReadableStream');
			const resolvedPage = await resolvePageComponent();

			// Inline per-page compiled CSS so scoped styles ship in the
			// SSR head instead of loading after client hydration. Bun's
			// .svelte loader emits a sibling .css next to each SSR JS
			// during the server bundle pass; we read it here and stitch
			// it into headContent. See utils/inlinePageCss.
			const siblingCss = await readSiblingCss(resolvedPagePath);
			const cssBlock = siblingCss
				? `<style data-absolute-page-css${nonceAttr()}>${siblingCss}</style>`
				: '';
			const composedHeadContent = `${cssBlock}${withDeferredStylesheets(
				resolvedOptions?.headContent ?? '',
				deferredAssets
			)}`;

			// The Svelte router's guards and lazy routes are awaited between
			// render passes; a guard's redirect / cancel ends the request here.
			const routerSsr = createSvelteRouterSsr(request);
			const stream = await renderToReadableStream(
				resolvedPage.component,
				resolvedProps,
				{
					bodyContent: resolvedOptions?.bodyContent,
					context: routerSsr.context,
					headContent: composedHeadContent,
					settle: routerSsr.settle,
					// A page that does not hydrate loads no entry and needs
					// none of what hydration reads; its props stay on the
					// server, so they need not be serializable.
					bootstrapScriptContent: () =>
						clientNone
							? ''
							: `${BROWSER_TRANSLATION_BASELINE_SCRIPT}window.__ABS_SLOT_HYDRATION_PENDING__=true;${routerSsr.bootstrapScript()}window.__INITIAL_PROPS__=${serializeInitialProps(
									resolvedProps,
									`The Svelte page ${input.pagePath}`
								)};${resolvedIndexPath ? `import(${JSON.stringify(resolvedIndexPath)});` : ''}`
				}
			);
			const routerResponse = routerSsr.response();
			if (routerResponse) return routerResponse;

			// Svelte renders the whole document before its first byte (the
			// stream only chunks it), so the island context (manifest,
			// bootstrap, and the stylesheets of exactly the islands the
			// page renders) goes into its head from the finished HTML.
			const rendered = await new Response(stream).text();
			const html = injectIslandPageContext(
				clientNone
					? await withServerOnlyPageHead(rendered, 'svelte')
					: rendered,
				{ hasIslands: resolvedPage.hasIslands ? true : undefined }
			);

			// A route's `load` failed and its `error` snippet was shown.
			const status = routerSsr.status();

			return new Response(html, {
				headers: streamingPageHeaders(),
				...(status === undefined ? {} : { status })
			});
		};

		const pageResponse = await runWithStreamingSlotWarningScope(
			() =>
				resolvedOptions?.collectStreamingSlots === true
					? withRegisteredStreamingSlots(renderPageResponse, {
							...resolvedOptions,
							runtimePlacement:
								resolvedOptions.runtimePlacement ?? 'body'
						})
					: renderPageResponse(),
			{ handlerCallsite }
		);

		return withPageCacheHeaders(pageResponse, request, {
			bufferStreamForEtag: input.bufferStreamForEtag
		});
	} catch (error) {
		// A 404 or redirect the page threw while it rendered (core/pageSignal.ts).
		const signalled = answerPageSignal(error);
		if (signalled) return signalled;
		console.error('[SSR] Svelte render error:', error);
		reportServerError({ error, framework: 'svelte', kind: 'page' });

		const pageName = derivePageName(resolvedPagePath);
		const conventionResponse = await renderConventionError(
			'svelte',
			pageName,
			error
		);
		if (conventionResponse) {
			return withPageCacheHeaders(conventionResponse, request);
		}

		return withPageCacheHeaders(
			new Response(ssrErrorPage('svelte', error), {
				headers: { 'Content-Type': HTML_CONTENT_TYPE },
				status: 500
			}),
			request
		);
	}
};
