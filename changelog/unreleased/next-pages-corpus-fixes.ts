import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "Running the converter over every Pages Router example in Next.js 16.5.2 turned up these, now fixed. A custom `_document` rendered an empty page: the published `next/*` entries are bundled separately, so each carried its own copy of the React context `<Main />` reads, and the same split hid the route from `usePathname()`; those contexts now live in one shared registry. `export { getStaticProps }` with no `from` (a re-export of a local or imported function) produced `import … from undefined`. A Babel config that is only `next/babel` is removed, and any other is reported as a manual step naming its plugins, since Bun does not run Babel. A literal `i18n` in `next.config` reaches the data functions (`locale`, `locales`, `defaultLocale`), filters `getStaticPaths` to the default locale, and sets them on `useRouter()`, on pages with no data function too: `NextRouter`, `NextRouteInfo` and `NextRouteProp` gain `locale`, `locales` and `defaultLocale`, `nextRouteLoad` passes them to the data functions, and `withNextPage` takes the config's `i18n` as a fourth argument for a page with no data function. `styled-jsx/css` imports become `@absolutejs/absolute/next/styled-jsx-css` (`css`, `css.global`, `css.resolve`). Sass and Less `@import`/`@use` resolve `~pkg/file` and bare package paths from `node_modules`, as webpack's loaders did. In the App Router, a page whose server modules import a Node built-in (`fs`, `path`, `node:*`) or `server-only` now renders on the server only (`client = 'none'`, its client components as islands), as it does in Next; hydrating it ran `fs` in the browser. An App Router layout's `styled-jsx` registry (`createStyleRegistry`, `<StyleRegistry>`) converts to `@absolutejs/absolute/next/styled-jsx`, an empty registry that renders its children, since a converted `<style jsx>` renders where it stands; the build failed on the unresolved `styled-jsx`. Tailwind's `content` and Panda's `include` globs follow `app/` as well as `pages/` to `routes/`, and `panda.config` is rewritten as `tailwind.config` was: scanning the old folder found no class names, so Panda generated no utilities and the page rendered unstyled.",
	kind: 'fixed',
	summary:
		'Next.js conversion: custom `_document`, re-exported data functions, Babel configs, `i18n` locales, `styled-jsx/css`, `~` style imports',
	symbols: [
		'NextRouteInfo',
		'NextRouteProp',
		'NextRouter',
		'nextRouteLoad',
		'withNextPage'
	]
};
