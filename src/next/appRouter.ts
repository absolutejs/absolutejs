/* Server adapters for a converted App Router app (docs/NEXTJS_MIGRATION_PLAN.md).
 *
 * The converter moves what an async page awaited into its route's
 * `load` (`nextAppLoad`), `generateStaticParams` into `entries`, and
 * `metadata`/`generateMetadata` into the route's `metadata`; `route.ts`
 * handlers are mounted with `nextRouteHandler`. Each runs the app's own
 * function with the arguments Next gives it. */

import { runWithCookieScope, withSetCookies } from './cookieScope';
import { NotFound } from 'elysia';
import type { FileRouteContext } from '../../types/fileRoutes';
import type { TwitterCard } from '../../types/metadata';
import type {
	RouteMetadata,
	RouteMetadataContext
} from '../../types/routeMetadata';
import { NextNavigationSignal } from './navigation';
import { NextRequest } from './server';
import {
	NEXT_ROUTE_PROP,
	type NextParams,
	type NextRouteInfo,
	type NextRouteProp,
	toNextParams
} from './route';
import type { Metadata } from './types';

type SearchParams = Record<string, string | string[]>;

/** What the page's async body was given in Next: `params` and `searchParams`. */
export type NextAppPageProps = {
	params: Promise<NextParams> & NextParams;
	searchParams: Promise<SearchParams> & SearchParams;
};

/* Next 15+ awaits them, Next 13–14 reads them directly: both work. */
const promiseAndValue = <Value extends object>(value: Value) =>
	Object.assign(Promise.resolve(value), value);

const searchParamsOf = (request: Request) => {
	const result: SearchParams = {};
	for (const [name, value] of new URL(request.url).searchParams) {
		const existing = result[name];
		if (existing === undefined) result[name] = value;
		else
			result[name] = Array.isArray(existing)
				? [...existing, value]
				: [existing, value];
	}

	return result;
};

/* The app's function declared its own view of what Next passes it (its
 * route's param names, `params` awaited or read directly). The adapters
 * pass Next's objects, which carry `params` as every such view expects. */
const isAppView = <View extends object>(value: object): value is View =>
	'params' in value;

const viewError = () =>
	new Error(
		'Next passes { params }: the adapter built an object without it.'
	);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

const TWITTER_CARDS: readonly NonNullable<TwitterCard['card']>[] = [
	'app',
	'player',
	'summary',
	'summary_large_image'
];
const isTwitterCard = (
	value: unknown
): value is NonNullable<TwitterCard['card']> =>
	TWITTER_CARDS.some((card) => card === value);
const optionalBoolean = (value: unknown) =>
	typeof value === 'boolean' ? value : undefined;
const optionalNumber = (value: unknown) =>
	typeof value === 'number' ? value : undefined;
const optionalString = (value: unknown) =>
	typeof value === 'string' ? value : undefined;

/** A route's `load` from the part of an async page that ran before its JSX.
 *  `notFound()` and `redirect()` from `next/navigation` work as in Next. */
export const nextAppLoad =
	<Props extends object, Loaded extends Record<string, unknown>>(
		body: ((props: Props) => Promise<Loaded> | Loaded) | undefined,
		route: NextRouteInfo
	) =>
	async (context: FileRouteContext) => {
		const params = toNextParams(context.params, route);
		const searchParams = searchParamsOf(context.request);
		const routeProp: { [NEXT_ROUTE_PROP]: NextRouteProp } = {
			[NEXT_ROUTE_PROP]: { params, pattern: route.pattern }
		};
		try {
			const pageProps: NextAppPageProps = {
				params: promiseAndValue(params),
				searchParams: promiseAndValue(searchParams)
			};
			if (!isAppView<Props>(pageProps)) throw viewError();
			// No hoisted body: the page only reads its params.
			const loaded = Object.assign(
				{},
				body ? await body(pageProps) : undefined
			);

			return { params, searchParams, ...loaded, ...routeProp };
		} catch (error) {
			if (!(error instanceof NextNavigationSignal)) throw error;
			if (error.kind === 'not-found') throw new NotFound();

			return context.redirect(
				error.location ?? '/',
				error.status === 308 ? 308 : 307
			);
		}
	};

/** The `load` of a route that renders on the server only
 *  (`client = 'none'`): the page keeps its own awaits, and gets `params`
 *  and `searchParams` as Next gives them, promises that are also the
 *  values. Never serialized, so they need not be plain. */
export const nextServerOnlyLoad =
	(route: NextRouteInfo) => (context: FileRouteContext) => {
		const params = toNextParams(context.params, route);
		const routeProp: { [NEXT_ROUTE_PROP]: NextRouteProp } = {
			[NEXT_ROUTE_PROP]: { params, pattern: route.pattern }
		};

		return {
			params: promiseAndValue(params),
			searchParams: promiseAndValue(searchParamsOf(context.request)),
			...routeProp
		};
	};

