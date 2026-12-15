/* Server adapters for a converted App Router app (docs/NEXTJS_MIGRATION_PLAN.md).
 *
 * The converter moves what an async page awaited into its route's
 * `load` (`nextAppLoad`), `generateStaticParams` into `entries`, and
 * `metadata`/`generateMetadata` into the route's `metadata`; `route.ts`
 * handlers are mounted with `nextRouteHandler`. Each runs the app's own
 * function with the arguments Next gives it. */

import { NotFound } from 'elysia';
import type { FileRouteContext } from '../../types/fileRoutes';
import type { RouteMetadata, RouteMetadataContext } from '../../types/routeMetadata';
import { NextNavigationSignal } from './navigation';
import { NEXT_ROUTE_PROP, type NextParams, type NextRouteInfo, toNextParams } from './route';
import type { Metadata } from './types';

type SearchParams = Record<string, string | string[]>;

/** What the page's async body was given in Next: `params` and `searchParams`. */
export type NextAppPageProps = { params: NextParams; searchParams: SearchParams };

const searchParamsOf = (request: Request): SearchParams => {
	const result: SearchParams = {};
	for (const [name, value] of new URL(request.url).searchParams) {
		const existing = result[name];
		if (existing === undefined) result[name] = value;
		else result[name] = Array.isArray(existing) ? [...existing, value] : [existing, value];
	}

	return result;
};

/** A route's `load` from the part of an async page that ran before its JSX.
 *  `notFound()` and `redirect()` from `next/navigation` work as in Next. */
export const nextAppLoad =
	<Loaded extends Record<string, unknown>>(
		body: ((props: NextAppPageProps) => Promise<Loaded> | Loaded) | undefined,
		route: NextRouteInfo
	) =>
	async (context: FileRouteContext) => {
		const params = toNextParams(context.params as Record<string, string | undefined>, route);
		const searchParams = searchParamsOf(context.request);
		const routeProp = { [NEXT_ROUTE_PROP]: { params, pattern: route.pattern } };
		try {
			const loaded = body ? await body({ params, searchParams }) : ({} as Loaded);

			return { params, searchParams, ...loaded, ...routeProp };
		} catch (error) {
			if (!(error instanceof NextNavigationSignal)) throw error;
			if (error.kind === 'not-found') throw new NotFound();

			return context.redirect(error.location ?? '/', error.status === 308 ? 308 : 307);
		}
	};

/** The page's props once `load` ran: what the hoisted body returned. */
export type NextLoadedProps<Load extends (...args: never[]) => unknown> = Exclude<Awaited<ReturnType<Load>>, Response>;

/** `generateStaticParams` as the route's `entries`: catch-all arrays joined. */
export const fromGenerateStaticParams =
	(generate: () => Promise<NextParams[]> | NextParams[]) =>
	async () =>
		(await generate()).map((params) =>
			Object.fromEntries(Object.entries(params).map(([name, value]) => [name, Array.isArray(value) ? value.join('/') : String(value)]))
		);

const firstImage = (images: unknown) => {
	const image = Array.isArray(images) ? images[0] : images;
	if (typeof image === 'string') return { url: image };
	if (image && typeof image === 'object') return image as { alt?: string; height?: number; url?: string | URL; width?: number };

	return undefined;
};

const text = (value: unknown) => (typeof value === 'string' ? value : value instanceof URL ? value.href : undefined);

/** Next's `Metadata` in the route's metadata shape. */
export const toRouteMetadata = (metadata: Metadata | null | undefined): RouteMetadata => {
	if (!metadata) return {};
	const result: RouteMetadata = {};
	if (metadata.title) result.title = metadata.title as RouteMetadata['title'];
	if (typeof metadata.description === 'string') result.description = metadata.description;
	const alternates = metadata.alternates as { canonical?: unknown } | undefined;
	const canonical = text(alternates?.canonical);
	if (canonical) result.canonical = canonical;
	const og = metadata.openGraph as Record<string, unknown> | null | undefined;
	if (og) {
		const image = firstImage(og.images);
		result.openGraph = {
			description: text(og.description),
			image: text(image?.url),
			imageAlt: image?.alt,
			imageHeight: image?.height,
			imageWidth: image?.width,
			locale: text(og.locale),
			siteName: text(og.siteName),
			title: text(og.title),
			type: text(og.type),
			url: text(og.url)
		};
	}
	const twitter = metadata.twitter as Record<string, unknown> | null | undefined;
	if (twitter) {
		const image = firstImage(twitter.images);
		result.twitter = {
			card: text(twitter.card) as NonNullable<RouteMetadata['twitter']>['card'],
			creator: text(twitter.creator),
			description: text(twitter.description),
			image: text(image?.url),
			site: text(twitter.site),
			title: text(twitter.title)
		};
	}
	const robots = metadata.robots;
	if (robots && typeof robots === 'object') {
		const { follow, index, nocache } = robots as Record<string, unknown>;
		result.robots = { follow: follow as boolean | undefined, index: index as boolean | undefined, noarchive: nocache as boolean | undefined };
	}
	const meta: { content: string; name: string }[] = [];
	const keywords = metadata.keywords;
	if (keywords) meta.push({ content: Array.isArray(keywords) ? keywords.join(', ') : String(keywords), name: 'keywords' });
	for (const name of ['applicationName', 'generator', 'creator', 'publisher', 'category'] as const) {
		const value = metadata[name];
		if (typeof value === 'string') meta.push({ content: value, name: name === 'applicationName' ? 'application-name' : name });
	}
	if (meta.length > 0) result.meta = meta;

	return result;
};

/** `export const metadata` or `generateMetadata` as the route's `metadata`. */
export const fromNextMetadata = (
	metadata: Metadata | ((props: NextAppPageProps, parent: Promise<Metadata>) => Promise<Metadata> | Metadata),
	route: NextRouteInfo
) => {
	if (typeof metadata !== 'function') return toRouteMetadata(metadata);

	return async (context: RouteMetadataContext) =>
		toRouteMetadata(
			await metadata(
				{ params: toNextParams(context.params, route), searchParams: searchParamsOf(context.request) },
				Promise.resolve({})
			)
		);
};

/** A `route.ts` handler (`export async function GET(request, { params })`)
 *  as an Elysia handler. */
export const nextRouteHandler =
	(handler: (request: Request, context: { params: Promise<NextParams> & NextParams }) => unknown, route: NextRouteInfo) =>
	async ({ params, request }: { params?: Record<string, string | undefined>; request: Request }) => {
		const nextParams = toNextParams(params, route);
		const { NextRequest } = await import('./server');
		const response = await handler(new NextRequest(request), { params: Object.assign(Promise.resolve(nextParams), nextParams) });

		return response instanceof Response ? response : new Response(null, { status: 204 });
	};
