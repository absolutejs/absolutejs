import { importServerPage } from '../core/importServerPage';
import { markPageHydrates } from '../utils/scriptHydrationRef';
import { guardProbeAnswer } from '../core/guardProbe';
import { documentRequestFor, regionsOfDocument } from '../core/hydrateRegion';
import { answerPageSignal } from '../core/pageSignal';
import { CLIENT_RENDER_MODE_SCRIPT } from '../core/clientOnlyPage';
import { nonceAttr, readCspNonce } from '../utils/cspNonceRef';
import type {
	PageSsrOption,
	PageTypeRequired
} from '../../types/pageRendering';
import { requestRenderUrl } from '../utils/requestRenderUrl';
import { htmlLangAttributes } from '../utils/localeRef';
import { AsyncLocalStorage } from 'node:async_hooks';
import { lstat, mkdir, readlink, symlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { EnvironmentProviders, Provider, Type } from '@angular/core';
import {
	BASE_36_RADIX,
	HTML_CONTENT_TYPE,
	RANDOM_ID_END_INDEX
} from '../constants';
import {
	injectIslandContextForClientRender,
	injectIslandPageContext
} from '../core/islandPageContext';
import { readHeadStylesheets, readHeadTitle } from '../core/routeAssets';
import { injectInlineCss, readSiblingCss } from '../utils/inlinePageCss';
import { ssrErrorPage } from '../utils/ssrErrorPage';
import {
	derivePageName,
	renderConventionError
} from '../utils/resolveConvention';
import { setSsrContextGetter } from '../utils/registerClientScript';
import { getAngularDeps } from './angularDeps';
import { resolveLocalizedAngularPage } from './localize';
import { withLocalizePayload } from './localizePayload';
import { buildServerAnimationProviders } from './animationProviders';
import { buildRouterRedirectProviders } from './routerRedirectProviders';
import { resolveRequestBaseHref } from './baseHref';
import {
	getBasePath,
	withBasePath,
	withBasePathHeadTags
} from '../utils/basePath';
import { withLinkBasePath } from '../utils/linkBasePath';
import {
	renderSpaNotFound,
	renderSpaNotFoundResponse
} from '../utils/spaRouteManifest';
import { isUnmatchedColocatedRoute } from './colocatedRouteMatch';
import { lowerAngularServerIslands } from './lowerServerIslands';
import { getCurrentRouteRegistrationCallsite } from '../core/devRouteRegistrationCallsite';
import {
	devBuildErrorResponse,
	getCurrentAbsoluteRequest,
	getCurrentAbsoluteRoute,
	resolveDeferredPageAssets,
	withDeferredStylesheets
} from '../core/requestContext';
import type { AbsoluteMobileBuildPageMetadata } from '../mobile/buildMetadata';
import {
	ABSOLUTE_MOBILE_PAGE_PROTOCOL_VERSION,
	finalizeAbsoluteMobilePage
} from '../mobile/pageProtocol';
import { getSsrSanitizer, resetSsrSanitizer } from './ssrSanitizer';
import { withPageCacheHeaders } from '../core/pageResponseCache';
import { eventDispatchContractScript } from './eventDispatchContract';
import {
	type StreamingSlotEnhancerOptions,
	withRegisteredStreamingSlots
} from '../core/responseEnhancers';
import {
	captureStreamingSlotWarningCallsite,
	runWithStreamingSlotWarningScope
} from '../core/streamingSlotWarningScope';
import {
	buildProviders,
	cacheRouteData,
	injectSsrScripts,
	renderAngularApp,
	resolveSelector
} from './ssrRender';
import {
	isDevelopmentRuntime,
	isProductionRuntime
} from '../utils/runtimeMode';
import { reportServerError } from '../core/errorReporter';
import { withServerOnlyPageHead } from '../core/serverOnlyPageHmr';
import { ABS_RENDER_ATTRS, withRenderSpan } from '../core/renderTracing';
import type { RenderSpan } from '../../types/tracing';

type AngularPageRenderOptions = PageSsrOption &
	StreamingSlotEnhancerOptions & {
		collectStreamingSlots?: boolean;
	};
/** True when the request-context type has no required keys — used to
 *  flip the `requestContext` argument between required and optional.
 *  Pages whose `Context` has only optional fields (or where the caller
 *  passes no generic at all) can omit `requestContext`. */
type HasNoRequiredContextKeys<Ctx> = keyof Ctx extends never
	? true
	: Partial<Ctx> extends Ctx
		? true
		: false;
/** Whether the page hydrates.
 *  - `'auto'` (default): the page's entry (`indexPath`) loads in the
 *    browser and Angular hydrates the whole page.
 *  - `'none'`: rendered on the server only. No page JavaScript ships,
 *    nothing on the page hydrates except its islands, and neither the
 *    request context nor the base href is sent, so `indexPath` is not
 *    needed. For a page whose interactivity is all in islands
 *    (docs/ISLAND_SLOTS_PLAN.md). In dev the page gets the small HMR
 *    client HTML pages get, and an edit to it reloads it. */
type AngularPageClientMode =
	| { client: 'none'; indexPath?: string }
	| { client?: 'auto'; indexPath: string };

export type AngularPageRequestInput<Ctx = unknown> =
	/* No type argument: nothing to check `requestContext` against. */
	([Ctx] extends [never]
		? PageTypeRequired<"Give handleAngularPageRequest the page's request context type: handleAngularPageRequest<Page.Context>({ … }), or handleAngularPageRequest<NoRequestContext>({ … }) for a page that reads none.">
		: unknown) &
		AngularPageRenderOptions &
		AngularPageClientMode & {
			/** @internal Build-generated mobile identity. Application code must not set this. */
			__absoluteMobile?: AbsoluteMobileBuildPageMetadata;
			headTag?: `<head>${string}</head>`;
			pagePath: string;
			/** The incoming request. When provided, its URL is forwarded to
			 *  Angular's `renderApplication`, so `LocationStrategy.path()` and
			 *  Angular Router both see the real URL instead of `/`. Without it,
			 *  Router-based pages can't match anything but the root route. */
			request?: Request;
			/** Mutable response init made available through Angular's RESPONSE_INIT token. */
			responseInit?: ResponseInit;
			/** Extra per-request providers merged in on top of the page
			 *  module's bundled providers (`appProviders` + `provideRouter` +
			 *  `APP_BASE_HREF`) at SSR bootstrap. Use for handler-scoped DI
			 *  values that depend on the request — e.g. a tenant-specific
			 *  feature-flag service, a per-request HTTP interceptor token,
			 *  or test-only overrides. The same Angular module instance is
			 *  shared (the backend resolves `@angular/core` through the same
			 *  `node_modules` Bun cache key as the rebuilt page bundle), so
			 *  tokens declared here interop with the bundled providers.
			 *
			 *  **SSR-only.** The browser bundle doesn't see these — the
			 *  client picks up only the providers baked into the page
			 *  module. If the same provider must run on both sides, add it
			 *  to `absolute.config.ts > angular.providers` instead. */
			providers?: ReadonlyArray<Provider | EnvironmentProviders>;
			/** Sitemap metadata for this route. Statically read from the handler
			 *  source at registration time, so only literal-object values are
			 *  honoured. For finer control use `Route.data.sitemap` in the
			 *  page's `Routes` config, or `sitemap.overrides` in `absolute.config.ts`. */
			sitemap?: import('../../types/sitemap').PageHandlerSitemapMetadata;
		} & ([Ctx] extends [never]
			? { requestContext?: unknown }
			: HasNoRequiredContextKeys<Ctx> extends true
				? { requestContext?: NoInfer<Ctx> }
				: { requestContext: NoInfer<Ctx> });
const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

const isAngularComponent = (value: unknown): value is Type<unknown> =>
	typeof value === 'function';

/** True when a standalone component imports `RouterOutlet` (i.e. its template
 *  hosts `<router-outlet>`). Used to pick the page root among co-located
 *  components: the routed children don't import the outlet, the host does.
 *  Matched by selector string rather than class identity so it survives
 *  duplicate `@angular/router` module instances. */
const componentHostsRouterOutlet = (component: Type<unknown>) => {
	const componentDef: unknown = Reflect.get(component, 'ɵcmp');
	if (!isRecord(componentDef)) return false;

	const rawDependencies = componentDef.dependencies;
	const dependencies =
		typeof rawDependencies === 'function'
			? Reflect.apply(rawDependencies, undefined, [])
			: rawDependencies;
	if (!Array.isArray(dependencies)) return false;

	return dependencies.some((dependency) => {
		if (
			dependency === null ||
			(typeof dependency !== 'object' && typeof dependency !== 'function')
		)
			return false;
		const directiveDef: unknown =
			Reflect.get(dependency, 'ɵdir') ?? dependency;
		if (!isRecord(directiveDef)) return false;
		const { selectors } = directiveDef;

		return (
			Array.isArray(selectors) &&
			JSON.stringify(selectors).includes('router-outlet')
		);
	});
};

/** Walks the page module looking for the component to render. The
 *  canonical export is a single `export class FooComponent` — page
 *  modules need no `defineAngularPage` wrapper, no `export default`,
 *  and no `page` symbol. When the module exports several Angular
 *  components (e.g., a router-outlet page with co-located sub-route
 *  components), the page-level component is whichever is declared
 *  last — sub-route components have to be declared before the
 *  routes table that references them. `export default Component`
 *  remains as an explicit override if someone wants to short-circuit
 *  the heuristic. */
const resolvePageComponent = (pageModule: Record<string, unknown>) => {
	const defaultExport = pageModule.default;
	if (isAngularComponent(defaultExport)) {
		return defaultExport;
	}

	const components = Object.values(pageModule).filter(isAngularComponent);
	if (components.length <= 1) {
		return components[0];
	}

	// Multiple components (a router-outlet host plus co-located routed
	// children). The "page-level component is whichever is declared last"
	// heuristic can't be honored here: a module namespace exposes its keys
	// alphabetically, not in declaration order. Pick the component that hosts
	// the router-outlet — that's the page root; the rest are routed children.
	const outletHosts = components.filter(componentHostsRouterOutlet);
	if (outletHosts.length === 1) {
		return outletHosts[0];
	}

	return components.at(-1);
};

// `@angular/compiler` is required at request time only in dev, where
// `compileAngularFileJIT` produces partial declarations that need the
// compiler facade to link. In production every partial has already been
// linked at build time by the linker plugin, so the compiler isn't loaded
// or shipped.
let compilerImportPromise: Promise<unknown> | null = null;
const ensureAngularCompiler = () => {
	if (isProductionRuntime()) return Promise.resolve();
	if (!compilerImportPromise) {
		// §1.1 — bare specifier in dev so Bun shares one cached module
		// with bundled server pages (which also import bare `@angular/*`
		// after the server-vendor rewrite was disabled).
		compilerImportPromise = import('@angular/compiler');
	}

	return compilerImportPromise;
};

const readAngularPageModule = (value: unknown) =>
	isRecord(value) ? value : null;

export const resolveAngularSsrOutDir = (
	projectRoot = process.cwd(),
	configuredOutDir = process.env.ABSOLUTE_ANGULAR_SSR_OUTDIR
) =>
	configuredOutDir ??
	join(projectRoot, '.absolutejs', 'runtime', 'angular-ssr');

const createAngularRuntimeCacheBuster = () =>
	`${Date.now().toString(BASE_36_RADIX)}.${Math.random()
		.toString(BASE_36_RADIX)
		.substring(2, RANDOM_ID_END_INDEX)}`;

const existingNodeModulesLinkMatches = async (
	nodeModulesLink: string,
	expectedTarget: string
) => {
	try {
		const stats = await lstat(nodeModulesLink);
		if (!stats.isSymbolicLink()) {
			throw new Error(
				`Refusing non-symlink Angular SSR dependency path: ${nodeModulesLink}`
			);
		}
		const target = resolve(
			dirname(nodeModulesLink),
			await readlink(nodeModulesLink)
		);
		if (target !== expectedTarget) {
			throw new Error(
				`Refusing Angular SSR dependency link outside this project: ${target}`
			);
		}

		return true;
	} catch (error) {
		if (
			error instanceof Error &&
			'code' in error &&
			error.code === 'ENOENT'
		) {
			return false;
		}
		throw error;
	}
};

export const ensureAngularSsrNodeModules = async (
	outDir: string,
	projectRoot = process.cwd(),
	hasConfiguredOutDir = Boolean(process.env.ABSOLUTE_ANGULAR_SSR_OUTDIR)
) => {
	const outRoot = resolve(dirname(dirname(outDir)));
	const nodeModulesLink = join(outRoot, 'node_modules');
	if (hasConfiguredOutDir) {
		return;
	}
	const expectedTarget = resolve(projectRoot, 'node_modules');
	if (nodeModulesLink === expectedTarget) {
		return;
	}
	if (await existingNodeModulesLinkMatches(nodeModulesLink, expectedTarget)) {
		return;
	}

	await mkdir(outRoot, { recursive: true });
	try {
		await symlink(expectedTarget, nodeModulesLink, 'dir');
	} catch (error) {
		if (!(error instanceof Error) || !('code' in error)) throw error;
		if (error.code !== 'EEXIST') throw error;
		await existingNodeModulesLinkMatches(nodeModulesLink, expectedTarget);
	}
};

const resolveRuntimeAngularModulePath = async (pagePath: string) => {
	if (!pagePath.endsWith('.ts')) {
		// In dev, the manifest points at `.ssr.js` / `.js` bundles whose
		// path stays stable across rebuilds (no content-hash in the
		// filename). After a tier-0 bundle rebuild, the file content
		// changes but the URL doesn't — so `await import(url)` returns
		// Bun's cached module and SSR serves pre-edit bytes. Use the
		// file's mtime as a cacheBuster so a fresh write cracks the
		// import cache while unchanged files keep their cached module.
		// In production, NODE_ENV !== 'development' skips the stat and
		// avoids the per-request filesystem hit.
		if (isDevelopmentRuntime()) {
			try {
				const { stat } = await import('node:fs/promises');
				const stats = await stat(pagePath);

				return {
					cacheBuster: stats.mtimeMs.toString(BASE_36_RADIX),
					path: pagePath
				};
			} catch {
				return { cacheBuster: undefined, path: pagePath };
			}
		}

		return {
			cacheBuster: undefined,
			path: pagePath
		};
	}

	const outDir = resolveAngularSsrOutDir();
	await ensureAngularSsrNodeModules(outDir);
	const { compileAngularFileJIT } = await import('../build/angularPageCompiler');
	const cacheBuster = createAngularRuntimeCacheBuster();
	const outputs = await compileAngularFileJIT(
		pagePath,
		outDir,
		process.cwd(),
		undefined,
		cacheBuster
	);
	const expectedFileName = basename(pagePath).replace(/\.ts$/, '.js');

	const runtimePagePath =
		outputs.find((output) => output.endsWith(`/${expectedFileName}`)) ??
		outputs.find((output) => output.endsWith(`\\${expectedFileName}`)) ??
		outputs[0] ??
		pagePath;

	return {
		cacheBuster,
		path: runtimePagePath
	};
};

const buildRuntimeModuleSpecifier = (
	modulePath: string,
	cacheBuster?: string
) => {
	if (!cacheBuster) {
		return modulePath;
	}

	// A plain path: Bun ignores the query of a `file:` URL, so a URL would
	// return the module it already loaded.
	return `${modulePath}?t=${encodeURIComponent(cacheBuster)}`;
};

const withHtmlContentType = (responseInit: ResponseInit = {}) => {
	const headers = new Headers(responseInit.headers);
	if (!headers.has('Content-Type')) {
		headers.set('Content-Type', HTML_CONTENT_TYPE);
	}

	return { ...responseInit, headers };
};

const resolveRequestRenderUrl = (request: Request | undefined) =>
	requestRenderUrl(request) ?? '/';

const angularSsrContext = new AsyncLocalStorage<string>();
setSsrContextGetter(() => angularSsrContext.getStore());

export const handleAngularPageRequest = async <Ctx = never>(
	input: AngularPageRequestInput<Ctx>
) =>
	// A guard probe stops here: every guard let it through (guardProbe.ts).
	guardProbeAnswer() ??
	withRenderSpan(
		'render.page',
		{ framework: 'angular', phase: 'page' },
		(span) => renderAngularPageRequest(input, span)
	);

/* Typed, so the page's own render can call it for its regions without
 * the page's type depending on itself. */
const renderDocument: <Page>(
	input: AngularPageRequestInput<Page>,
	span: RenderSpan
) => Promise<Response> = async (input, span) =>
	renderAngularPageRequest(input, span);

const renderAngularPageRequest = async <Page = unknown>(
	input: AngularPageRequestInput<Page>,
	span: RenderSpan
) => {
	const requestId = `angular_${Date.now()}_${Math.random().toString(BASE_36_RADIX).substring(2, RANDOM_ID_END_INDEX)}`;
	const request = input.request ?? getCurrentAbsoluteRequest();
	// Pages mounted under a wildcard route (`/portal/*`) need
	// `APP_BASE_HREF` set to the mount, or the router matches against the
	// full path. Read it from the route Elysia matched for this request so
	// it works wherever the handler call is written, including inside a
	// helper function the build-time scan can't see through.
	const runtimeBaseHref = resolveRequestBaseHref(
		getCurrentAbsoluteRoute(request),
		request
	);
	/* Under the app's `basePath` the router's base is the address the
	 * browser is at: the prefix, then the mount (utils/linkBasePath.ts).
	 * `routerLink` renders hrefs under it, and the server renders the
	 * browser's address (`browserRenderUrl`) so the router takes the same
	 * base off it that it will in the browser. Without a prefix this is
	 * the mount alone, as before. */
	const appBasePath = getBasePath();
	const prefixedBaseHref = runtimeBaseHref
		? withLinkBasePath(runtimeBaseHref, appBasePath)
		: `${appBasePath}/`;
	const routerBaseHref =
		appBasePath === '' ? runtimeBaseHref : prefixedBaseHref;
	// Dev on-demand pages: `asset()` returned `''` for a page that has not
	// been built yet. Build it now and re-read the manifest; otherwise fall
	// through to the manifest error so the overlay shows the real cause.
	const clientNone = input.client === 'none';
	// A page that hydrates runs its `<Script>`s in the browser
	// (client/scriptLoader.ts); one that does not is sent them live.
	if (!clientNone) markPageHydrates();
	if (clientNone && input.ssr === false)
		throw new Error(
			"An Angular page cannot set both `client: 'none'` and `ssr: false`: one renders nothing in the browser, the other nothing on the server."
		);
	const deferredAssets =
		input.pagePath === '' || (!clientNone && input.indexPath === '')
			? await resolveDeferredPageAssets()
			: null;
	const buildFailure = devBuildErrorResponse('angular', deferredAssets);
	if (buildFailure) return buildFailure;
	const deferredPagePath =
		deferredAssets && input.pagePath === ''
			? deferredAssets.lookup(deferredAssets.name)
			: input.pagePath;
	const lookedUpIndexPath =
		deferredAssets && input.indexPath === ''
			? deferredAssets.lookup(`${deferredAssets.name}Index`)
			: (input.indexPath ?? '');
	const deferredIndexPath = clientNone ? '' : lookedUpIndexPath;
	const pageName = deferredAssets?.name ?? derivePageName(deferredPagePath);
	/* Named on the span once it is known: the span opens before the
	 * manifest and the page are resolved, which is work worth having inside
	 * it. */
	if (pageName !== '') span.setAttribute(ABS_RENDER_ATTRS.page, pageName);
	if (deferredPagePath === '' || (!clientNone && deferredIndexPath === '')) {
		const missingName = pageName || 'Page';
		throw new Error(
			`Asset "${deferredPagePath === '' ? missingName : `${missingName}Index`}" not found in manifest.`
		);
	}
	const pageId = input.__absoluteMobile?.pageId ?? pageName;
	const currentContract =
		input.__absoluteMobile?.contract ??
		`angular:${pageId}:${ABSOLUTE_MOBILE_PAGE_PROTOCOL_VERSION}`;
	const mobileResponse = finalizeAbsoluteMobilePage({
		compatibility: {
			framework: 'angular',
			pageId,
			representations: [
				{ contract: currentContract, mapProps: (props) => props }
			],
			runtimes: [String(ABSOLUTE_MOBILE_PAGE_PROTOCOL_VERSION)]
		},
		props: isRecord(input.requestContext)
			? input.requestContext
			: Object.create(null),
		request,
		status: input.responseInit?.status,
		// `@defer (hydrate never)` regions, for a page given new data in
		// place: the page is rendered as a document and only the regions
		// kept.
		regions: () =>
			regionsOfDocument(async () =>
				renderDocument(
					{
						...input,
						request: request ? documentRequestFor(request) : request
					},
					span
				)
			),
		// Web route data: the assets a hovered `<Link>` warms before the
		// click, read back out of the head this handler is about to
		// render.
		route: () => {
			const head = withDeferredStylesheets(
				input.headTag ?? '',
				deferredAssets
			);
			const title = readHeadTitle(head);

			return {
				assets: {
					css: readHeadStylesheets(head),
					...(clientNone ? {} : { index: deferredIndexPath })
				},
				...(title ? { head: { title } } : {})
			};
		}
	});
	if (mobileResponse) return mobileResponse;

	return angularSsrContext.run(requestId, async () => {
		const spaNotFound = await renderSpaNotFound(
			'angular',
			pageName,
			request
		);
		if (spaNotFound) return withPageCacheHeaders(spaNotFound, request);
		await ensureAngularCompiler();

		// The base path's tags first: its import map has to precede any
		// module script in the head.
		const userHeadTag = withBasePathHeadTags(
			withDeferredStylesheets(
				input.headTag ?? '<head></head>',
				deferredAssets
			),
			readCspNonce()
		);
		// The entry the browser loads, under the app's `basePath`.
		const resolvedIndexPath = withBasePath(deferredIndexPath);
		const options = input;
		const resolvedPagePath = deferredPagePath;
		const maybeRequestContext = input.requestContext;
		const responseInit = input.responseInit ?? {};
		const resolvedUrl = withLinkBasePath(
			resolveRequestRenderUrl(request),
			appBasePath
		);

		// Inline per-page compiled CSS so scoped component styles ship in
		// the SSR head instead of loading after client hydration. Bun's
		// Angular client bundle emits a sibling .css next to each SSR
		// JS; we read it here and splice <style> before </head>.
		// See utils/inlinePageCss.
		const siblingCss = await readSiblingCss(resolvedPagePath);
		// `angular.localize`: the request locale's translated copy of the
		// page, and the translations the browser needs (localize.ts).
		const localizedPage =
			await resolveLocalizedAngularPage(resolvedPagePath);
		const resolvedHeadTag = withLocalizePayload(
			injectInlineCss(userHeadTag, siblingCss),
			localizedPage.payload
		);

		// Cache requestContext + headTag for HMR replay — strip query
		// strings so cache-busted HMR paths match the original manifest path.
		cacheRouteData(resolvedPagePath, {
			headTag: resolvedHeadTag,
			requestContext: maybeRequestContext
		});

		if (input.ssr === false) {
			/* No root element is written: the generated bootstrap reads
			 * the component's selector from its own definition and adds
			 * the element when the document has none, so the server
			 * need not load the page module to learn it. The request
			 * context, base href and entry go in exactly as for a
			 * rendered page, through the same injection. */
			const shell = injectSsrScripts(
				`<!DOCTYPE html><html${htmlLangAttributes()}>${resolvedHeadTag}<body><script${nonceAttr()}>${CLIENT_RENDER_MODE_SCRIPT}</script></body></html>`,
				requestId,
				resolvedIndexPath,
				maybeRequestContext,
				routerBaseHref
			);

			return withPageCacheHeaders(
				new Response(
					injectIslandContextForClientRender(shell),
					withHtmlContentType(responseInit)
				),
				request
			);
		}

		try {
			const handlerCallsite =
				options?.collectStreamingSlots === true
					? undefined
					: (getCurrentRouteRegistrationCallsite() ??
						captureStreamingSlotWarningCallsite());
			const baseDeps = await getAngularDeps();
			const runtimePagePath = await resolveRuntimeAngularModulePath(
				localizedPage.modulePath
			);
			const importedPageModule: unknown = await importServerPage(
				buildRuntimeModuleSpecifier(
					runtimePagePath.path,
					runtimePagePath.cacheBuster
				)
			);
			const pageModule = readAngularPageModule(importedPageModule);
			if (!pageModule) {
				throw new Error(
					`Invalid Angular page module: ${resolvedPagePath}`
				);
			}
			const PageComponent = resolvePageComponent(pageModule);
			if (!isAngularComponent(PageComponent)) {
				throw new Error(
					`Angular page module must export an Angular component: ${resolvedPagePath}`
				);
			}
			if (
				isUnmatchedColocatedRoute({
					handlerProviders: input.providers,
					pageModule,
					request,
					route: getCurrentAbsoluteRoute(request),
					runtimeBaseHref
				})
			) {
				return withPageCacheHeaders(
					await renderSpaNotFoundResponse(request),
					request
				);
			}
			const renderPageResponse = async () => {
				const hasIslands =
					typeof pageModule.__ABSOLUTE_PAGE_HAS_ISLANDS__ ===
					'boolean'
						? pageModule.__ABSOLUTE_PAGE_HAS_ISLANDS__
						: false;
				const usesLegacyAnimations =
					pageModule.__ABSOLUTE_PAGE_USES_LEGACY_ANIMATIONS__ ===
					true;

				const deps = baseDeps;

				const selector = resolveSelector(
					deps,
					resolvedPagePath,
					PageComponent
				);

				// `lang` and `dir` from the request's locale, as Svelte's
				// and Vue's renderers do.
				/* The event-replay contract script goes in the shell, first
				 * in <body>: Angular looks for it by id while rendering and
				 * removes the replay machinery when it is missing. */
				const htmlString = `<!DOCTYPE html><html${htmlLangAttributes()}>${resolvedHeadTag}<body>${eventDispatchContractScript()}<${selector}></${selector}></body></html>`;

				resetSsrSanitizer();
				const sanitizer = getSsrSanitizer(deps);
				// Page-level providers are bundled into the page server
				// output by `compileAngular`'s providers-injection step:
				// it appends `export const providers = [...appProviders,
				// provideRouter(routes, ...), { APP_BASE_HREF }]` at
				// build time, so the page module already carries its
				// full DI list (including the inferred APP_BASE_HREF
				// for sub-router mounts). The SSR handler just reads
				// `pageModule.providers` and stacks framework-level
				// extras (redirect providers + server animations) on
				// top. No runtime dynamic import, no per-request URL
				// match against a route-mounts map, single
				// `@angular/core` instance across page + providers.
				const pageProvidersExport = Reflect.get(
					pageModule,
					'providers'
				);
				const pageProviders: ReadonlyArray<
					Provider | EnvironmentProviders
				> = Array.isArray(pageProvidersExport)
					? pageProvidersExport
					: [];
				// Per-request `providers` from the handler call sit on top
				// of the bundled page providers and below the framework
				// extras, so a handler-call override beats `appProviders`
				// (last-provider-wins via Angular's DI lookup) but the
				// framework providers — redirect + server animations —
				// always own their slots.
				const handlerCallProviders: ReadonlyArray<
					Provider | EnvironmentProviders
				> = Array.isArray(input.providers) ? input.providers : [];
				// The runtime base href sits after the page providers so it
				// beats the build-time inferred one, and before the
				// handler-call providers so an explicit override still wins.
				const baseHrefProviders: Provider[] = routerBaseHref
					? [
							{
								provide: deps.APP_BASE_HREF,
								useValue: routerBaseHref
							}
						]
					: [];
				const combinedProviders = [
					...(await buildRouterRedirectProviders(deps, responseInit)),
					...pageProviders,
					...baseHrefProviders,
					...handlerCallProviders,
					...(await buildServerAnimationProviders(
						usesLegacyAnimations
					))
				];
				const providers = buildProviders(
					deps,
					sanitizer,
					request,
					maybeRequestContext,
					responseInit,
					combinedProviders
				);

				const rawHtml: string = await renderAngularApp(
					deps,
					PageComponent,
					providers,
					htmlString,
					resolvedUrl
				);
				const shouldProcessIslands =
					hasIslands || rawHtml.includes('<absolute-island');
				const htmlWithLoweredIslands = shouldProcessIslands
					? await lowerAngularServerIslands(rawHtml)
					: rawHtml;

				// A page that does not hydrate gets none of what the client
				// app reads: no entry, request context or base href.
				const withScripts = injectSsrScripts(
					htmlWithLoweredIslands,
					requestId,
					resolvedIndexPath,
					clientNone ? undefined : maybeRequestContext,
					clientNone ? null : routerBaseHref
				);
				const html = injectIslandPageContext(
					clientNone
						? await withServerOnlyPageHead(withScripts, 'angular')
						: withScripts,
					{ hasIslands: shouldProcessIslands }
				);

				return new Response(html, withHtmlContentType(responseInit));
			};

			const pageResponse = await runWithStreamingSlotWarningScope(
				() =>
					options?.collectStreamingSlots === true
						? withRegisteredStreamingSlots(
								renderPageResponse,
								options
							)
						: renderPageResponse(),
				{ handlerCallsite }
			);

			return withPageCacheHeaders(pageResponse, request);
		} catch (error) {
			// A 404 or redirect the page threw while it rendered (core/pageSignal.ts).
			const signalled = answerPageSignal(error);
			if (signalled) return signalled;
			console.error('[SSR] Angular render error:', error);
			reportServerError({ error, framework: 'angular', kind: 'page' });

			const conventionResponse = await renderConventionError(
				'angular',
				pageName,
				error
			);
			if (conventionResponse) {
				return withPageCacheHeaders(conventionResponse, request);
			}

			return withPageCacheHeaders(
				new Response(ssrErrorPage('angular', error), {
					headers: { 'Content-Type': HTML_CONTENT_TYPE },
					status: 500
				}),
				request
			);
		}
	});
};
