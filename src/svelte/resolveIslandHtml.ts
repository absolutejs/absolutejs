import type { RuntimeIslandRenderProps } from '../../types/island';
import { requireCurrentIslandRegistry } from '../core/currentIslandRegistry';
import { serializeIslandAttributes } from '../core/islandMarkupAttributes';
import {
	ISLAND_SLOT_OWNER_ATTRIBUTE,
	islandSlotRelocationScript,
	nextIslandSlotKey
} from '../core/islandSlotSources';
import {
	renderIslandMarkup,
	renderIslandResult
} from '../core/renderIslandMarkup';
import { nonceAttr } from '../utils/cspNonceRef';

export { nextIslandSlotKey };

/** Svelte actions do not run during server rendering, and the server
 *  renders the island markup into the slot itself. This exists so the one
 *  import the island lowering emits resolves in both builds; the browser
 *  build has the real one. */
export const absoluteIslandSlot = () => undefined;

/** The script that moves an island's slot content into place as the page
 *  loads (core/islandSlotSources.ts), with the request's CSP nonce. */
export const islandSlotScript = (key: string) =>
	`<script${nonceAttr()}>${islandSlotRelocationScript(key)}</script>`;

/** The island's markup. With `slotKey`, the island has slot content
 *  rendered after it, and its marker says which (lowerIslandSyntax.ts). */
export const resolveIslandHtml = async (
	_slotId: string,
	props: RuntimeIslandRenderProps,
	slotKey?: string
) => {
	const registry = requireCurrentIslandRegistry();
	if (!slotKey) return renderIslandMarkup(registry, props);
	const { attributes, html } = await renderIslandResult(registry, props);

	return `<div ${serializeIslandAttributes({
		...attributes,
		[ISLAND_SLOT_OWNER_ATTRIBUTE]: slotKey
	})}>${html}</div>`;
};
