import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: 'An `<absolute-island dynamic id="cart" framework="react" component="Cart">` on an HTML or HTMX page is a hole: its content is the fallback a pre-rendered shell keeps, and each request renders the island server-side and hydrates it, with props from the route\'s hole of that id (`defineHoles(\'/shop\', { cart: ({ request }) => ({ items: … }) })`), or the props written on the element when no hole is declared. A declared hole is filled without running the route. A hole resolver may now return an island\'s props (`IslandHoleProps`) as well as HTML or a `holeComponent`. HTML and HTMX pages now go through the same slot registry as framework pages, so their explicit `dynamic` streaming slots are partial-prerender holes and route holes fill them.',
	kind: 'added',
	summary:
		'Dynamic islands on HTML and HTMX pages: per-request holes in a pre-rendered shell, with props from route holes',
	symbols: ['HoleContent', 'IslandHoleProps', 'StreamingSlot']
};
