/* Next.js data functions, run unchanged inside a file route.
 *
 * A converted Pages Router page keeps its `getServerSideProps`,
 * `getStaticProps` and `getStaticPaths` as they were written. The route's
 * server module wires them in:
 *
 *   export const load = fromGetServerSideProps(getServerSideProps, ROUTE);
 *
 * These adapters build the context Next would have passed and read the
 * result Next would have read: `{ props }` (a promise of props too, as
 * Next 12 allows), `{ redirect }` and `{ notFound }`. What has no
 * counterpart here (`revalidate`, `fallback`, preview mode, locales) is
 * accepted and ignored, and the migration report says so. With next.config's
 * `i18n` on the route, `locale`, `locales` and `defaultLocale` are what Next
 * gives a path with no locale prefix: the default locale.
 *
 * Next's catch-all params are arrays (`[...slug]` gives
 * `params.slug: string[]`); a file route's are the matched path as one
 * string. `ROUTE.catchAll` names them, so the function sees Next's shape. */

import { NotFound } from 'elysia';
import type { FileRouteContext } from '../../types/fileRoutes';
import { createNextRequest, createNextResponse } from './nodeShims';
import {
	NEXT_ROUTE_PROP,
	type NextParams,
	type NextRouteInfo,
	type NextRouteProp,
	toNextParams
} from './route';

