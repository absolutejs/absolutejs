/** SPA child-route CSS resolver.
 *
 *  Each Vue page that registers `export const routes = defineRoutes([...])`
 *  is the SSR entry for an SPA shell. Child routes are lazily imported
 *  (`component: () => import('./Dashboard.vue')...`) so Bun.build emits
 *  them as separate chunks with their own CSS bundles.
 *
 *  Without this resolver, the SSR head only inlines the parent page's
 *  own compiled CSS — when the browser lands on `/portal/dashboard`,
 *  Dashboard's markup paints unstyled until the lazy chunk loads. This
 *  module reads a side manifest the build writes alongside each SPA
 *  page (`<pagePath>.spa.json`), matches the request URL against the
 *  registered child routes, and returns the child-route CSS so the page
 *  handler can inline it next to the parent's. New build manifests instead
 *  point to compact, complete shell-plus-route stylesheets. We include every child
 *  route's CSS for the shell, not just the initially matched route,
 *  because client-side SPA navigations do not make another SSR request
 *  where the next route's extracted CSS could be inlined.
 *
 *  See `core/build.ts` for the build-time side-manifest emission and
 *  `vue/pageHandler.ts` for the call site. */
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';

type SpaRouteEntry = {
	includesShellCss?: boolean;
	originalCssPath?: string;
	/** Vue-router-style path pattern from `defineRoutes` — supports
	 *  `:param` segments. We use a simple matcher (not vue-router's full
	 *  one) since SSR only needs to identify *which* component will
	 *  render, not extract param values. */
	path: string;
	/** Path to the route component's sibling compiled CSS, written by
	 *  core/build.ts. Relative paths are resolved from the side manifest
	 *  directory so compiled binaries can read their extracted runtime
	 *  assets instead of the build machine's absolute paths. Empty string
	 *  means the route has no styles to inline (e.g. a redirect or a
	 *  component that doesn't use `<style scoped>`). */
	cssPath: string;
};

const sideManifestCache = new Map<string, SpaRouteEntry[]>();

const readSideManifest = async (sideManifestPath: string) => {
	const cached = sideManifestCache.get(sideManifestPath);
	if (cached !== undefined) return cached;
	try {
		const raw = await readFile(sideManifestPath, 'utf-8');
		const parsed = JSON.parse(raw);
		const routes: SpaRouteEntry[] = Array.isArray(parsed) ? parsed : [];
		sideManifestCache.set(sideManifestPath, routes);

		return routes;
	} catch {
		// No side manifest — page doesn't define SPA child routes, or
		// the build hasn't written it yet. Cache the miss.
		sideManifestCache.set(sideManifestPath, []);

		return [];
	}
};

/** Translate a vue-router-style path pattern into a RegExp that matches
 *  the same set of URLs. Supports `:param` (segment), `:param(\\d+)`
 *  (segment with custom regex), and trailing `*` wildcards. Anchored to
 *  `^…$` so partial matches don't sneak through. */
const compilePathToRegExp = (pattern: string) => {
	// Escape regex metachars, then unescape the colon/wildcard tokens we
	// re-introduce below.
	const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
	const withParams = escaped
		.replace(/:([a-zA-Z_$][a-zA-Z0-9_$]*)/g, '[^/]+')
		.replace(/\\\*/g, '.*');

	return new RegExp(`^${withParams}$`);
};

const routeMatchers = new Map<string, RegExp>();

const matcherFor = (pattern: string) => {
	const cached = routeMatchers.get(pattern);
	if (cached !== undefined) return cached;
	const compiled = compilePathToRegExp(pattern);
	routeMatchers.set(pattern, compiled);

	return compiled;
};

/** Find the route whose path pattern matches the given URL pathname.
 *  Routes are tried in declaration order; the first match wins. */
const findMatchingRoute = (routes: SpaRouteEntry[], pathname: string) => {
	for (const route of routes) {
		if (matcherFor(route.path).test(pathname)) return route;
	}

	return null;
};

const childCssCache = new Map<string, string>();

/** Drop every cached side manifest and child-CSS blob. The dev server calls
 *  this after rebuilding Vue bundles — the caches are keyed by path and
 *  never re-validated (correct in prod where artifacts are immutable), so
 *  without this a scoped-style edit under an SPA route kept serving the
 *  boot-time CSS in SSR until the process restarted. */
export const clearSpaRouteCssCaches = () => {
	sideManifestCache.clear();
	childCssCache.clear();
};

const readChildCss = async (cssPath: string, sideManifestPath: string) => {
	if (!cssPath) return '';
	const resolvedCssPath = isAbsolute(cssPath)
		? cssPath
		: resolve(dirname(sideManifestPath), cssPath);
	const cached = childCssCache.get(resolvedCssPath);
	if (cached !== undefined) return cached;
	try {
		const css = await readFile(resolvedCssPath, 'utf-8');
		childCssCache.set(resolvedCssPath, css);

		return css;
	} catch {
		childCssCache.set(resolvedCssPath, '');

		return '';
	}
};

/** Resolve SPA child route compiled CSS for a request.
 *  Returns the CSS text (possibly empty) so the page handler can
 *  inline it alongside the parent page's own sibling CSS. */
const resolveSpaCss = async (
	siblingJsPath: string | undefined,
	requestUrl: string | undefined
) => {
	if (!siblingJsPath || !requestUrl)
		return { css: '', includesShellCss: false };
	const sideManifestPath = siblingJsPath.replace(/\.js$/, '.spa.json');
	if (sideManifestPath === siblingJsPath)
		return { css: '', includesShellCss: false };
	const routes = await readSideManifest(sideManifestPath);
	if (routes.length === 0) return { css: '', includesShellCss: false };
	let pathname: string;
	try {
		({ pathname } = new URL(requestUrl));
	} catch {
		// `requestUrl` may be a bare path in tests — fall back to it as-is.
		pathname = requestUrl.split('?')[0] ?? requestUrl;
	}
	const matched = findMatchingRoute(routes, pathname);
	if (!matched) return { css: '', includesShellCss: false };
	if (matched.includesShellCss) {
		const combined = await readChildCss(matched.cssPath, sideManifestPath);
		if (combined) return { css: combined, includesShellCss: true };
	}
	// A transiently absent compact artifact must not hide the shell or every
	// route. Keep original sidecars as a compatibility/rebuild fallback.
	const routeCssPath = matched.originalCssPath ?? matched.cssPath;

	const cssPaths = [
		routeCssPath,
		...routes.map((route) => route.originalCssPath ?? route.cssPath)
	].filter(
		(childCssPath, index, all) =>
			childCssPath && all.indexOf(childCssPath) === index
	);
	const chunks = await Promise.all(
		cssPaths.map((childCssPath) =>
			readChildCss(childCssPath, sideManifestPath)
		)
	);

	return { css: chunks.filter(Boolean).join('\n'), includesShellCss: false };
};

export const resolveSpaChildCss = async (
	siblingJsPath: string | undefined,
	requestUrl: string | undefined
) => (await resolveSpaCss(siblingJsPath, requestUrl)).css;

export const resolveSpaPageCss = async (
	siblingJsPath: string | undefined,
	requestUrl: string | undefined,
	shellCss: string
) => {
	const result = await resolveSpaCss(siblingJsPath, requestUrl);

	return {
		routeCss: result.css,
		shellCss: result.includesShellCss ? '' : shellCss
	};
};
