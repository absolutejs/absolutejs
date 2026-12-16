import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "Production builds minified React's vendor bundle for whitespace only, because renaming identifiers across its split chunks once made Bun emit an export named `__INVALID__REF__` and compiled executables stopped hydrating (#73). That no longer happens on the Bun AbsoluteJS ships with: the compile suite and the packed-executable acceptance pass fully minified. React is now minified fully: `react-dom_client.js` goes from 466 KB (95 KB gzipped) to 211 KB (67 KB gzipped), and a simple converted Next.js page loads 83 KB of JavaScript gzipped, where `next start` serves the same page with 96 KB.",
	kind: 'fixed',
	summary:
		'Production builds minify React fully (react-dom 95 KB → 67 KB gzipped)'
};
