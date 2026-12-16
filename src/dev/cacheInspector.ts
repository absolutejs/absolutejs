import { existsSync, readFileSync } from 'node:fs';
import { pageCostReportPath } from '../build/pageCosts';
import { pathTopic } from '../core/livePages';
import {
	type DataCacheRead,
	getAbsoluteRequestStoreFor
} from '../core/requestContext';

/* What the dev toolbar's Cache panel shows for a page: the tags its
 * render declared, the `cached()` values it read and whether each was
 * kept or computed, what it read from the request, and the calls that
 * would make it change. Recorded per path as pages are served in dev,
 * and read back by the toolbar for the page it is on. Dev only, like
 * the request inspector that records it. */

export type CacheTrace = {
	at: number;
	/** The calls that bring this page up to date. */
	clears: string[];
	data: DataCacheRead[];
	/** The page this path rendered, when a page handler rendered it. */
	page: string | null;
	path: string;
	/** What production does with the page, and why. */
	rendering: string;
	reads: string[];
	tags: string[];
};

const TRACES_KEY = Symbol.for('absolutejs.devCacheTraces');
const MAX_PATHS = 50;

const isTraceMap = (value: unknown): value is Map<string, CacheTrace> =>
	value instanceof Map;

const traces = () => {
	const existing: unknown = Reflect.get(globalThis, TRACES_KEY);
	if (isTraceMap(existing)) return existing;
	const created = new Map<string, CacheTrace>();
	Reflect.set(globalThis, TRACES_KEY, created);

	return created;
};

const renderedPageName = (store: object) => {
	const page: unknown = Reflect.get(store, 'renderedPage');
	const name: unknown =
		typeof page === 'object' && page !== null
			? Reflect.get(page, 'name')
			: undefined;

	return typeof name === 'string' ? name : null;
};

const normalPath = (path: string) => pathTopic(path).slice('path:'.length);

const renderingOf = (reads: string[]) =>
	reads.length > 0
		? `Rendered per request: it reads ${reads.join(', ')}. Listed in static.routes it is still rendered for each visitor.`
		: 'Can be pre-rendered: it reads nothing from the request. List it in static.routes to serve it from a file.';

/** @internal The last trace for `path`, for `/__absolute/cache`. */
export const cacheTraceFor = (path: string) =>
	traces().get(normalPath(path)) ?? null;
/** @internal What the page at `path` cost in the last `absolute build`
 *  (build/pageCosts.ts), for the toolbar's Page panel. */
export const pageCostFor = (path: string) => {
	const page = cacheTraceFor(path)?.page ?? null;
	const reportPath = pageCostReportPath(process.cwd());
	if (page === null || !existsSync(reportPath)) return { cost: null, page };
	const report: unknown = JSON.parse(readFileSync(reportPath, 'utf-8'));
	const pages: unknown =
		typeof report === 'object' && report !== null
			? Reflect.get(report, 'pages')
			: undefined;
	const cost = Array.isArray(pages)
		? pages.find(
				(entry: unknown) =>
					typeof entry === 'object' &&
					entry !== null &&
					Reflect.get(entry, 'page') === page
			)
		: undefined;
	const measuredAt: unknown =
		typeof report === 'object' && report !== null
			? Reflect.get(report, 'measuredAt')
			: undefined;

	return { cost: cost ?? null, measuredAt, page };
};
/** @internal Notes what the page at `path` was made of. */
export const recordCacheTrace = (request: Request, path: string) => {
	const store = getAbsoluteRequestStoreFor(request);
	if (!store) return;
	const tags = [...(store.cacheTags ?? [])];
	const reads = [...(store.requestReads ?? [])];
	const key = normalPath(path);
	const trace: CacheTrace = {
		at: Date.now(),
		clears: [
			...tags.map((tag) => `revalidateTag('${tag}')`),
			`revalidatePath('${key}')`
		],
		data: store.dataCacheReads ?? [],
		page: renderedPageName(store),
		path: key,
		reads,
		rendering: renderingOf(reads),
		tags
	};
	const map = traces();
	map.delete(key);
	map.set(key, trace);
	const [oldest] = map.keys();
	if (map.size > MAX_PATHS && oldest !== undefined) map.delete(oldest);
};
