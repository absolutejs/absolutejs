import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: '`absolute dev` loaded a `.js` module with Bun\'s `js` loader, so a component written as JSX in a `.js` file (`components/Pixel.js` returning `<div>`) failed to render with "Unexpected <". The production build and Next.js both accept it. Dev now parses `.js` as JSX, which is Bun\'s own default; `.mjs` and `.cjs` stay plain JavaScript.',
	kind: 'fixed',
	summary:
		'`absolute dev` renders JSX written in `.js` files, as the production build does'
};
