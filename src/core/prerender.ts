import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync
} from 'node:fs';
import { writeGuardedMarker } from './guardProbe';
import {
	parseLocaleCopy,
	PRERENDER_LOCALE_HEADER
} from './prerenderLocaleCopies';
import { dirname, join } from 'node:path';
import type { StaticConfig } from '../../types/build';
import type {
	ExpandStaticRoutes,
	StaticRouteExpansion
} from '../../types/staticRoutes';
import { PARTIAL_SHELL_HEADER, writePartialHoles } from './partialPrerender';
import { ACTION_FLASH_COOKIE } from '../utils/formActionState';
import { renderedNonce, writeRenderedNonce } from './prerenderNonce';
import { readRequestReads, writeCacheTags } from './cacheTags';
import {
	acceptsAbsoluteMobilePage,
	acceptsAbsoluteNativeRouteData,
	acceptsAbsoluteRouteData
} from '../mobile/pageProtocol';
import { logWarn } from '../utils/logger';
import { localeRoutes, type StaticLocaleRoute } from '../utils/staticLocales';

export type PrerenderFailure = {
	/** Why the route couldn't be pre-rendered */
	reason: string;
	route: string;
};

/** A route that WAS pre-rendered, and should not have been as it is:
 *  it read the request while being rendered, so the copy every visitor
 *  is served was made for the pre-renderer's request, not theirs. */
export type PrerenderWarning = {
	/** What it read: `cookies().get('session')`, … */
	reads: string[];
	route: string;
};

export type PrerenderResult = {
	/** Map of route path → rendered HTML file path on disk */
	routes: Map<string, string>;
	/** Directory where pre-rendered files are stored */
	dir: string;
	/** Routes that couldn't be pre-rendered; they render per request */
	failures: PrerenderFailure[];
	/** Routes that were pre-rendered but read the request to do it. */
	warnings: PrerenderWarning[];
};

type LogFn = (message: string) => void;

const SERVER_OUTPUT_LIMIT = 4000;

/** Milliseconds between each startup readiness poll */
const STARTUP_POLL_INTERVAL_MS = 100;

/** Default maximum time to wait for the prerender server to become ready. */
const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;

/** Default maximum time to wait for any prerender HTTP request. */
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

/** Header used to bypass the prerender cache during ISR re-renders */
export const PRERENDER_BYPASS_HEADER = 'X-Absolute-Prerender-Bypass';

const BYPASS_TOKEN_KEY = Symbol.for('absolutejs.prerenderBypassToken');

const createBypassToken = () => {
	const token =
		process.env.ABSOLUTE_PRERENDER_BYPASS_TOKEN || crypto.randomUUID();
	Reflect.set(globalThis, BYPASS_TOKEN_KEY, token);

	return token;
};

const readBypassToken = () => {
	const existing: unknown = Reflect.get(globalThis, BYPASS_TOKEN_KEY);

	return typeof existing === 'string' ? existing : createBypassToken();
};

/** The value the bypass header has to carry. The header skips the
 *  pre-render cache, so it is a secret of this process rather than a
 *  constant any visitor could send: the server's own re-render and hole
 *  requests know it, and nobody else does. It lives on `globalThis` so two
 *  copies of this module in one process still agree. Set
 *  `ABSOLUTE_PRERENDER_BYPASS_TOKEN` to choose it, for a test or a probe
 *  that needs the uncached page. */
export const PRERENDER_BYPASS_TOKEN = readBypassToken();

export const isPrerenderBypass = (request: Request) =>
	request.headers.get(PRERENDER_BYPASS_HEADER) === PRERENDER_BYPASS_TOKEN;

/* Matches the cookie by NAME: a bare `includes` would also fire on a
 * cookie whose name merely contains this one, or on a value that happens
 * to mention it. */
const ACTION_FLASH_COOKIE_RE = new RegExp(`(?:^|;\\s*)${ACTION_FLASH_COOKIE}=`);

/** Whether this request must not be answered from the pre-rendered file.
 *
 *  Three reasons:
 *
 *  - the server's own re-render and hole requests, which carry this
 *    process's bypass token;
 *  - a request for the page's data rather than its document
 *    (`asksForPageData`), for which an HTML file is the wrong answer;
 *  - a form posted without JavaScript, which redirects back with its
 *    result in the one-shot `absolute_action` cookie. The cached file was
 *    rendered before that submission, so serving it would show a form
 *    with no errors and nothing typed back — the submission would look
 *    ignored. The route renders instead and reads the cookie through
 *    `getActionState`; its response is `no-store`, so nothing is cached. */