/** The page's props once `load` ran: what the hoisted body returned. */
export type NextLoadedProps<Load extends (...args: never[]) => unknown> =
	Exclude<Awaited<ReturnType<Load>>, Response>;

/** `generateStaticParams` as the route's `entries`: catch-all arrays joined. */
export const fromGenerateStaticParams =
	(generate: () => Promise<NextParams[]> | NextParams[]) => async () =>
		(await generate()).map((params) =>
			Object.fromEntries(
				Object.entries(params).map(([name, value]) => [
					name,
					Array.isArray(value) ? value.join('/') : String(value)
				])
			)
		);

const firstImage = (images: unknown) => {
	const image = Array.isArray(images) ? images[0] : images;
	if (typeof image === 'string') return { url: image };
	if (!isRecord(image)) return undefined;

	return {
		alt: optionalString(image.alt),
		height: optionalNumber(image.height),
		url: image.url,
		width: optionalNumber(image.width)
	};
};

const text = (value: unknown) => {
	if (typeof value === 'string') return value;

	return value instanceof URL ? value.href : undefined;
};

/** Next's `Metadata` in the route's metadata shape. */
export const fromNextMetadata = <Props extends object>(
	metadata:
		| Metadata
		| ((
				props: Props,
				parent: Promise<Metadata>
		  ) => Promise<Metadata> | Metadata),
	route: NextRouteInfo
) => {
	if (typeof metadata !== 'function') return toRouteMetadata(metadata);

	return async (context: RouteMetadataContext) => {
		const pageProps: NextAppPageProps = {
			params: promiseAndValue(toNextParams(context.params, route)),
			searchParams: promiseAndValue(searchParamsOf(context.request))
		};
		if (!isAppView<Props>(pageProps)) throw viewError();

		return toRouteMetadata(await metadata(pageProps, Promise.resolve({})));
	};
};
export const nextRouteHandler =
	<Context extends object>(
		handler: (request: NextRequest, context: Context) => unknown,
		route: NextRouteInfo
	) =>
	async ({
		params,
		request
	}: {
		params?: Record<string, string | undefined>;
		request: Request;
	}) => {
		const nextParams = toNextParams(params, route);
		const context: Pick<NextAppPageProps, 'params'> = {
			params: promiseAndValue(nextParams)
		};
		if (!isAppView<Context>(context)) throw viewError();
		// cookies() sets and deletes here, as in Next (cookieScope.ts).
		const setCookies: string[] = [];
		const response = await runWithCookieScope(
			() => handler(new NextRequest(request), context),
			setCookies
		);

		return withSetCookies(
			response instanceof Response
				? response
				: new Response(null, { status: 204 }),
			setCookies
		);
	};
export const toRouteMetadata = (metadata: Metadata | null | undefined) => {
	const result: RouteMetadata = {};
	if (!metadata) return result;
	if (metadata.title) result.title = metadata.title;
	if (typeof metadata.description === 'string')
		result.description = metadata.description;
	const canonical = text(metadata.alternates?.canonical);
	if (canonical) result.canonical = canonical;
	const { openGraph } = metadata;
	if (openGraph) {
		const image = firstImage(openGraph.images);
		result.openGraph = {
			description: text(openGraph.description),
			image: text(image?.url),
			imageAlt: image?.alt,
			imageHeight: image?.height,
			imageWidth: image?.width,
			locale: text(openGraph.locale),
			siteName: text(openGraph.siteName),
			title: text(openGraph.title),
			type: text(openGraph.type),
			url: text(openGraph.url)
		};
	}
	const { twitter } = metadata;
	if (twitter) {
		const image = firstImage(twitter.images);
		result.twitter = {
			card: isTwitterCard(twitter.card) ? twitter.card : undefined,
			creator: text(twitter.creator),
			description: text(twitter.description),
			image: text(image?.url),
			site: text(twitter.site),
			title: text(twitter.title)
		};
	}
	const { robots } = metadata;
	if (robots && typeof robots === 'object') {
		const { follow, index, nocache } = robots;
		result.robots = {
			follow: optionalBoolean(follow),
			index: optionalBoolean(index),
			noarchive: optionalBoolean(nocache)
		};
	}
	const meta: { content: string; name: string }[] = [];
	const { keywords } = metadata;
	if (keywords)
		meta.push({
			content: Array.isArray(keywords)
				? keywords.join(', ')
				: String(keywords),
			name: 'keywords'
		});
	for (const name of [
		'applicationName',
		'generator',
		'creator',
		'publisher',
		'category'
	] as const) {
		const value = metadata[name];
		if (typeof value === 'string')
			meta.push({
				content: value,
				name: name === 'applicationName' ? 'application-name' : name
			});
	}
	if (meta.length > 0) result.meta = meta;

	return result;
};