type NextRedirect = {
	basePath?: false;
	destination: string;
	permanent?: boolean;
	statusCode?: number;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

const isNextRedirect = (value: unknown): value is NextRedirect =>
	isRecord(value) && typeof value.destination === 'string';

/** Next's `query`: the query string, with the route's params over it. */
const toNextQuery = (context: FileRouteContext, params: NextParams) => {
	const query: Record<string, string | string[]> = {};
	for (const [name, value] of new URL(context.request.url).searchParams) {
		const existing = query[name];
		if (existing === undefined) query[name] = value;
		else
			query[name] = Array.isArray(existing)
				? [...existing, value]
				: [existing, value];
	}

	return { ...query, ...params };
};

const redirectStatus = (redirect: NextRedirect) => {
	const code = redirect.statusCode;
	if (
		code === 301 ||
		code === 302 ||
		code === 303 ||
		code === 307 ||
		code === 308
	)
		return code;

	return redirect.permanent ? 308 : 307;
};

/* Next's result, read the way Next reads it. */
const readResult = async (
	result: unknown,
	context: FileRouteContext,
	routeProp: NextRouteProp,
	source: string
) => {
	if (!isRecord(result))
		throw new Error(
			`${source} returned ${String(result)}; Next expects { props }, { redirect } or { notFound }.`
		);
	if ('notFound' in result && result.notFound === true) throw new NotFound();
	if ('redirect' in result && isRecord(result.redirect)) {
		const { redirect } = result;
		if (!isNextRedirect(redirect))
			throw new Error(
				`${source} returned a redirect without a destination; Next expects { redirect: { destination } }.`
			);

		return context.redirect(redirect.destination, redirectStatus(redirect));
	}
	const props: unknown = 'props' in result ? await result.props : {};

	return { ...(isRecord(props) ? props : {}), [NEXT_ROUTE_PROP]: routeProp };
};

/* What Next gives a path with no locale prefix. */
const localeContext = (route: NextRouteInfo) =>
	route.i18n
		? {
				defaultLocale: route.i18n.defaultLocale,
				locale: route.i18n.defaultLocale,
				locales: [...route.i18n.locales]
			}
		: {};

/* What the page wrapper reads for `useRouter()`. */
const routePropOf = (route: NextRouteInfo, params: NextParams) => {
	const routeProp: NextRouteProp = route.i18n
		? { i18n: route.i18n, params, pattern: route.pattern }
		: { params, pattern: route.pattern };

	return routeProp;
};

const requestUrl = (context: FileRouteContext) => {
	const url = new URL(context.request.url);

	return `${url.pathname}${url.search}`;
};

type GetServerSideProps = (context: {
	defaultLocale?: string;
	locale?: string;
	locales?: string[];
	params: NextParams;
	query: Record<string, string | string[]>;
	req: ReturnType<typeof createNextRequest>;
	res: ReturnType<typeof createNextResponse>;
	resolvedUrl: string;
}) => unknown;

/** `getServerSideProps` as a file route's `load`. */
export const fromGetServerSideProps =
	(getServerSideProps: GetServerSideProps, route: NextRouteInfo) =>
	async (context: FileRouteContext) => {
		const params = toNextParams(context.params, route);
		const query = toNextQuery(context, params);
		const result = await getServerSideProps({
			...localeContext(route),
			params,
			query,
			req: createNextRequest(context.request, query),
			res: createNextResponse(context.set),
			resolvedUrl: requestUrl(context)
		});

		return readResult(
			result,
			context,
			routePropOf(route, params),
			'getServerSideProps'
		);
	};

type GetStaticProps = (context: {
	defaultLocale?: string;
	locale?: string;
	locales?: string[];
	params: NextParams;
	preview?: boolean;
}) => unknown;

/** `getStaticProps` as a file route's `load`. It runs per request here;
 *  `revalidate` is ignored. */
export const fromGetStaticProps =
	(getStaticProps: GetStaticProps, route: NextRouteInfo) =>
	async (context: FileRouteContext) => {
		const params = toNextParams(context.params, route);
		const result = await getStaticProps({
			...localeContext(route),
			params,
			preview: false
		});

		return readResult(
			result,
			context,
			routePropOf(route, params),
			'getStaticProps'
		);
	};

/** A route with no data function still tells the page its params, for
 *  `useRouter().query`. */
export const nextRouteLoad =
	(route: NextRouteInfo) => (context: FileRouteContext) => ({
		[NEXT_ROUTE_PROP]: routePropOf(
			route,
			toNextParams(context.params, route)
		)
	});

type GetStaticPaths = (context: {
	defaultLocale?: string;
	locales?: string[];
}) => unknown;

/* `/blog/[slug]` filled from a path string: Next accepts either. */
const paramsFromPath = (path: string, pattern: string) => {
	const [pathname = ''] = path.split('?');
	const parts = pathname.split('/').filter(Boolean);
	const names = pattern.split('/').filter(Boolean);
	const params: Record<string, string> = {};
	names.forEach((segment, index) => {
		const [, catchAllName] = /^\[\.\.\.(.+)\]$/.exec(segment) ?? [];
		const [, singleName] = /^\[(.+)\]$/.exec(segment) ?? [];
		if (catchAllName) params[catchAllName] = parts.slice(index).join('/');
		else if (singleName) params[singleName] = parts[index] ?? '';
	});

	return params;
};

/** `getStaticPaths` as a file route's `entries()`. `fallback` is ignored:
 *  a path it didn't list is still rendered on request, as `load` runs. */
export const fromGetStaticPaths =
	(getStaticPaths: GetStaticPaths, route: NextRouteInfo) => async () => {
		const { defaultLocale, locales } = localeContext(route);
		const result: unknown = await getStaticPaths({
			defaultLocale,
			locales
		});
		if (!isRecord(result) || !Array.isArray(result.paths)) return [];

		// A path listed for another locale is served under that locale's
		// prefix in Next, which has no counterpart here.
		const unprefixed = result.paths.filter(
			(entry: unknown) =>
				!isRecord(entry) ||
				entry.locale === undefined ||
				entry.locale === defaultLocale
		);

		return unprefixed.map((entry: unknown) => {
			if (typeof entry === 'string')
				return paramsFromPath(entry, route.pattern);
			const params =
				isRecord(entry) && isRecord(entry.params) ? entry.params : {};
			const flat: Record<string, string> = {};
			for (const [name, value] of Object.entries(params))
				flat[name] = Array.isArray(value)
					? value.map(String).join('/')
					: String(value);

			return flat;
		});
	};
