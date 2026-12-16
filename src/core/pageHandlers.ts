import { guardProbeAnswer } from './guardProbe';
import { HTML_CONTENT_TYPE } from '../constants';
import { file } from 'bun';
import {
	extractDynamicIslands,
	transformCurrentStaticPageHtml
} from '../build/staticIslandPages';
import { translateStaticHtml } from './htmlI18n';
import { withPageCacheHeaders } from './pageResponseCache';
import { extractStaticStreamingTags } from './staticStreaming';
import {
	type StreamingSlotEnhancerOptions,
	withRegisteredStreamingSlots
} from './responseEnhancers';
import { getCurrentAbsoluteRequest } from './requestContext';
import type { AbsoluteMobileBuildPageMetadata } from '../mobile/buildMetadata';
import {
	ABSOLUTE_MOBILE_PAGE_PROTOCOL_VERSION,
	finalizeAbsoluteMobilePage,
	type AbsoluteMobilePageFramework
} from '../mobile/pageProtocol';
import {
	htmlContainsIslands,
	injectIslandPageContext
} from './islandPageContext';
import { injectBrowserTranslationBaseline } from './browserTranslation';
import {
	derivePageName,
	renderConventionError
} from '../utils/resolveConvention';
import { ssrErrorPage } from '../utils/ssrErrorPage';
import { nonceStaticHtml, withHtmxStyleNonce } from './staticHtmlNonce';
import { reportServerError } from './errorReporter';
import { withRenderSpan } from './renderTracing';

export type StaticPageRequestOptions = StreamingSlotEnhancerOptions;

export type HTMLPageRequestOptions = StaticPageRequestOptions & {
	/** @internal Build-generated mobile identity. Application code must not set this. */
	__absoluteMobile?: AbsoluteMobileBuildPageMetadata;
};

type HTMXPageRequestOptions = {
	/** @internal Build-generated mobile identity. Application code must not set this. */
	__absoluteMobile?: AbsoluteMobileBuildPageMetadata;
};

const finalizeStaticMobilePage = (
	framework: Extract<AbsoluteMobilePageFramework, 'html' | 'htmx'>,
	pagePath: string,
	metadata: AbsoluteMobileBuildPageMetadata | undefined
) => {
	const pageId = metadata?.pageId ?? `${framework}:${pagePath}`;
	const contract =
		metadata?.contract ??
		`${framework}:${pageId}:${ABSOLUTE_MOBILE_PAGE_PROTOCOL_VERSION}`;

	return finalizeAbsoluteMobilePage({
		compatibility: {
			framework,
			pageId,
			representations: [{ contract, mapProps: () => ({}) }],
			runtimes: [String(ABSOLUTE_MOBILE_PAGE_PROTOCOL_VERSION)]
		},
		props: {},
		request: getCurrentAbsoluteRequest(),
		// Static pages carry their own asset links in the file the
		// browser is about to fetch, so route data only confirms the
		// route exists and names the page.
		route: { assets: { css: [] } }
	});
};

const handleStaticPageRequest = async (
	pagePath: string,
	options: StaticPageRequestOptions = {},
	settings: {
		enableHTMXStreaming?: boolean;
		enableStaticStreaming?: boolean;
	} = {}
) => {
	const nonced = await nonceStaticHtml(await file(pagePath).text());
	// Dynamic islands are holes, filled per request (dynamicIslands.ts).
	const { html: withHoles, slots: islandSlots } =
		extractDynamicIslands(nonced);
	const html = settings.enableHTMXStreaming
		? await withHtmxStyleNonce(withHoles)
		: withHoles;
	const transformedHtml = await translateStaticHtml(
		await transformCurrentStaticPageHtml(html, settings)
	);
	// A dynamic island arrives later, and needs the island runtime too.
	const hasIslands =
		islandSlots.length > 0 || htmlContainsIslands(transformedHtml);
	const htmlWithTranslationBaseline = hasIslands
		? injectBrowserTranslationBaseline(transformedHtml)
		: transformedHtml;

	/* The request is passed so the response can be compressed and so a
	 * repeat visit can match the ETag. Without it `withPageCacheHeaders`
	 * has no `accept-encoding` to read, which is why static HTML and HTMX
	 * pages came back uncompressed even though the build had already
	 * written a `.br` beside them — the asset plugin that serves those
	 * never sees a page a handler read and returned itself. */
	return withPageCacheHeaders(
		/* Through the slot registry, as a framework page's slots go: a
		 * route's holes fill them, a pre-render keeps the dynamic ones as
		 * holes, and a shell's hole request is handed them. */
		await withRegisteredStreamingSlots(
			() =>
				new Response(
					injectIslandPageContext(htmlWithTranslationBaseline, {
						hasIslands
					}),
					{ headers: { 'Content-Type': HTML_CONTENT_TYPE } }
				),
			{
				...options,
				streamingSlots: [
					...(options.streamingSlots ?? []),
					...islandSlots
				]
			}
		),
		getCurrentAbsoluteRequest()
	);
};