import { filenameToRoute, routeToFilename } from './prerenderPaths';

/* A request for a page's DATA, not its document: the route-data a
 * `<Link>` prefetches and `invalidate()` refreshes from, and the page
 * representations a mobile client asks for. The pre-rendered file is an
 * HTML document and was sent for these as well, because nothing here
 * looked at what was asked for — so a data prefetch of a pre-rendered
 * page downloaded the whole page, found it was not data, and threw it
 * away. The route answers these itself. */
const asksForPageData = (request: Request) =>
	acceptsAbsoluteRouteData(request) ||
	acceptsAbsoluteNativeRouteData(request) ||
	acceptsAbsoluteMobilePage(request);

export { filenameToRoute, routeToFilename };
export const shouldSkipPrerendered = (request: Request) =>
	isPrerenderBypass(request) ||
	asksForPageData(request) ||
	ACTION_FLASH_COOKIE_RE.test(request.headers.get('cookie') ?? '');

/** Write a timestamp file alongside the pre-rendered HTML */
const writeTimestamp = async (htmlPath: string) => {
	const metaPath = htmlPath.replace(/\.html$/, '.meta');
	await Bun.write(metaPath, String(Date.now()));
};

/** Read the render timestamp for a pre-rendered page. Returns 0 if not found. */
export const readTimestamp = (htmlPath: string) => {
	const metaPath = htmlPath.replace(/\.html$/, '.meta');
	try {
		const content = readFileSync(metaPath, 'utf-8');

		return Number(content) || 0;
	} catch {
		return 0;
	}
};

/** Extract internal <a href> links from an HTML string */
const extractLinks = (html: string, visited: Set<string>) => {
	const links: string[] = [];
	const linkRegex = /href=["'](\/[^"']*?)["']/g;
	let match;
	while ((match = linkRegex.exec(html)) !== null) {
		const href = match[1] ?? '';
		if (
			!href ||
			href.includes('.') ||
			href.includes('#') ||
			visited.has(href)
		)
			continue;
		links.push(href);
	}

	return links;
};

/** Fetch a single route and return its HTML if it's a valid HTML page */
const fetchRoute = async (baseUrl: string, path: string) => {
	const res = await fetchWithTimeout(`${baseUrl}${path}`, {
		redirect: 'manual'
	});
	if (!res.ok) return null;

	const contentType = res.headers.get('content-type') ?? '';
	if (!contentType.includes('text/html')) return null;

	return res.text();
};

/**
 * Crawl from "/" and discover all linked pages by following internal <a href> links.
 */
const crawlRoutes = async (baseUrl: string) => {
	const visited = new Set<string>();
	const queue: string[] = ['/'];
	const routes: string[] = [];

	const crawlNextRoute = async () => {
		const path = queue.shift();
		if (!path) {
			return;
		}
		if (visited.has(path)) {
			await crawlNextRoute();

			return;
		}
		visited.add(path);

		const html = await fetchRoute(baseUrl, path).catch(() => null);
		if (!html) {
			await crawlNextRoute();

			return;
		}

		routes.push(path);
		queue.push(...extractLinks(html, visited));
		await crawlNextRoute();
	};

	await crawlNextRoute();

	return routes;
};

/* A page is four files: the HTML and, beside it, the nonce it was
 * rendered with, its dynamic holes and its timestamp. A re-render used to
 * write them in place, one after another, while the server went on
 * serving the route — so a request could be handed half an HTML file, or
 * new HTML with the previous render's nonce.
 *
 * The new set is written somewhere no request reads, then moved over the
 * live one. Each move is a rename, so no file is ever seen half-written,
 * and the moves run back to back without an `await` between them, so
 * nothing else in this process runs in the middle. (Another PROCESS
 * serving the same directory — a cluster worker — can still read between
 * two renames and see one page's files from two renders, for the length
 * of a rename.)
 *
 * Beside the pre-render directory rather than inside it: everything in
 * there is read as a page when the server starts, and a staging file a
 * crash left behind would become a route. */
