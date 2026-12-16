/* The app's `basePath` on the links it renders.
 *
 * A link names a route of the app (`/about`); the browser has to be sent
 * to the address the app is served at (`/docs/about`), or, behind a proxy
 * that strips the prefix, the click leaves the app for the site at the
 * origin's root. Every framework's `<Link>` (and Next's `next/link` and
 * `router.push`, which ride on them) renders its `href` through here.
 *
 * The prefix is added to every root-absolute link, one already starting
 * with it included, as Next.js does: an app at `/docs` with a route of its
 * own at `/docs/intro` links to it as `/docs/docs/intro`, which is how the
 * server reaches it (it takes the prefix off once,
 * plugins/basePathPrefix.ts). Relative links, `#hash` links and other
 * sites are left alone.
 *
 * Read on the server from the process (`ABSOLUTE_BASE_PATH`, which
 * `basePath` in the config sets) and in the browser from what the page's
 * head left (`window.__ABSOLUTE_BASE_PATH__`, utils/basePath.ts), so the
 * server's markup and the hydrated markup agree. */

const normalize = (raw: string | undefined) => {
	const trimmed = raw?.trim().replace(/\/+$/, '') ?? '';
	if (trimmed === '') return '';

	return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
};

const readString = (owner: unknown, key: string) => {
	if (typeof owner !== 'object' || owner === null) return undefined;
	const value: unknown = Reflect.get(owner, key);

	return typeof value === 'string' ? value : undefined;
};

/** The prefix links get: `''` when the app has none. */
/* Read through `Reflect` and no imports: the Angular link directive uses
 * this too, and it compiles in a workspace that has neither the
 * framework's globals nor Node's types (scripts/build.ts). */
export const linkBasePath = () => {
	if (typeof window !== 'undefined')
		return readString(window, '__ABSOLUTE_BASE_PATH__') ?? '';
	const env: unknown = Reflect.get(
		Reflect.get(globalThis, 'process') ?? {},
		'env'
	);

	return normalize(readString(env, 'ABSOLUTE_BASE_PATH'));
};

/** `href` at the address the app is served at. */
export const withLinkBasePath = (href: string, base = linkBasePath()) => {
	if (base === '' || !href.startsWith('/') || href.startsWith('//'))
		return href;
	// The root carries nothing after the prefix: `/docs`, `/docs?q`.
	if (href === '/' || href.startsWith('/?') || href.startsWith('/#'))
		return `${base}${href.slice(1)}`;

	return `${base}${href}`;
};

/** A path the browser is at, as the app's routes name it: the prefix
 *  taken off once. Left as it is when not under the prefix. */
export const withoutLinkBasePath = (path: string, base = linkBasePath()) => {
	if (base === '') return path;
	if (path === base) return '/';
	const rest = path.slice(base.length);
	if (!path.startsWith(base) || !/^[/?#]/.test(rest)) return path;

	return rest.startsWith('/') ? rest : `/${rest}`;
};
