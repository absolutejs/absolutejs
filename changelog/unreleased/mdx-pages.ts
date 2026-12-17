import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "An `.mdx` file is a page or a component in React, Svelte, Vue and Angular, under `absolute dev` and in production. It works in `pages` directories and file routes (`routes/guide.mdx` serves `/guide`), and as an import: `import Message from './message.mdx'` is a component of the importing file's framework. It is compiled for that framework, from one parse with `@mdx-js/mdx` (an optional peer dependency): React's own MDX component, with `mdx-components.tsx` mapping tags, or a Svelte component, a Vue component, or a standalone Angular component, written `<message-mdx>`, whose components are written by their selectors. Front matter is exported as `frontmatter`; the page's props are `props`. Under `absolute dev`, saving an `.mdx` file rebuilds it and reloads the page; a React `.mdx` the server imported restarts the server first. JSX inside an expression and an `export default` layout are React-only and are refused elsewhere, with the file named. `absolute typecheck` types each `.mdx` import for its framework, and `absolute migrate` turns a Next app's `@next/mdx` pages (`pages/*.mdx`, `app/**/page.mdx`) into MDX routes and adds `@mdx-js/mdx`.",
	kind: 'added',
	summary: 'MDX pages and imports in every framework'
};