const SIDECAR_EXTENSIONS = ['.nonce', '.holes', '.tags', '.meta', '.guarded'];

const stagingDirFor = (prerenderDir: string) =>
	join(
		dirname(prerenderDir),
		'.prerender-staging',
		`${process.pid}-${crypto.randomUUID()}`
	);

const sidecar = (htmlPath: string, extension: string) =>
	htmlPath.replace(/\.html$/, extension);

/* A sidecar the new render did not produce must go: a page that no
 * longer has holes, or was rendered without a nonce, would otherwise
 * keep the previous render's. */
const publishSidecar = (staged: string, live: string, extension: string) => {
	const from = sidecar(staged, extension);
	const target = sidecar(live, extension);
	if (existsSync(from)) renameSync(from, target);
	else rmSync(target, { force: true });
};

const publishStaged = (staged: string, live: string) => {
	mkdirSync(dirname(live), { recursive: true });
	SIDECAR_EXTENSIONS.forEach((extension) =>
		publishSidecar(staged, live, extension)
	);
	// Last: the HTML is what a request opens first, so by the time it
	// is the new one its sidecars already are.
	renameSync(staged, live);
};

const PAGE_EXTENSIONS = ['.html', ...SIDECAR_EXTENSIONS];

const readIfPresent = (path: string) => {
	try {
		return readFileSync(path, 'utf-8');
	} catch {
		return undefined;
	}
};

/** Every file that makes up the pre-rendered page for `route`, by
 *  extension — or `undefined` when it has no HTML. What one machine
 *  hands another through a page store (pageSync.ts). */
export const readPrerenderedFiles = (prerenderDir: string, route: string) => {
	const live = join(prerenderDir, routeToFilename(route));
	const files = Object.fromEntries(
		PAGE_EXTENSIONS.map((extension) => [
			extension,
			readIfPresent(sidecar(live, extension))
		]).filter(
			(entry): entry is [string, string] => typeof entry[1] === 'string'
		)
	);

	return '.html' in files ? files : undefined;
};

/** Puts a page received from another machine in place, through the
 *  same staging and renames a re-render uses, so a request reads the
 *  old page or the new one. A sidecar the page does not have is
 *  removed. */
export const writePrerenderedFiles = async (
	prerenderDir: string,
	route: string,
	files: Record<string, string>
) => {
	const fileName = routeToFilename(route);
	const stagingDir = stagingDirFor(prerenderDir);
	const staged = join(stagingDir, fileName);
	try {
		await Promise.all(
			PAGE_EXTENSIONS.filter((extension) => extension in files).map(
				(extension) =>
					Bun.write(
						sidecar(staged, extension),
						files[extension] ?? ''
					)
			)
		);
		publishStaged(staged, join(prerenderDir, fileName));
	} finally {
		rmSync(stagingDir, { force: true, recursive: true });
	}
};

/* Written where no request reads, then moved into place; the staging
 * directory goes whether or not that worked. */
const writeRendered = async (
	res: Response,
	html: string,
	prerenderDir: string,
	fileName: string
) => {
	const stagingDir = stagingDirFor(prerenderDir);
	const staged = join(stagingDir, fileName);
	try {
		await Bun.write(staged, html);
		await writeRenderedNonce(staged, renderedNonce(res));
		await writePartialHoles(staged, res);
		await writeCacheTags(staged, res);
		// Guards stood aside for this capture: visitors pass them first.
		writeGuardedMarker(staged, res);
		await writeTimestamp(staged);
		publishStaged(staged, join(prerenderDir, fileName));
	} finally {
		rmSync(stagingDir, { force: true, recursive: true });
	}
};

/**
 * Re-render a single route by fetching it from the running server
 * with the bypass header so it hits SSR instead of the cache.
 */
/* What the server said when asked for a page again, sorted by what it
 * means for the copy on disk.
 *
 * A page that rendered replaces it. A server error, a timeout or a
 * document cut short says nothing about the page — the app is having a
 * bad moment — so the copy stays; serving yesterday's page beats serving
 * none. But a 404, a 410, a redirect, a 401: those are the app saying
 * this address is no longer a page. Keeping the copy then serves, for as
 * long as the server runs, something the app has taken down. That was
 * the behaviour until now: a deleted post stayed up until the next
 * deploy, and `revalidatePath` on it reported failure and changed
 * nothing.
 *
 * The three statuses left out of "gone" are a server asking to be
 * retried, not answering about the page. */
