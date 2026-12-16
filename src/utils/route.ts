import type {
	RouteFunction,
	RouteHref,
	RouteParamValue,
	RouteQueryValue
} from '../../types/routeMap';

/* Building a URL for one of the project's routes, with the path and its
 * params both checked — see types/routeMap.ts for why this is a function
 * rather than a typed `href`.
 *
 * No generated code is imported to make this work: the route map is types
 * only, so `route()` is an ordinary function with no runtime dependency
 * on the build, and it runs the same on a server, in a client bundle and
 * in a test. */

const PARAM_SEGMENT = /^:(.+?)(\?)?$/;
const WILDCARD = '*';

/* Each param value is encoded per `/`-separated part, so a `/` inside a
 * value stays a path separator.
 *
 * That is what a `[...catchAll]` route needs — `route('/docs/:rest', {
 * rest: 'guide/routing' })` has to come out as `/docs/guide/routing` — and
 * the typed path cannot say which param is the catch-all one: `[...rest]`
 * and `[rest]` are both typed `:rest`. So the rule is uniform rather than
 * per-param, which also makes it the same rule a template string follows
 * today, minus the missing encoding. A value with a `/` in it that was
 * NOT meant as a catch-all therefore becomes two segments and will not
 * match — visible immediately, where silently encoding it to `%2F` would
 * produce a URL that 404s for a reason nobody can see. */
const encodeValue = (value: RouteParamValue) =>
	String(value).split('/').map(encodeURIComponent).join('/');

/** A filled path, or the name of the param that had no value. Separate
 *  from `route()` because the sitemap fills the same paths and wants to
 *  SKIP a route it cannot fill rather than throw: a dynamic route whose
 *  `entries()` omits a param is one URL missing from a sitemap, not a
 *  reason to fail a build. */
type SegmentFill =
	| { kind: 'drop' }
	| { kind: 'keep'; value: string }
	| { kind: 'missing'; name: string };

const fillSegment = (
	segment: string,
	params: Record<string, RouteParamValue | undefined>
) => {
	/* Elysia's wildcard is the param `*`, and like a catch-all it keeps
	 * the `/`s in its value. */
	const match =
		segment === WILDCARD
			? [segment, WILDCARD, undefined]
			: PARAM_SEGMENT.exec(segment);
	const [, name, optional] = match ?? [];
	if (!match || name === undefined) {
		const literal: SegmentFill = { kind: 'keep', value: segment };

		return literal;
	}
	const value = params[name];
	if (value !== undefined && value !== '') {
		const given: SegmentFill = { kind: 'keep', value: encodeValue(value) };

		return given;
	}

	/* An optional segment with no value is dropped, which is the shorter
	 * of the paths an `[[optional]]` route registers. */
	const absent: SegmentFill = optional
		? { kind: 'drop' }
		: { kind: 'missing', name };

	return absent;
};

export const fillRoutePath = (
	path: string,
	params: Record<string, RouteParamValue | undefined>
): { missing: string } | { url: string } => {
	const filled: string[] = [];
	for (const segment of path.split('/')) {
		const result = fillSegment(segment, params);
		if (result.kind === 'missing') return { missing: result.name };
		if (result.kind === 'keep') filled.push(result.value);
	}
	const joined = filled.join('/');

	// Every path starts with `/`, so a path whose only segment was an
	// absent optional one collapses to nothing.
	return { url: joined === '' ? '/' : joined };
};

const hasParams = (path: string) =>
	path
		.split('/')
		.some((segment) => segment === WILDCARD || PARAM_SEGMENT.test(segment));

const isQueryValue = (value: unknown): value is RouteQueryValue =>
	typeof value === 'string' ||
	typeof value === 'number' ||
	typeof value === 'boolean';

const appendQuery = (search: URLSearchParams, key: string, value: unknown) => {
	const values: unknown[] = Array.isArray(value) ? value : [value];
	values
		.filter(isQueryValue)
		.forEach((one) => search.append(key, String(one)));
};

/* The arguments are typed per path at the call site; here they are read
 * as what they are at runtime. */
const entriesOf = (value: unknown) =>
	typeof value === 'object' && value !== null ? Object.entries(value) : [];

const paramsOf = (value: unknown) => {
	const params: Record<string, RouteParamValue | undefined> = {};
	entriesOf(value).forEach(([key, one]) => {
		if (typeof one === 'string' || typeof one === 'number')
			params[key] = one;
	});

	return params;
};

const withOptions = (url: string, options: unknown) => {
	const search = new URLSearchParams();
	const fields = new Map(entriesOf(options));
	entriesOf(fields.get('query')).forEach(([key, value]) =>
		appendQuery(search, key, value)
	);
	const query = search.toString();
	const given = fields.get('hash');
	const hash = typeof given === 'string' ? given.replace(/^#/, '') : '';

	return `${url}${query ? `?${query}` : ''}${hash ? `#${encodeURI(hash)}` : ''}`;
};

/** The URL for one of the project's routes.
 *
 *  ```ts
 *  route('/pricing');
 *  route('/blog/:slug', { slug: post.slug });
 *  route('/:lang?/about', { lang: undefined }); // → /about
 *  route('/search', { query: { q: 'shoes', page: 2 } }); // → /search?q=shoes&page=2
 *  route('/blog/:slug', { slug }, { hash: 'comments' });
 *  ```
 *
 *  The path is checked against the project's routes and the params
 *  against that path's own segments, so a renamed `[slug]` fails every
 *  call site rather than 404ing at runtime. A project with no generated
 *  route map accepts any path, so this is usable before `fileRoutes` is
 *  turned on.
 *
 *  Paths come from the project's file routes and, once an app is
 *  registered (`AbsoluteRegister`), every GET route it registers. Options
 *  come after the params (first, for a path with none): `query`, typed
 *  from the route's Elysia `query` schema when it has one, and `hash`.
 *
 *  Returns a `RouteHref`, so `<Link href={route(…)}>` accepts it: the
 *  path was checked against the app's routes, so the URL reaches one. */
export const route: RouteFunction = (path, ...args) => {
	const [first, second] = args;
	const takesParams = hasParams(path);
	const filled = fillRoutePath(path, takesParams ? paramsOf(first) : {});
	const options: unknown = takesParams ? second : first;
	if ('missing' in filled)
		throw new Error(
			`route("${path}") is missing the "${filled.missing}" param. Pass it as route("${path}", { ${filled.missing}: … }).`
		);

	// A URL for one of the app's routes by construction: eslint.config.mjs.
	return withOptions(filled.url, options) as RouteHref;
};
