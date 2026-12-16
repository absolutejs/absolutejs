import type { IslandHole, StreamingSlot } from '../utils/streamingSlots';
import { requireCurrentIslandRegistry } from './currentIslandRegistry';
import { serializeIslandAttributes } from './islandMarkupAttributes';
import { renderIslandResult } from './renderIslandMarkup';
import { isIslandHydrateMode } from './islandHydrateMode';

/* Dynamic islands on HTML and HTMX pages (docs/PARTIAL_PRERENDERING_PLAN.md,
 * "Dynamic islands").
 *
 *   <absolute-island dynamic id="cart" framework="react" component="Cart">
 *     <p>Loading your cart…</p>
 *   </absolute-island>
 *
 * is a hole: the element's content is the fallback a pre-rendered shell
 * keeps, and each request renders the island, server-side and hydrated,
 * with props from the route's hole of that id:
 *
 *   defineHoles('/shop', { cart: async ({ request }) => ({ items: await cartOf(request) }) });
 *
 * Without a hole of that id, the island renders with the props written on
 * the element. A page that is not pre-rendered streams it in the same way,
 * so it shows the same thing either way. */

/** The marker attribute: a bare `dynamic`, or `dynamic="…"`. */
export const DYNAMIC_ISLAND_ATTRIBUTE = /(?:^|\s)dynamic(?=[\s=/]|$)/i;
export const dynamicIslandSlot = (
	id: string,
	island: IslandHole,
	props: Record<string, unknown>,
	fallbackHtml: string
) => {
	const slot: StreamingSlot = {
		dynamic: true,
		fallbackHtml,
		id,
		island,
		resolve: () => renderIslandHole(island, props)
	};

	return slot;
};
export const isDynamicIslandTag = (attributes: string) =>
	DYNAMIC_ISLAND_ATTRIBUTE.test(attributes);
export const renderIslandHole = async (
	island: IslandHole,
	props: Record<string, unknown>
) => {
	const { attributes, html } = await renderIslandResult(
		requireCurrentIslandRegistry(),
		{
			component: island.component,
			framework: island.framework,
			hydrate:
				island.hydrate !== undefined &&
				isIslandHydrateMode(island.hydrate)
					? island.hydrate
					: 'load',
			persist: island.persist,
			props
		}
	);

	return `<div ${serializeIslandAttributes(attributes)}>${html}</div>`;
};
