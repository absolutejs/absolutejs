/* `next/navigation` for a converted app: the App Router's client hooks
 * (`usePathname`, `useSearchParams`, `useParams`, `useRouter`) and
 * `redirect` / `notFound`, over the same route context as router.tsx. */

import { useMemo } from 'react';
import { formatNextUrl, useNextRoute } from './router';

export const useParams = <Params extends Record<string, string | string[]> = Record<string, string | string[]>>() =>
	useNextRoute().params as Params;
export const usePathname = () => useNextRoute().url.split('?')[0] ?? '/';
export const useSearchParams = () => {
	const { url } = useNextRoute();

	return useMemo(() => new URLSearchParams(url.includes('?') ? url.slice(url.indexOf('?') + 1) : ''), [url]);
};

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
export class NextNavigationSignal extends Error {
	constructor(
		readonly kind: 'not-found' | 'redirect',
		readonly location?: string,
		readonly status?: number
	) {
		super(kind === 'redirect' ? `NEXT_REDIRECT ${location}` : 'NEXT_NOT_FOUND');
	}
};
export const notFound = (): never => {
	throw new NextNavigationSignal('not-found');
};
export const permanentRedirect = (url: string): never => {
	if (typeof window !== 'undefined') window.location.replace(url);
	throw new NextNavigationSignal('redirect', url, 308);
};
export const redirect = (url: string): never => {
	if (typeof window !== 'undefined') window.location.replace(url);
	throw new NextNavigationSignal('redirect', url, 307);
};
export const useRouter = () => appRouter;
export const useSelectedLayoutSegment = () => usePathname().split('/').filter(Boolean)[0] ?? null;
export const useSelectedLayoutSegments = () => usePathname().split('/').filter(Boolean);
export const useServerInsertedHTML = (_callback: () => unknown) => undefined;
