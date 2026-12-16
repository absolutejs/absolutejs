import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "Every framework's link (`<Link>` in React, Vue and Svelte, Angular's `absLink`) renders its `href` under the app's `basePath` and prefetches that address: `<Link href=\"/about\">` in an app at `/docs` is `/docs/about`. Behind a proxy that strips the prefix, a link used to leave the app for the site at the origin's root. A router in the page still navigates by the route itself. The prefix goes on every root-absolute link, one already starting with it included, as Next.js does (a route of the app's own at `/docs/intro` is linked as `/docs/docs/intro`, which the server takes the prefix off once to reach); relative links, `#hash` links and other sites are left alone. In converted Next apps, `router.push`/`replace` (both routers) and `redirect` go under the prefix too, `useRouter().basePath` names it, and `Router.asPath`/`pathname` leave it off.",
	kind: 'fixed',
	symbols: ['AbsoluteLinkDirective'],
	summary:
		'Links, and Next’s router and redirects, go under the app’s `basePath`'
};
