import type { FileRouteParams } from './fileRoutes';
import type { AbsoluteRegister } from './routeRegistration';

/* The project's routes, as types, so a link can be checked.
 *
 * `route('/blog/:slug', { slug })` builds the URL, and the path and its
 * params are both checked: an unknown path, a missing param and a
 * misspelled one are all `tsc` errors naming the route.
 *
 * Why a function and not a typed `href`: because of where links are
 * written. The cross-framework navigation layer intercepts plain
 * `a[href]` (client/navigation.ts), and the example app holds 76 `<a>` to
 * one `<Link>`. React, Svelte and Vue do each have a `Link` whose `href`
 * prop a typed union could check — their own checkers check component
 * props — but those are per-framework router links, a small minority of
 * the link sites. Angular's is a directive on a plain `<a>`, so the
 * `href` is the native attribute and not checkable at all, and an
 * `<a href>` anywhere, or a link in an HTML or HTMX route, is beyond any
 * union's reach.
 *
 * A function covers all of that, and two places a prop cannot go at all:
 * the `redirect` of a server module, and a prefetch call.
 *
 * Filled in by declaration merging, exactly as `AbsoluteManifestKeys` is
 * (types/manifest.ts): `absolute dev`, `absolute build` and
 * `absolute typecheck` derive the project's routes from its source tree —
 * no build needed — and write `.absolutejs/types/routes.d.ts`:
 *
 *   declare module '@absolutejs/absolute' {
 *     interface AbsoluteRouteMap { '/blog/:slug': true; … }
 *   }
 *
 * The keys are TYPED paths (`:name`, and `:name?` for an `[[optional]]`
 * segment), not the paths Elysia registers: `[...rest]` registers as
 * `/docs/*` and is typed `/docs/:rest`, which is the name the route file
 * gave it and the one a caller has to supply.
 */
// An interface, not a type: declaration merging is how the routes get in.
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions, @typescript-eslint/no-empty-object-type
export interface AbsoluteRouteMap {}

/* The registered app's GET paths, from the tree Elysia keeps in its type:
 * `{ blog: { ':slug': { get: Schema } } }` is `/blog/:slug`. A leaf is a
 * method's schema (it has `params`, `query` and `response`); anything else
 * is a path segment. Only GET: a link is a GET. */
type RouteSchemaLike = { params: unknown; query: unknown; response: unknown };

type GetPathsOf<Tree, Prefix extends string> = Tree extends unknown
	? GetPathsIn<Tree, Prefix>
	: never;

type GetPathsIn<Tree, Prefix extends string> = {
	[Key in keyof Tree & string]: Tree[Key] extends RouteSchemaLike
		? Key extends 'get'
			? Prefix extends ''
				? '/'
				: Prefix
			: never
		: GetPathsIn<Tree[Key], `${Prefix}/${Key}`>;
}[keyof Tree & string];

/* Every registered app's route tree. Each member of `AbsoluteRegister`
 * is an app: one generated declaration per project registers its own
 * under its own key, and a hand-written registration uses `app`. A
 * program holding several projects (a monorepo checked at once) therefore
 * sees the routes of all of them, as it sees all their file routes, where
 * one shared key would conflict and keep whichever was declared first. */
type RegisteredTree = {
	[Key in keyof AbsoluteRegister]: AbsoluteRegister[Key] extends {
		'~Routes': infer Tree;
	}
		? Tree
		: never;
}[keyof AbsoluteRegister];

/** The GET paths of the app named in `AbsoluteRegister`, as Elysia
 *  registers them (`/blog/:slug`, `/docs/*`), or `never` when no app is
 *  registered. */
export type RegisteredRoutePath = [RegisteredTree] extends [never]
	? never
	: GetPathsOf<RegisteredTree, ''>;

/* The GET schema at a registered path, for its `query`, in whichever
 * registered app has that path. */
type SchemaAt<Tree, Path extends string> = Tree extends unknown
	? SchemaIn<Tree, Path>
	: never;

type SchemaIn<Tree, Path extends string> = Path extends '/'
	? Tree extends { get: infer Schema }
		? Schema
		: never
	: Path extends `/${infer Head}/${infer Rest}`
		? Head extends keyof Tree
			? SchemaIn<Tree[Head], `/${Rest}`>
			: never
		: Path extends `/${infer Last}`
			? Last extends keyof Tree
				? SchemaIn<Tree[Last], '/'>
				: never
			: never;

/* Written as an indexed access over a mapped type rather than
 * `Extract<keyof AbsoluteRouteMap, string>`, because TypeScript resolves
 * this one to the concrete union and so PRINTS the project's routes in
 * the error for a path that is not one of them. With `Extract` the same
 * error said only "not assignable to parameter of type
 * 'keyof AbsoluteRouteMap'", which names nothing a reader can act on. */
type FileRoutePath = {
	[Key in keyof AbsoluteRouteMap]: Key;
}[keyof AbsoluteRouteMap] &
	string;

type KnownRoutePath = FileRoutePath | RegisteredRoutePath;

/** A route of this project once it has them: its file routes and, when
 *  an app is registered (`AbsoluteRegister`), every GET route the app
 *  registers. Any string before — a project with neither, or one that has
 *  never run an AbsoluteJS command. Mirrors `ManifestKey`. */
export type AbsoluteRoutePath = [KnownRoutePath] extends [never]
	? string
	: { [Path in KnownRoutePath]: Path }[KnownRoutePath];

