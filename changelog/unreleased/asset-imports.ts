import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "`import logo from './logo.png'` gives the file's URL in every framework, under `absolute dev` and in production: `/_assets/logo-<hash>.png`, with the app's `basePath`. The file is copied once by content, so the server's markup and the hydrated markup agree. Before this, it broke in all four frameworks. Vue's build crashed reading `logo.png.ts` as a helper module. Angular looked for `logo.png.js`. React and Svelte rendered a path relative to whichever bundle imported the file (`./logo-x.png`, `../../../logo-x.png`), which a page resolves only by luck at the site root, and production never served the file, because the server pass also wrote it and so it was listed as server-only. In dev, React's server render gave the image's absolute path on disk. Images, fonts, audio, video and `.wasm` are covered. They are typed by the new `@absolutejs/absolute/asset-module-shim`, which `absolute typecheck` and Angular's AOT compile include.",
	kind: 'fixed',
	summary:
		'An imported image or font is its URL in React, Svelte, Vue and Angular, in dev and production'
};
