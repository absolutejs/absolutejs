/* `next/navigation` for a converted app: the App Router's client hooks
 * (`usePathname`, `useSearchParams`, `useParams`, `useRouter`) and
 * `redirect` / `notFound`, over the same route context as router.tsx. */

import { useMemo } from 'react';
import { formatNextUrl, useNextRoute } from './router';

export const usePathname = () => useNextRoute().url.split('?')[0] ?? '/';

/** A read-only URLSearchParams of the page's query string. */
export const useSearchParams = () => {
	const { url } = useNextRoute();

	return useMemo(() => new URLSearchParams(url.includes('?') ? url.slice(url.indexOf('?') + 1) : ''), [url]);
};

export const useParams = <Params extends Record<string, string | string[]> = Record<string, string | string[]>>() =>
	useNextRoute().params as Params;

const navigate = (href: string, replace: boolean) => {
	if (typeof window === 'undefined') return;
	if (replace) window.location.replace(href);
	else window.location.assign(href);
};

const appRouter = {
	back: () => {
		if (typeof window !== 'undefined') window.history.back();
	},
	forward: () => {
		if (typeof window !== 'undefined') window.history.forward();
	},
	prefetch: (_href: string) => undefined,
	push: (href: string, _options?: { scroll?: boolean }) => navigate(formatNextUrl(href), false),
	refresh: () => {
		if (typeof window !== 'undefined') window.location.reload();
	},
	replace: (href: string, _options?: { scroll?: boolean }) => navigate(formatNextUrl(href), true)
};

/** The App Router's `useRouter` (not the Pages Router's, which is in `next/router`). */
export const useRouter = () => appRouter;

/** Thrown by `redirect()` and `notFound()`; the page's server render turns
 *  it into a redirect or the not-found page. In the browser, `redirect`
 *  navigates instead. */
export class NextNavigationSignal extends Error {
	constructor(
		readonly kind: 'not-found' | 'redirect',
		readonly location?: string,
		readonly status?: number
	) {
		super(kind === 'redirect' ? `NEXT_REDIRECT ${location}` : 'NEXT_NOT_FOUND');
	}
}

export const redirect = (url: string): never => {
	if (typeof window !== 'undefined') window.location.replace(url);
	throw new NextNavigationSignal('redirect', url, 307);
};

export const permanentRedirect = (url: string): never => {
	if (typeof window !== 'undefined') window.location.replace(url);
	throw new NextNavigationSignal('redirect', url, 308);
};

export const notFound = (): never => {
	throw new NextNavigationSignal('not-found');
};

/** CSS-in-JS registries call it to put styles in the server HTML. React 19
 *  hoists `<style>`/`<link>` rendered in the tree, so this has nothing to do. */
export const useServerInsertedHTML = (_callback: () => unknown) => undefined;

export const useSelectedLayoutSegment = () => usePathname().split('/').filter(Boolean)[0] ?? null;
export const useSelectedLayoutSegments = () => usePathname().split('/').filter(Boolean);