/** A param value `route()` accepts. Numbers are common enough in a path
 *  (`/posts/:id`) that requiring `String(id)` at every call site would be
 *  noise; they are stringified on the way in. */
export type RouteParamValue = number | string;

/* Elysia's wildcard (`/docs/*`) is the param `*`; a file route's
 * `[...rest]` is typed `:rest` and needs nothing extra. */
type WildcardKey<Path extends string> = Path extends `${string}*` ? '*' : never;

type ParamsOf<Path extends string> = {
	[
		Key in keyof FileRouteParams<Path> | WildcardKey<Path>
	]: Key extends keyof FileRouteParams<Path>
		? undefined extends FileRouteParams<Path>[Key]
			? RouteParamValue | undefined
			: RouteParamValue
		: RouteParamValue;
};

/** A search param value `route()` accepts. A list repeats the key
 *  (`?tag=a&tag=b`); `undefined` leaves the key out. */
export type RouteQueryValue = boolean | number | string;

type LooseQuery = Record<
	string,
	RouteQueryValue | readonly RouteQueryValue[] | undefined
>;

/* A registered route with a `query` schema takes exactly that; any other
 * route takes any search params. */
type QueryOf<Path extends string> = [RegisteredTree] extends [never]
	? LooseQuery
	: SchemaAt<RegisteredTree, Path> extends { query: infer Query }
		? unknown extends Query
			? LooseQuery
			: Query
		: LooseQuery;

/** `route()`'s options: search params, typed from the route's Elysia
 *  `query` schema when it has one, and a hash. */
export type RouteOptions<Path extends string> = {
	hash?: string;
	query?: QueryOf<Path>;
};

/** `route()`'s arguments after the path: params, required for a path
 *  with them and absent for one without, then options.
 *
 *  Two branches exist only to keep the ERROR MESSAGE honest, and both were
 *  measured rather than reasoned about:
 *
 *  `string extends Path` — a project with no route map has
 *  `AbsoluteRoutePath = string`, and `FileRouteParams<string>` is
 *  `Record<string, string>`, whose `keyof` is `string`, not `never`.
 *  Without this branch params would be REQUIRED for every call in exactly
 *  the projects that have no types to check them against.
 *
 *  `Path extends AbsoluteRoutePath` — a path that is not a route at all
 *  still infers as its own literal, so without this branch the params
 *  were computed from the CONSTRAINT instead, and a typo reported
 *  "Expected 2 arguments, but got 1" rather than naming the path. Being
 *  permissive about params for a path that cannot be a route leaves the
 *  constraint violation as the only error, which is the one worth
 *  reading: it names the bad path and lists the real ones. */
export type RouteParamsArgs<Path extends string> = string extends Path
	? [
			paramsOrOptions?:
				| Record<string, RouteParamValue | undefined>
				| RouteOptions<Path>,
			options?: RouteOptions<Path>
		]
	: Path extends AbsoluteRoutePath
		? [keyof ParamsOf<Path>] extends [never]
			? [options?: RouteOptions<Path>]
			: [params: ParamsOf<Path>, options?: RouteOptions<Path>]
		: [params?: Record<string, RouteParamValue | undefined>];

/* An href that reaches a route: each `:param` and `*` becomes any text,
 * and an optional `:param?` segment may be left out. */
type SegmentsOf<Path extends string> =
	Path extends `/${infer Head}/${infer Rest}`
		? [Head, ...SegmentsOf<`/${Rest}`>]
		: Path extends `/${infer Last}`
			? [Last]
			: [];

type HrefOfSegments<Segments extends string[]> = Segments extends [
	infer Head extends string,
	...infer Rest extends string[]
]
	? Head extends `:${string}?`
		? HrefOfSegments<Rest> | `/${string}${HrefOfSegments<Rest>}`
		: Head extends `:${string}` | '*'
			? `/${string}${HrefOfSegments<Rest>}`
			: `/${Head}${HrefOfSegments<Rest>}`
	: '';

type HrefOf<Path extends string> =
	HrefOfSegments<SegmentsOf<Path>> extends infer Href extends string
		? Href extends ''
			? '/'
			: Href
		: never;

type RouteHrefOf<Path extends string> =
	HrefOf<Path> | `${HrefOf<Path>}?${string}` | `${HrefOf<Path>}#${string}`;

/** What a framework `Link` accepts as its target. Any string until an app
 *  is registered (`AbsoluteRegister`), because until then the route map
 *  holds file routes only and a link to a route the app registers by hand
 *  would be a false error. Once one is: a path one of the routes serves
 *  (with any search and hash), another site (`https:`, `http:`,
 *  `mailto:`, `tel:`, `sms:`), a same-page `#hash` or `?query`, or an
 *  explicitly relative `./` or `../` path. `route()` builds one. */
export type RouteHref = [RegisteredRoutePath] extends [never]
	? string
	: | { [Path in KnownRoutePath]: RouteHrefOf<Path> }[KnownRoutePath]
		| `${'http' | 'https'}://${string}`
		| `${'mailto' | 'sms' | 'tel'}:${string}`
		| `${'#' | '?' | './' | '../'}${string}`;

/** `route()`'s signature. Declared rather than inferred so the published
 *  type returns `RouteHref`, which an app's registered routes narrow, and
 *  `<Link href={route(…)}>` accepts what `route()` builds. */
export type RouteFunction = <Path extends AbsoluteRoutePath>(
	path: Path,
	...args: RouteParamsArgs<Path>
) => RouteHref;
