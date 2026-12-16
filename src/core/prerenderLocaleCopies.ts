import { isPageCapture } from './prerenderCapture';

/* One stored copy of a page per locale, under the `negotiate` and
 * `domain` strategies (`static.locales`).
 *
 * Under `prefix` every locale has an address of its own, so a page is
 * stored once per address and nothing more is needed. Under `negotiate`
 * and `domain` one address serves every locale, picked per visitor (a
 * matching host, then the locale cookie, then Accept-Language), so one
 * stored page would greet every visitor in the default locale.
 *
 * The default locale's copy is the page itself, stored at its own address:
 * a capture with no cookie and no Accept-Language resolves to it. Each
 * other locale's copy is stored under an internal route, `/_locale/fr/about`
 * (`/_locale/fr/index` for `/`), so everything keyed by route (the lookup,
 * ISR, `revalidateTag`, page sync between machines) handles it as one more
 * page. That route is never served by its own address.
 *
 * To capture a copy, the pre-renderer asks for the page's own address with
 * `X-Absolute-Prerender-Locale`, which the i18n plugin honours only on a
 * capture (prerenderCapture.ts). A visitor sending it gets their own
 * locale as always. */

export const PRERENDER_LOCALE_HEADER = 'X-Absolute-Prerender-Locale';

const PREFIX = '/_locale/';
const INDEX = 'index';

/** The internal route `locale`'s copy of `route` is stored under. */
export const capturedLocale = (request: Request) => {
	const asked = request.headers.get(PRERENDER_LOCALE_HEADER);

	return asked && isPageCapture(request) ? asked : undefined;
};
export const isLocaleCopyRoute = (pathname: string) =>
	pathname.startsWith(PREFIX);
export const localeCopyRoute = (route: string, locale: string) =>
	`${PREFIX}${locale}${route === '/' ? `/${INDEX}` : route}`;
export const parseLocaleCopy = (route: string) => {
	if (!route.startsWith(PREFIX)) return undefined;
	const rest = route.slice(PREFIX.length);
	const slash = rest.indexOf('/');
	if (slash <= 0) return undefined;
	const page = rest.slice(slash);

	return {
		locale: rest.slice(0, slash),
		route: page === `/${INDEX}` ? '/' : page
	};
};

type LocaleResolver = {
	defaultLocale: string;
	resolve: (request: Request) => string;
};

const RESOLVER = Symbol.for('absolutejs.prerenderLocaleResolver');

const isResolver = (value: unknown): value is LocaleResolver =>
	typeof value === 'object' &&
	value !== null &&
	'resolve' in value &&
	typeof value.resolve === 'function' &&
	'defaultLocale' in value &&
	typeof value.defaultLocale === 'string';

/** Registered by `i18nPlugin()`: the stored-page server picks a copy by
 *  the same rules requests are routed by. */
export const currentLocaleResolver = () => {
	const resolver: unknown = Reflect.get(globalThis, RESOLVER);

	return isResolver(resolver) ? resolver : undefined;
};
export const registerLocaleResolver = (resolver: LocaleResolver) => {
	Reflect.set(globalThis, RESOLVER, resolver);
};
