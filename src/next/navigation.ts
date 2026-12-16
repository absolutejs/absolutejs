/* `next/navigation` for a converted app: the App Router's client hooks
 * (`usePathname`, `useSearchParams`, `useParams`, `useRouter`) and
 * `redirect` / `notFound`, over the same route context as router.tsx. */

import { useMemo } from 'react';
import { withLinkBasePath } from '../utils/linkBasePath';
import { PAGE_SIGNAL, type PageSignal } from '../utils/pageSignalKey';
import type { NextParams } from './route';
import { formatNextUrl, useNextRoute } from './router';

/* Next's `useParams<Params>()` names the params the caller expects; the
 * route's params are always strings or string arrays. */
const isParamsOf = <Params extends NextParams>(
	params: NextParams
): params is Params =>
	Object.values(params).every(
		(value) => typeof value === 'string' || Array.isArray(value)
	);

export const useParams = <Params extends NextParams = NextParams>() => {
	const { params } = useNextRoute();
	if (!isParamsOf<Params>(params))
		throw new Error(
			'useParams: the route params are not strings or string arrays.'
		);

	return params;
};
export const usePathname = () => useNextRoute().url.split('?')[0] ?? '/';
export const useSearchParams = () => {
	const { url } = useNextRoute();

	return useMemo(
		() =>
			new URLSearchParams(
				url.includes('?') ? url.slice(url.indexOf('?') + 1) : ''
			),
		[url]
	);
};

/* Every address these send the browser to is the route under the app's
 * `basePath`, as Next's are (utils/linkBasePath.ts). */
const navigate = (href: string, replace: boolean) => {
	if (typeof window === 'undefined') return;
	const target = withLinkBasePath(href);
	if (replace) window.location.replace(target);
	else window.location.assign(target);
};

type AppRouter = {
	back: () => void;
	forward: () => void;
	prefetch: (_href: string) => undefined;
	push: (href: string, _options?: { scroll?: boolean }) => void;
	refresh: () => void;
	replace: (href: string, _options?: { scroll?: boolean }) => void;
};

const appRouter: AppRouter = {
	back: () => {
		if (typeof window !== 'undefined') window.history.back();
	},
	forward: () => {
		if (typeof window !== 'undefined') window.history.forward();
	},
	prefetch: (_href: string) => undefined,
	push: (href: string, _options?: { scroll?: boolean }) =>
		navigate(formatNextUrl(href), false),
	refresh: () => {
		if (typeof window !== 'undefined') window.location.reload();
	},
	replace: (href: string, _options?: { scroll?: boolean }) =>
		navigate(formatNextUrl(href), true)
};

/** The App Router's `useRouter` (not the Pages Router's, which is in `next/router`). */
export class NextNavigationSignal extends Error {
	constructor(
		readonly kind: 'not-found' | 'redirect',
		readonly location?: string,
		readonly status?: number
	) {
		super(
			kind === 'redirect' ? `NEXT_REDIRECT ${location}` : 'NEXT_NOT_FOUND'
		);
	}

	/* Thrown from a page's render (a route that does not hydrate, whose
	 * async components call `notFound()` or `redirect()`): the page
	 * handler answers with it (core/pageSignal.ts). */
	get [PAGE_SIGNAL]() {
		const signal: PageSignal =
			this.kind === 'not-found'
				? { kind: 'not-found' }
				: {
						kind: 'redirect',
						location: this.location ?? '/',
						status: this.status ?? 307
					};

		return signal;
	}
}
/* Typed as `() => never` so the caller's code after the call narrows. */
export const notFound: () => never = () => {
	throw new NextNavigationSignal('not-found');
};
export const permanentRedirect: (url: string) => never = (url) => {
	const target = withLinkBasePath(url);
	if (typeof window !== 'undefined') window.location.replace(target);
	throw new NextNavigationSignal('redirect', target, 308);
};
export const redirect: (url: string) => never = (url) => {
	const target = withLinkBasePath(url);
	if (typeof window !== 'undefined') window.location.replace(target);
	throw new NextNavigationSignal('redirect', target, 307);
};
export const useRouter = () => appRouter;
export const useSelectedLayoutSegment = () =>
	usePathname().split('/').filter(Boolean)[0] ?? null;
export const useSelectedLayoutSegments = () =>
	usePathname().split('/').filter(Boolean);
export const useServerInsertedHTML = (_callback: () => unknown) => undefined;