export type RerenderOutcome = 'failed' | 'gone' | 'replaced';

const outcome = (value: RerenderOutcome) => value;

const HTTP_REDIRECT_FLOOR = 300;
const HTTP_SERVER_ERROR_FLOOR = 500;
const HTTP_REQUEST_TIMEOUT = 408;
const HTTP_TOO_EARLY = 425;
const HTTP_TOO_MANY_REQUESTS = 429;
const RETRY_LATER = new Set([
	HTTP_REQUEST_TIMEOUT,
	HTTP_TOO_EARLY,
	HTTP_TOO_MANY_REQUESTS
]);

const isNoLongerAPage = (res: Response) => {
	const { status } = res;
	if (res.ok)
		return !(res.headers.get('content-type') ?? '').includes('text/html');

	return (
		status >= HTTP_REDIRECT_FLOOR &&
		status < HTTP_SERVER_ERROR_FLOOR &&
		!RETRY_LATER.has(status)
	);
};

/** Deletes a pre-rendered page and its sidecars. The caller stops
 *  serving the route from the cache FIRST: a request that still found
 *  the route would be handed a file that is no longer there. */
export const removePrerendered = (prerenderDir: string, route: string) => {
	const live = join(prerenderDir, routeToFilename(route));
	rmSync(live, { force: true });
	SIDECAR_EXTENSIONS.forEach((extension) =>
		rmSync(sidecar(live, extension), { force: true })
	);
};

/* A re-render has no build output to put a warning in, so it goes to
 * the log — once per route for the life of the server. A page on a
 * 60-second interval would otherwise say the same thing every minute. */
const warnedOfReads = new Set<string>();

const warnOfRequestReads = (route: string, reads: string[]) => {
	if (reads.length === 0 || warnedOfReads.has(route)) return;
	warnedOfReads.add(route);
	logWarn(formatPrerenderWarning({ reads, route }));
};

const saveRerender = async (
	res: Response,
	prerenderDir: string,
	route: string
) => {
	if (isNoLongerAPage(res)) {
		await res.body?.cancel().catch(() => undefined);

		return outcome('gone');
	}
	if (!res.ok) return outcome('failed');
	const html = await res.text();
	if (!isCompleteHtml(html)) return outcome('failed');
	await writeRendered(res, html, prerenderDir, routeToFilename(route));
	warnOfRequestReads(route, readRequestReads(res));

	return outcome('replaced');
};

/* What to ask the server for to capture `route`: the page's own address,
 * and for a locale's copy, the locale (prerenderLocaleCopies.ts). */
const captureOf = (route: string) => {
	const copy = parseLocaleCopy(route);
	const headers: Record<string, string> = copy
		? { [PRERENDER_LOCALE_HEADER]: copy.locale }
		: {};

	return {
		headers,
		label: copy ? `${copy.route} [${copy.locale}]` : route,
		path: copy?.route ?? route
	};
};

export const rerenderRoute = async (
	route: string,
	port: number,
	prerenderDir: string
) => {
	try {
		const capture = captureOf(route);
		const res = await fetchWithTimeout(
			`http://localhost:${port}${capture.path}`,
			{
				headers: {
					...capture.headers,
					[PARTIAL_SHELL_HEADER]: '1',
					[PRERENDER_BYPASS_HEADER]: PRERENDER_BYPASS_TOKEN
				},
				redirect: 'manual'
			}
		);

		return await saveRerender(res, prerenderDir, route);
	} catch {
		return outcome('failed');
	}
};

const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_REDIRECT_CEILING = 400;

/* A route that answered the pre-renderer with a redirect, a 401 or a 403
 * was almost always stopped by a guard: the pre-renderer is an anonymous
 * visitor. The page can still be pre-rendered, with the guard run for
 * every visitor instead (guardProbe.ts), once the guard lets the capture
 * through. */
