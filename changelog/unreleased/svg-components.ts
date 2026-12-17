import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "`import Logo from './logo.svg?component'` is the SVG as a component of the importing file's framework, as `@svgr` gives a Next app: a React component, a Svelte component, a Vue functional component, or a standalone Angular component (`imports: [Logo]`, written `<logo-svg>`). Each renders the file's `<svg>` with its own attributes, the caller's over them and classes joined, and its contents inside. It works in pages and islands, on the server and in the browser, under `absolute dev` and in production; a plain `./logo.svg` beside it stays the file's URL. `absolute typecheck` types each import for its framework, and Angular's checker and AOT compile read the component's selector. vue-check no longer reports on React and Angular files, which their own checkers read, so a file shared across frameworks is still strictly typed in each. `absolute migrate` adds `?component` to a Next app's `.svg` imports when its next.config uses `@svgr`.",
	kind: 'added',
	summary:
		"An SVG imported with `?component` is a component of the importing file's framework"
};
