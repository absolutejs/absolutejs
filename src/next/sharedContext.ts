/* A React context that is one object per process (and per page in the
 * browser), however many copies of the module that creates it are loaded.
 *
 * The `next/*` modules are published as separate entry points, each
 * bundled with what it imports: `next/app` carries its own copy of
 * `document.tsx`, `next/navigation` its own copy of `router.tsx`. A
 * context created at module level would then be a different object in
 * each, so `<Main />` from `next/document` read nothing `nextRootLayout`
 * provided (every page under a custom `_document` rendered empty), and
 * `usePathname()` could not see the route `withNextPage` set. Keyed on a
 * global symbol, every copy finds the same context. */

import { type Context, createContext } from 'react';

const isContext = <Value>(value: unknown): value is Context<Value> =>
	typeof value === 'object' &&
	value !== null &&
	'Provider' in value &&
	'Consumer' in value;

export const sharedContext = <Value>(name: string, initial: Value) => {
	const key = Symbol.for(`absolutejs.next.${name}`);
	const existing: unknown = Reflect.get(globalThis, key);
	if (isContext<Value>(existing)) return existing;
	const created = createContext(initial);
	Reflect.set(globalThis, key, created);

	return created;
};