const refusedReason = (status: number) => {
	const guardLike =
		(status >= HTTP_REDIRECT_FLOOR && status < HTTP_REDIRECT_CEILING) ||
		status === HTTP_UNAUTHORIZED ||
		status === HTTP_FORBIDDEN;
	if (!guardLike) return `the route responded with HTTP ${status}`;

	return `the route responded with HTTP ${status}, as a guard does for an anonymous visitor. To pre-render it with its guards run for every visitor instead, let the capture through: return early from the guard when isPrerendering() (from @absolutejs/absolute) is true. A file route's layout.server.ts and beforeHandle do this already`;
};

const describeError = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

/** The line `absolute start` and `absolute compile` print, once, for a
 *  route that couldn't be pre-rendered. */
export const formatPrerenderFailure = ({ reason, route }: PrerenderFailure) =>
	`Could not pre-render ${route}: ${reason}. It renders on each request instead.`;

/** The line printed for a route that was pre-rendered although it read
 *  the request. */
export const formatPrerenderWarning = ({ reads, route }: PrerenderWarning) =>
	`${route} read the request while it was pre-rendered: ${reads.join(', ')}. The page is stored as it was rendered for the pre-renderer's own request, with no cookies and its headers, and every visitor is served that copy. Move the read into a dynamic slot, or take ${route} out of static.routes.`;

/** Fetch, render, and save a single route during pre-rendering. Returns why
 *  the route couldn't be pre-rendered, or undefined once it's saved. */
const prerenderRoute = async (
	baseUrl: string,
	route: string,
	prerenderDir: string,
	result: PrerenderResult,
	log?: LogFn
) => {
	// Asks for the static shell: a page with dynamic streaming slots keeps
	// their fallbacks, and they stream per request (partialPrerenderServe.ts).
	const capture = captureOf(route);
	const res = await fetchWithTimeout(`${baseUrl}${capture.path}`, {
		headers: { ...capture.headers, [PARTIAL_SHELL_HEADER]: '1' },
		redirect: 'manual'
	}).catch((error: unknown) => describeError(error));
	if (typeof res === 'string') {
		return `the request failed (${res})`;
	}
	if (!res.ok) {
		await res.body?.cancel().catch(() => undefined);

		return refusedReason(res.status);
	}

	const contentType = res.headers.get('content-type') ?? '';
	if (!contentType.includes('text/html')) {
		await res.body?.cancel().catch(() => undefined);

		return `the response is not HTML (content-type: ${contentType || 'none'})`;
	}

	// The whole document: static streaming slots, async resolvers included,
	// are inlined before the stream closes.
	const html = await res.text();
	if (!isCompleteHtml(html)) {
		return 'the rendered HTML document is incomplete (it ends without </html>)';
	}
	const fileName = routeToFilename(route);
	const filePath = join(prerenderDir, fileName);
	await Bun.write(filePath, html);
	// Under secureHeaders(), the nonce this render used; serving swaps it
	// for each request's own (prerenderNonce.ts).
	await writeRenderedNonce(filePath, renderedNonce(res));
	const holes = await writePartialHoles(filePath, res);
	// What the page said it shows, for `revalidateTag` (cacheTags.ts).
	await writeCacheTags(filePath, res);
	// Guards stood aside for this capture: visitors pass them first
	// (guardProbe.ts).
	const guarded = writeGuardedMarker(filePath, res);
	await writeTimestamp(filePath);
	result.routes.set(route, filePath);
	const reads = readRequestReads(res);
	if (reads.length > 0) result.warnings.push({ reads, route });

	const partial =
		holes.length > 0
			? `, partial: ${holes.length} dynamic slot${holes.length === 1 ? '' : 's'}`
			: '';
	log?.(
		`  Pre-rendered ${capture.label} → ${fileName} (${html.length} bytes${partial}${guarded ? ', guarded' : ''})`
	);

	return undefined;
};

const NOT_FOUND_REASON = 'the route responded with HTTP 404';

const recordPrerenderRoute = async (
	baseUrl: string,
	{ asked, route }: StaticLocaleRoute,
	prerenderDir: string,
	result: PrerenderResult,
	log?: LogFn
) => {
	const reason = await prerenderRoute(
		baseUrl,
		route,
		prerenderDir,
		result,
		log
	).catch((error: unknown) => `rendering it threw (${describeError(error)})`);
	if (reason === undefined) return;
	// A locale's address for a page that has no such locale: not every
	// page has every one, and nobody listed this address.
	if (!asked && reason === NOT_FOUND_REASON) return;

	const failure: PrerenderFailure = { reason, route };
	result.failures.push(failure);
	log?.(`  ${formatPrerenderFailure(failure)}`);
};

