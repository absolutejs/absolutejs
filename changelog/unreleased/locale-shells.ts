import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "`static.locales` now works under the `negotiate` and `domain` i18n strategies, where one address answers in every locale. Each page (full or a partial shell) is stored once per locale: the default locale's copy at the page's own path, each other locale's under an internal `_locale/<locale>/` route that is never served by its own address. Each visitor is sent the copy the i18n plugin picks for them (a matching host, then the locale cookie, then Accept-Language) with `Vary: Accept-Language, Cookie`; a locale with no stored copy renders for the request instead of answering in the wrong language. `revalidatePath` and ISR re-capture every locale's copy. Before, `static.locales` was ignored under these strategies with a warning, and a pre-rendered page greeted every visitor in the default locale.",
	kind: 'added',
	summary:
		'Pre-rendered pages are stored once per locale under the negotiate and domain i18n strategies',
	symbols: ['StaticConfig']
};
