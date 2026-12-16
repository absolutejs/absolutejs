import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "A pre-rendered page (fully static or a partial shell) can now sit behind guards. A guard lets the pre-renderer through by returning early when `isPrerendering()` is true; a file route's `layout.server.ts` guards and `beforeHandle` do it themselves. The page is stored marked guarded, and each visitor's request first runs through the app's hooks (`beforeHandle`, `.guard()`, a refusing `derive`, folder guards) until it reaches the page handler; a redirect or 401 on the way is the response, otherwise the stored page is sent, `private, no-cache` and never through `static.cache` or edge mode. Before, a guard that redirected anonymous visitors refused the pre-renderer too, so the page was silently rendered on every request, and a partial page could not redirect at all once its shell was sent. `isPrerendering()` is now also true inside the running server's own signed re-capture of a page, not only in the build's pre-render server. A capture answered with a redirect, 401 or 403 is reported with the fix.",
	kind: 'added',
	summary:
		'Guards run before a pre-rendered page, so guarded pages can be pre-rendered and partial pages can redirect',
	symbols: ['AbsoluteRequestStore', 'isPrerendering']
};