const PRERENDER_CONCURRENCY = 4;

/* The literal paths to render: a crawl from `/`, or the configured list
 * with each pattern replaced by the pages its route's `entries()` names
 * (build/staticRouteExpansion.ts). Without an expander the list is taken
 * as written, as it always was. */
const listedRoutes = async (
	staticConfig: StaticConfig,
	baseUrl: string,
	expandRoutes: ExpandStaticRoutes | undefined,
	log: LogFn | undefined
) => {
	const literal = (routes: string[]) => {
		const expansion: StaticRouteExpansion = { failures: [], routes };

		return expansion;
	};
	if (staticConfig.routes === 'all') {
		log?.('Crawling routes...');

		return literal(await crawlRoutes(baseUrl));
	}

	return expandRoutes
		? expandRoutes(staticConfig.routes)
		: literal(staticConfig.routes);
};

/**
 * Pre-render routes by fetching them from a running server and saving the HTML to disk.
 *
 * Used by both `absolute start` (SSG) and `absolute compile`.
 */
export const prerender = async (
	port: number,
	outDir: string,
	staticConfig: StaticConfig,
	log?: LogFn,
	expandRoutes?: ExpandStaticRoutes
) => {
	const prerenderDir = join(outDir, '_prerendered');
	mkdirSync(prerenderDir, { recursive: true });

	const baseUrl = `http://localhost:${port}`;

	const listed = await listedRoutes(staticConfig, baseUrl, expandRoutes, log);
	// Each page at every locale's address, when asked
	// (utils/staticLocales.ts).
	const routes = localeRoutes(listed.routes, staticConfig.locales);

	const result: PrerenderResult = {
		dir: prerenderDir,
		// A pattern that could not be turned into pages is reported
		// with the pages that could not be rendered.
		failures: [...listed.failures],
		routes: new Map(),
		warnings: []
	};

	/* A crawl discovers routes by following links from `/`, and every step
	 * of it swallows a failure so that one bad page cannot stop the pass.
	 * That made the total failure silent: when `/` itself did not answer
	 * with HTML the crawl returned an empty list, and this reported a
	 * successful pre-render of zero pages. Found by exporting the example
	 * app while another project held the port the pre-render server was
	 * given — the harness polled the stranger, called it ready, and
	 * produced a site with no pages and no error. */
	if (staticConfig.routes === 'all' && routes.length === 0) {
		result.failures.push({
			reason: `crawling found no pages — ${baseUrl}/ did not answer with HTML`,
			route: '/'
		});

		return result;
	}

	/* A few at a time. One at a time was fine for a hand-written list;
	 * a pattern can stand for thousands of pages, and every one of them
	 * used to wait for the one before it while the server sat mostly
	 * idle. Bounded, because each render may open a database connection
	 * and the app under render is one process. */
	const waiting = [...routes];
	const renderNext = async (): Promise<void> => {
		const next = waiting.shift();
		if (next === undefined) return;
		await recordPrerenderRoute(baseUrl, next, prerenderDir, result, log);
		await renderNext();
	};
	await Promise.all(
		Array.from({ length: PRERENDER_CONCURRENCY }, () => renderNext())
	);

	return result;
};

const getStartupTimeoutMs = () => {
	const rawTimeout = Bun.env.ABSOLUTE_PRERENDER_STARTUP_TIMEOUT_MS;
	const parsedTimeout = rawTimeout ? Number(rawTimeout) : NaN;

	return Number.isFinite(parsedTimeout) && parsedTimeout > 0
		? parsedTimeout
		: DEFAULT_STARTUP_TIMEOUT_MS;
};

const getFetchTimeoutMs = () => {
	const rawTimeout = Bun.env.ABSOLUTE_PRERENDER_FETCH_TIMEOUT_MS;
	const parsedTimeout = rawTimeout ? Number(rawTimeout) : NaN;

	return Number.isFinite(parsedTimeout) && parsedTimeout > 0
		? parsedTimeout
		: DEFAULT_FETCH_TIMEOUT_MS;
};

const fetchWithTimeout = (url: string, init: RequestInit = {}) =>
	fetch(url, {
		...init,
		signal: init.signal ?? AbortSignal.timeout(getFetchTimeoutMs())
	});

