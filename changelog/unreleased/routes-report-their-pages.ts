import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: "`/__absolute/routes` (dev only) now says which page each GET route renders, and a dev page response says which page it is (`x-absolute-page`, `x-absolute-page-framework`, `x-absolute-page-source`). Every framework's page handler names its page as it renders, through `withRenderSpan`, and that is recorded against the route pattern that matched: exact for any way the route was written (a handler passed by reference, a block body, a helper, a group or plugin prefix, a loop). Before a route has rendered, its page is read from its handler's own source (the last page helper it calls, then `Page:` or the `…Index` key), and a route whose handler only calls a helper is reported as unknown rather than guessed. Tools that show a project's pages, like Studio, read this instead of parsing the server's source, which failed on every shape it did not expect (Embroidery Place's admin routes, Management's helper). Nothing is recorded or sent in production.",
	kind: 'added',
	symbols: ['AbsoluteRequestStore'],
	summary:
		'Dev route listings name each route’s page, and dev page responses say which page they are'
};
