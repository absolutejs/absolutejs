/* `next/headers` for a converted app: `headers()` and `cookies()` read
 * the request being served (they work in a route's `load`, its
 * `metadata`, a route handler and a server action). In a server action or
 * a route handler `cookies()` also sets and deletes, as in Next: each
 * change becomes a `Set-Cookie` header on the response (cookieScope.ts),
 * and later reads there see it. */

import { getCurrentAbsoluteRequest } from '../core/requestContext';
import {
	type CookieOptions,
	currentCookieChanges,
	expiredCookie,
	type ResponseCookie
} from './cookieScope';

type Cookie = { name: string; value: string };

/** What `cookies()` gives: Next's cookie store. */
export type NextCookieStore = {
	delete(input: string | (CookieOptions & { name: string })): NextCookieStore;
	get(input: string | { name: string }): Cookie | undefined;
	getAll(input?: string | { name: string }): Cookie[];
	has(name: string): boolean;
	set(
		input: string | ResponseCookie,
		value?: string,
		options?: CookieOptions
	): NextCookieStore;
	readonly size: number;
	toString(): string;
};

const current = () => {
	const request = getCurrentAbsoluteRequest();
	if (!request)
		throw new Error(
			'next/headers: headers() and cookies() only work while a request is being served.'
		);

	return request;
};

const changesHere = () => {
	const changes = currentCookieChanges();
	if (!changes)
		throw new Error(
			'next/headers: cookies can only be modified in a Server Action or Route Handler.'
		);

	return changes;
};

const nameOf = (input: string | { name: string }) =>
	typeof input === 'string' ? input : input.name;

export const cookies = async () => {
	const { NextRequest } = await import('./server');
	// From its headers alone: an action may have read the body already.
	const request = current();
	const sent = new NextRequest(request.url, { headers: request.headers })
		.cookies;
	// What the request sent, with what this action has changed since.
	const all = () => {
		const merged = new Map<string, Cookie>(
			sent.getAll().map((cookie) => [cookie.name, cookie])
		);
		for (const [name, cookie] of currentCookieChanges() ?? []) {
			if (cookie.maxAge === 0) merged.delete(name);
			else merged.set(name, { name, value: cookie.value });
		}

		return merged;
	};
	const store: NextCookieStore = {
		delete: (input: string | (CookieOptions & { name: string })) => {
			const name = nameOf(input);
			changesHere().set(
				name,
				expiredCookie(name, typeof input === 'string' ? {} : input)
			);

			return store;
		},
		get: (input: string | { name: string }) => all().get(nameOf(input)),
		getAll: (input?: string | { name: string }) => {
			const list = [...all().values()];

			return input === undefined
				? list
				: list.filter((cookie) => cookie.name === nameOf(input));
		},
		has: (name: string) => all().has(name),
		set: (
			input: string | ResponseCookie,
			value?: string,
			options?: CookieOptions
		) => {
			const cookie: ResponseCookie =
				typeof input === 'string'
					? { ...options, name: input, value: value ?? '' }
					: input;
			changesHere().set(cookie.name, cookie);

			return store;
		},
		get size() {
			return all().size;
		},
		toString: () =>
			[...all().values()]
				.map(
					(cookie) =>
						`${cookie.name}=${encodeURIComponent(cookie.value)}`
				)
				.join('; ')
	};

	return store;
};
export const draftMode = async () => ({
	isEnabled: false,
	disable: () => undefined,
	enable: () => undefined
});
export const headers = async () => current().headers;
