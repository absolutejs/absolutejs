/* The cookies a server action or route handler sets (`next/headers`
 * `cookies().set()`), on their way to its response.
 *
 * Next lets an action or a route handler change cookies, and refuses
 * everywhere else (a page renders after its headers are sent). Here the
 * action routes (serverActions.ts) and route handlers (appRouter.ts) run
 * their code in a scope that collects what `cookies()` sets and deletes;
 * once it returns, each change is a `Set-Cookie` header on the response.
 * Reads in the scope see those changes, as in Next.
 *
 * The scope lives on `globalThis`, as `next/cache`'s does: `next/headers`
 * and `next` may be separate bundles, each with its own copy of this
 * module, and one store has to serve both. */

import { AsyncLocalStorage } from 'node:async_hooks';

export type CookieOptions = {
	domain?: string;
	expires?: Date | number;
	httpOnly?: boolean;
	maxAge?: number;
	partitioned?: boolean;
	path?: string;
	priority?: 'high' | 'low' | 'medium';
	sameSite?: 'lax' | 'none' | 'strict' | boolean;
	secure?: boolean;
};

/** A cookie being set: Next's `cookies().set({ name, value, ...options })`. */
export type ResponseCookie = CookieOptions & { name: string; value: string };

type CookieScope = {
	/** By name: the last change wins, as the browser would apply them. */
	changes: Map<string, ResponseCookie>;
};

const SCOPE_KEY = Symbol.for('absolutejs.next-cookie-scope');

const isScopeStorage = (
	value: unknown
): value is AsyncLocalStorage<CookieScope> =>
	value instanceof AsyncLocalStorage;

const storage = () => {
	const existing: unknown = Reflect.get(globalThis, SCOPE_KEY);
	if (isScopeStorage(existing)) return existing;
	const created = new AsyncLocalStorage<CookieScope>();
	Reflect.set(globalThis, SCOPE_KEY, created);

	return created;
};

const sameSiteOf = (sameSite: CookieOptions['sameSite']) => {
	if (sameSite === true) return 'Strict';
	if (sameSite === false || sameSite === undefined) return undefined;

	return `${sameSite.charAt(0).toUpperCase()}${sameSite.slice(1)}`;
};

/** The running action's or route handler's cookie changes, or undefined
 *  outside one. */
export const currentCookieChanges = () => storage().getStore()?.changes;

/** A cookie deleted: emptied and expired, as Next deletes one. */
export const expiredCookie = (
	name: string,
	options: CookieOptions = {}
): ResponseCookie => ({
	...options,
	expires: new Date(0),
	maxAge: 0,
	name,
	value: ''
});

/** `callback` run where `cookies()` may set and delete; the `Set-Cookie`
 *  headers for what it changed go into `sink`, also when it throws (an
 *  action that sets a cookie and then redirects, as a sign-in does). */
export const runWithCookieScope = async <Result>(
	callback: () => Result,
	sink: string[]
) => {
	const scope: CookieScope = { changes: new Map() };
	try {
		return await storage().run(scope, callback);
	} finally {
		sink.push(...[...scope.changes.values()].map(serializeCookie));
	}
};

/** A cookie as a `Set-Cookie` header value. */
export const serializeCookie = (cookie: ResponseCookie) => {
	const expires =
		typeof cookie.expires === 'number'
			? new Date(cookie.expires)
			: cookie.expires;
	const sameSite = sameSiteOf(cookie.sameSite);
	const priority = cookie.priority
		? `${cookie.priority.charAt(0).toUpperCase()}${cookie.priority.slice(1)}`
		: undefined;

	return [
		`${cookie.name}=${encodeURIComponent(cookie.value)}`,
		`Path=${cookie.path ?? '/'}`,
		...(cookie.domain ? [`Domain=${cookie.domain}`] : []),
		...(cookie.maxAge === undefined
			? []
			: [`Max-Age=${Math.floor(cookie.maxAge)}`]),
		...(expires ? [`Expires=${expires.toUTCString()}`] : []),
		...(cookie.httpOnly ? ['HttpOnly'] : []),
		...(cookie.secure ? ['Secure'] : []),
		...(sameSite ? [`SameSite=${sameSite}`] : []),
		...(cookie.partitioned ? ['Partitioned'] : []),
		...(priority ? [`Priority=${priority}`] : [])
	].join('; ');
};

/** `response` with `Set-Cookie` headers added (a copy, since a redirect's
 *  headers cannot be changed). */
export const withSetCookies = (
	response: Response,
	setCookies: readonly string[]
) => {
	if (setCookies.length === 0) return response;
	const copy = new Response(response.body, response);
	for (const value of setCookies) copy.headers.append('set-cookie', value);

	return copy;
};
