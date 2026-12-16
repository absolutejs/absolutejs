/* What a converted Next.js page knows about its route, shared by the server
 * adapters (data.ts, api.ts) and the browser hooks (router.tsx). No server
 * imports here: the hooks ship to the browser. */

/** What the converter knows about the route a data function belongs to. */
export type NextRouteInfo = {
	/** Params that were `[...name]` in Next: given to the function as arrays. */
	catchAll?: readonly string[];
	/** next.config's `i18n`: the data functions get `defaultLocale` as their
	 *  `locale`, as Next gives an unprefixed path. */
	i18n?: { defaultLocale: string; locales: readonly string[] };
	/** The page's Next path, e.g. `/blog/[slug]`: what `useRouter().pathname` is. */
	pattern: string;
};

export type NextParams = Record<string, string | string[]>;

/** The props key the page wrapper reads the route from (withNextPage). */
export const NEXT_ROUTE_PROP = '__nextRoute';
export type NextRouteProp = {
	/** next.config's `i18n`, for `useRouter().locale`. */
	i18n?: NextRouteInfo['i18n'];
	params: NextParams;
	pattern: string;
};

const splitCatchAll = (value: string) =>
	value.split('/').filter(Boolean).map(decodeURIComponent);

/** A file route's params in Next's shape: catch-alls split into arrays. */
export const toNextParams = (
	params: Record<string, string | undefined> | undefined,
	route: NextRouteInfo
) => {
	const next: NextParams = {};
	// Elysia gives a route without params none at all.
	for (const [name, value] of Object.entries(params ?? {})) {
		if (value === undefined) continue;
		// Elysia names a catch-all `*`; the route knows its Next name.
		const catchAll = name === '*' ? route.catchAll?.[0] : undefined;
		if (catchAll) next[catchAll] = splitCatchAll(value);
		else if (name !== '*')
			next[name] = route.catchAll?.includes(name)
				? splitCatchAll(value)
				: value;
	}

	return next;
};