/* A static page that throws (or whose file can't be read) renders the
 * error convention like the framework handlers do: `<Page>.error.html` or
 * `error.html` (from the HTMX pages directory first for HTMX pages), with
 * `{{ stack }}` empty in production, then the built-in error page. */
const renderStaticPageError = async (
	framework: 'html' | 'htmx',
	pagePath: string,
	error: unknown
) => {
	console.error(`[SSR] ${framework.toUpperCase()} page error:`, error);
	reportServerError({
		error,
		framework,
		kind: 'page',
		page: derivePageName(pagePath)
	});
	const conventionResponse = await renderConventionError(
		framework,
		derivePageName(pagePath),
		error
	);

	return withPageCacheHeaders(
		conventionResponse ??
			new Response(ssrErrorPage(framework, error), {
				headers: { 'Content-Type': HTML_CONTENT_TYPE },
				status: 500
			}),
		getCurrentAbsoluteRequest()
	);
};

const renderHTMLPage = async (
	pagePath: string,
	options: HTMLPageRequestOptions | undefined
) => {
	const html = await file(pagePath).text();
	if (extractStaticStreamingTags(html).length > 0) {
		throw new Error(
			`HTML page "${pagePath}" uses <abs-stream-slot>, but HTML pages should pass explicit streamingSlots to handleHTMLPageRequest(...).`
		);
	}

	return handleStaticPageRequest(pagePath, options, {
		enableStaticStreaming: false
	});
};

export const handleHTMLPageRequest = async (
	pagePath: string,
	options?: HTMLPageRequestOptions
) => {
	const mobileResponse = finalizeStaticMobilePage(
		'html',
		pagePath,
		options?.__absoluteMobile
	);
	if (mobileResponse) return mobileResponse;
	// A guard probe stops here: every guard let it through (guardProbe.ts).
	const probed = guardProbeAnswer();
	if (probed) return probed;

	return withRenderSpan(
		'render.page',
		{ framework: 'html', page: derivePageName(pagePath), phase: 'page' },
		async () => {
			try {
				return await renderHTMLPage(pagePath, options);
			} catch (error) {
				/* Reported and rendered as the error convention, so the
				 * span is not failed: the visitor got a page, and the
				 * error reporter is what carries the failure. */
				return renderStaticPageError('html', pagePath, error);
			}
		}
	);
};

const renderHTMXPage = async (pagePath: string) => {
	const html = await file(pagePath).text();
	if (extractStaticStreamingTags(html).length > 0) {
		throw new Error(
			`HTMX page "${pagePath}" uses <abs-stream-slot>, but HTMX pages should use native hx-* fragment requests instead.`
		);
	}

	return handleStaticPageRequest(
		pagePath,
		{},
		{
			enableHTMXStreaming: true,
			enableStaticStreaming: false
		}
	);
};

export const handleHTMXPageRequest = async (
	pagePath: string,
	options: HTMXPageRequestOptions = {}
) => {
	const mobileResponse = finalizeStaticMobilePage(
		'htmx',
		pagePath,
		options.__absoluteMobile
	);
	if (mobileResponse) return mobileResponse;
	// A guard probe stops here: every guard let it through (guardProbe.ts).
	const probed = guardProbeAnswer();
	if (probed) return probed;

	return withRenderSpan(
		'render.page',
		{ framework: 'htmx', page: derivePageName(pagePath), phase: 'page' },
		async () => {
			try {
				return await renderHTMXPage(pagePath);
			} catch (error) {
				return renderStaticPageError('htmx', pagePath, error);
			}
		}
	);
};