const isCompleteHtml = (html: string) =>
	!/^(?:\uFEFF)?\s*<!doctype\s+html\b/i.test(html) ||
	/<\/html>\s*$/i.test(html);

/** Poll the server until it responds or startup timeout elapses.
 *
 *  `isAlive` stops the poll the moment the child is gone. Without it a
 *  server that died on startup — `EADDRINUSE` is the common one — was
 *  waited out for the full timeout and then reported as "failed to start"
 *  with no reason, when its stderr had said exactly what happened
 *  immediately. */
const waitForServerReady = async (port: number, isAlive: () => boolean) => {
	const deadline = performance.now() + getStartupTimeoutMs();
	const pollServer = async () => {
		if (performance.now() >= deadline) {
			return false;
		}
		if (!isAlive()) {
			return false;
		}
		if (await probePrerenderServer(port)) {
			return true;
		}
		await Bun.sleep(STARTUP_POLL_INTERVAL_MS);

		return pollServer();
	};

	return pollServer();
};

const probePrerenderServer = async (port: number) => {
	const res = await fetchWithTimeout(`http://localhost:${port}/`, {
		signal: AbortSignal.timeout(Math.min(getFetchTimeoutMs(), 1000))
	}).catch(() => null);
	if (!res) {
		return false;
	}

	await res.body?.cancel().catch(() => undefined);

	return true;
};

const captureStreamOutput = (
	stream: ReadableStream<Uint8Array> | null,
	output: string[]
) => {
	if (!stream) return;

	const reader = stream.getReader();
	const decoder = new TextDecoder();
	const read = () => {
		reader
			.read()
			.then(({ done, value }) => {
				if (done) {
					return undefined;
				}
				output.push(decoder.decode(value, { stream: true }));

				return read();
			})
			.catch(() => {
				/* best-effort diagnostics */
			});
	};
	read();
};

const formatServerOutput = (output: string[]) => {
	const text = output.join('').trim();
	if (!text) return '';

	return text.length > SERVER_OUTPUT_LIMIT
		? text.slice(-SERVER_OUTPUT_LIMIT)
		: text;
};

const createServerStartupError = (output: string[]) => {
	const serverOutput = formatServerOutput(output);
	const message = serverOutput
		? `Server failed to start for pre-rendering.\n\nServer output:\n${serverOutput}`
		: 'Server failed to start for pre-rendering';

	return new Error(message);
};

/**
 * Start the bundled production server, wait for it to be ready, pre-render,
 * then kill it.
 */
export const prerenderWithServer = async (
	serverBundlePath: string,
	port: number,
	outDir: string,
	staticConfig: StaticConfig,
	env: Record<string, string>,
	log?: LogFn,
	expandRoutes?: ExpandStaticRoutes
) => {
	const serverOutput: string[] = [];
	// Pin the server to exactly `port` on localhost. networking() resolves its bind
	// as ABSOLUTE_PORT ?? PORT ?? DEFAULT_PORT, so an ABSOLUTE_PORT/ABSOLUTE_HOST
	// inherited from the parent (or a stale config) would otherwise win and make the
	// child bind the wrong (occupied) port while the harness polls this one.
	const serverProcess = Bun.spawn(['bun', 'run', serverBundlePath], {
		cwd: process.cwd(),
		env: {
			...process.env,
			...env,
			ABSOLUTE_HOST: 'localhost',
			ABSOLUTE_PORT: String(port),
			// Never let an inherited value opt this short-lived child into live work.
			ABSOLUTE_PRERENDER: '1',
			HOST: 'localhost',
			PORT: String(port)
		},
		stderr: 'pipe',
		stdout: 'pipe'
	});
	captureStreamOutput(serverProcess.stdout, serverOutput);
	captureStreamOutput(serverProcess.stderr, serverOutput);

	const ready = await waitForServerReady(
		port,
		() => serverProcess.exitCode === null
	);

	if (!ready) {
		serverProcess.kill();
		await serverProcess.exited.catch(() => undefined);
		throw createServerStartupError(serverOutput);
	}

	const result = await prerender(
		port,
		outDir,
		staticConfig,
		log,
		expandRoutes
	);

	serverProcess.kill();
	await serverProcess.exited;

	return result;
};
