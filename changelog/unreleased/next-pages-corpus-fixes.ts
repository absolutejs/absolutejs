import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "Running the converter over every Pages Router example in Next.js 16.5.2 turned up these, now fixed. A custom `_document` rendered an empty page: the published `next/*` entries are bundled separately, so each carried its own copy of the React context `<Main />` reads, and the same split hid the route from `usePathname()`; those contexts now live in one shared registry. `export { getStaticProps }` with no `from` (a re-export of a local or imported function) produced `import … from undefined`. A Babel config that is only `next/babel` is removed, and any other is reported as a manual step naming its plugins, since Bun does not run Babel. A literal `i18n` in `next.config` reaches the data functions (`locale`, `locales`, `defaultLocale`), filters `getStaticPaths` to the default locale, and sets them on `useRouter()`, on pages with no data function too. `styled-jsx/css` imports become `@absolutejs/absolute/next/styled-jsx-css` (`css`, `css.global`, `css.resolve`). Sass and Less `@import`/`@use` resolve `~pkg/file` and bare package paths from `node_modules`, as webpack's loaders did.",
	kind: 'fixed',
	summary:
		'Next.js conversion: custom `_document`, re-exported data functions, Babel configs, `i18n` locales, `styled-jsx/css`, `~` style imports'
};
