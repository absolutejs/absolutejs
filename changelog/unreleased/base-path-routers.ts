import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "Under `basePath`, every framework's router reads and writes the address the browser is at, while routes stay written from the root (`/react/inner` is served at `/sub/react/inner`). React's `UniversalRouter` gives react-router the prefix as `basename`. The router AbsoluteJS creates from a Vue page's `routes` gives it to vue-router's history, on the server too, so `RouterLink` renders the same hrefs on both sides; a hand-written `setupApp` gets it as `ctx.basePath`. The Svelte router matches under it in history mode, and `goto`, `pushState` and a guard's `redirect` take routes as `Link` does. Angular's `APP_BASE_HREF` is the prefix plus the mount, and the server renders the browser's address. Before, a click inside a router shell left the app, and a page loaded at a sub-route rendered nothing. Vue, Svelte and Angular pages now also put the base path's import map in their head and load their entry under the prefix, as React pages did: behind a stripping proxy they loaded their entry from the site at the origin's root. The published Svelte router and `CsrfField` named helper files the package did not ship (`utils/linkBasePath`, `utils/csrfTokenRef`); both ship now, and the build checks every relative import of the published Svelte sources, as it does the dev client's.",
	kind: 'fixed',
	summary:
		'Router shells in every framework, and Vue, Svelte and Angular pages, work under `basePath`',
	symbols: ['VueSetupAppContext']
};
