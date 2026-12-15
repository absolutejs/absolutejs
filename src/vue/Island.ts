import {
	defineComponent,
	h,
	onServerPrefetch,
	type SetupContext,
	useSSRContext,
	type VNode
} from 'vue';
import type { RuntimeIslandRenderProps } from '../../types/island';
import { preserveIslandMarkup } from '../client/preserveIslandMarkup';
import { requireCurrentIslandRegistry } from '../core/currentIslandRegistry';
import { getIslandMarkerAttributes } from '../core/islandMarkupAttributes';
import { normalizeRuntimeIslandRenderProps } from '../core/normalizeIslandProps';
import { renderIslandResult } from '../core/renderIslandMarkup';
import {
	ISLAND_SLOT_OWNER_ATTRIBUTE,
	ISLAND_SLOT_SOURCE_ATTRIBUTE,
	ISLAND_SLOT_SOURCE_NAME_ATTRIBUTE,
	islandSlotRelocationScript,
	nextIslandSlotKey
} from '../core/islandSlotSources';
import { readCspNonce } from '../utils/cspNonceRef';
import {
	claimInlineIslandStyleLink,
	hydratedIslandStyleLink,
	withIslandStyleLink
} from './islandStyleLink';

type IslandSlots = SetupContext['slots'];

const defineRuntimeIslandComponent = (
	setup: (
		props: RuntimeIslandRenderProps,
		slots: IslandSlots
	) => () => VNode | VNode[]
) =>
	defineComponent({
		name: 'AbsoluteIsland',
		props: {
			component: {
				required: true,
				type: String
			},
			framework: {
				required: true,
				type: String
			},
			/* A mode word, or `{ media: '…' }`. */
			hydrate: {
				required: false,
				type: [String, Object]
			},
			/* The `persist` key the navigation layer matches on. Declared
			   here as well as in the shared marker attributes: an undeclared
			   prop never reaches `setup`, so Vue's own island markup would
			   drop the key and a persisted island arriving on a Vue page
			   would have nothing to be matched against. */
			persist: {
				required: false,
				type: String
			},
			/* Accept either an object (the Vue-idiomatic
			   `:props="{ ... }"` form) or a JSON-serialized string
			   (mirrors the HTML `<absolute-island>` surface, so the
			   same template fragment is portable across hosts).
			   `normalizeRuntimeIslandRenderProps` validates the
			   shape at runtime. */
			props: {
				required: false,
				type: [Object, String]
			}
		},
		setup: (rawProps, { slots }) =>
			setup(normalizeRuntimeIslandRenderProps(rawProps), slots)
	});

/* Slot content (`<template #first>…</template>`) is rendered in the page's
 * own render, so every `provide` above the `<Island>` reaches it: right
 * after the island, one wrapper per slot, then a script that moves it into
 * the island's slots while the page loads (core/islandSlotSources.ts), as
 * on a React page. The browser's copy renders only the marker, as an
 * array whenever there are slots: the server brackets an array with
 * fragment markers, and once the script has taken the wrappers away the
 * document must hold what this renders. */
const slotSources = (key: string, slots: IslandSlots) => [
	...Object.entries(slots).map(([name, render]) =>
		h(
			'div',
			{
				[ISLAND_SLOT_SOURCE_ATTRIBUTE]: key,
				[ISLAND_SLOT_SOURCE_NAME_ATTRIBUTE]: name
			},
			render?.()
		)
	),
	h('script', {
		innerHTML: islandSlotRelocationScript(key),
		nonce: readCspNonce()
	})
];

export const Island = defineRuntimeIslandComponent((props, slots) => {
	const isBrowser = typeof window !== 'undefined';
	const ssrContext = isBrowser ? undefined : useSSRContext();
	let markerAttributes = getIslandMarkerAttributes(props);
	let html = '';
	let styleLink = isBrowser ? hydratedIslandStyleLink(props) : null;
	const hasSlots = Object.keys(slots).length > 0;
	const key = hasSlots && !isBrowser ? nextIslandSlotKey() : undefined;

	onServerPrefetch(async () => {
		const result = await renderIslandResult(
			requireCurrentIslandRegistry(),
			props
		);
		({ attributes: markerAttributes, html } = result);
		styleLink = claimInlineIslandStyleLink(ssrContext, props);
	});

	return () => {
		const preserved = isBrowser ? preserveIslandMarkup(props) : null;
		const marker = h('div', {
			...(preserved?.attributes ?? markerAttributes),
			...(key ? { [ISLAND_SLOT_OWNER_ATTRIBUTE]: key } : {}),
			'data-allow-mismatch': '',
			innerHTML: isBrowser ? preserved?.innerHTML : html
		});
		const island = withIslandStyleLink(styleLink, marker);
		if (!hasSlots) return island;
		const nodes = Array.isArray(island) ? island : [island];

		return key ? [...nodes, ...slotSources(key, slots)] : nodes;
	};
});
