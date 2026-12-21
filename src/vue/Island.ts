import {
	createStaticVNode,
	defineComponent,
	Fragment,
	h,
	onServerPrefetch,
	type SetupContext,
	useId,
	useSSRContext,
	type VNode
} from 'vue';
import type { RuntimeIslandRenderProps } from '../../types/island';
import { preserveIslandMarkup } from '../client/preserveIslandMarkup';
import { requireCurrentIslandRegistry } from '../core/currentIslandRegistry';
import {
	DEFERRED_ISLAND_SLOT_KEY_ATTRIBUTE,
	deferredIslandLoaderScript,
	signDeferredIsland
} from '../core/deferredIslands';
import {
	islandNoscriptPieces,
	islandNoscriptStyle
} from '../core/islandNoscript';
import {
	getIslandMarkerAttributes,
	serializeIslandAttributes
} from '../core/islandMarkupAttributes';
import { normalizeRuntimeIslandRenderProps } from '../core/normalizeIslandProps';
import { renderIslandResult } from '../core/renderIslandMarkup';
import {
	ISLAND_SLOT_NOSCRIPT_ATTRIBUTE,
	ISLAND_SLOT_OWNER_ATTRIBUTE,
	ISLAND_SLOT_SOURCE_ATTRIBUTE,
	ISLAND_SLOT_SOURCE_NAME_ATTRIBUTE,
	islandSlotRelocationScript,
	nextIslandSlotKey
} from '../core/islandSlotSources';
import { readCspNonce } from '../utils/cspNonceRef';
import {
	VUE_ISLAND_PROPS,
	type VueIslandComponent,
	type VueIslandProps
} from './islandComponentType';
import {
	claimInlineIslandStyleLink,
	hydratedIslandStyleLink,
	withIslandStyleLink
} from './islandStyleLink';

type IslandSlots = SetupContext['slots'];

const defineRuntimeIslandComponent = (
	setup: (
		props: RuntimeIslandRenderProps,
		slots: IslandSlots,
		noscriptSlots: boolean,
		deferred: boolean
	) => () => VNode | VNode[]
) =>
	/* `props` arrives as an object (the Vue-idiomatic `:props="{ … }"`)
	   or as JSON (as `<absolute-island>` takes it, so one template
	   fragment works in either host); `normalizeRuntimeIslandRenderProps`
	   checks it. `persist` has to be declared: an undeclared prop never
	   reaches `setup`, so Vue's own island markup would drop the key the
	   navigation layer matches on. */
	defineComponent(
		(rawProps: VueIslandProps, { slots }) =>
			setup(
				normalizeRuntimeIslandRenderProps(rawProps),
				slots,
				// Declared by name, so a bare attribute arrives as ''.
				rawProps.noscriptSlots !== undefined &&
					rawProps.noscriptSlots !== false,
				rawProps.defer !== undefined && rawProps.defer !== false
			),
		{ name: 'AbsoluteIsland', props: VUE_ISLAND_PROPS }
	);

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

/* The opt-in `<noscript>` copy (core/islandNoscript.ts), in the page's own
 * render like the slot content after the island, so `provide` and the
 * app's plugins reach it too: the island's markup written as it is, cut
 * at each slot, with the slot's content between the pieces. Server only:
 * the relocation script removes it before the page hydrates. */
const noscriptCopy = (key: string, islandHtml: string, slots: IslandSlots) =>
	h(
		'noscript',
		{ [ISLAND_SLOT_NOSCRIPT_ATTRIBUTE]: key },
		islandNoscriptPieces(islandHtml, Object.keys(slots)).flatMap(
			({ html, slot }, index) => {
				const markup =
					index === 0
						? islandNoscriptStyle(key, readCspNonce()) + html
						: html;
				const content =
					slot === null ? [] : [h(Fragment, slots[slot]?.())];

				return markup
					? [createStaticVNode(markup, 1), ...content]
					: content;
			}
		)
	);

/* A deferred island (core/deferredIslands.ts): a placeholder holding the
 * `fallback` slot, the island's signed token and the script that fetches
 * it from the islands endpoint. Vue pages always take the fetch; only
 * React pages stream the island in the same response. The placeholder
 * carries the `useId()` the browser's `Island` finds it by
 * (Island.browser.ts). Every other slot is the island's slot content,
 * rendered here in the page's own render (so `provide` reaches it) and
 * waiting in the placeholder for the loader to move into the island. The
 * browser's copy claims the placeholder whole, so it renders none of
 * it. */
const deferredPlaceholder = (
	props: RuntimeIslandRenderProps,
	slots: IslandSlots
) => {
	const id = useId();
	const token = signDeferredIsland(props);
	const { fallback, ...islandSlots } = slots;
	const hasSlots = Object.keys(islandSlots).length > 0;
	const key = hasSlots ? nextIslandSlotKey() : undefined;

	return () =>
		h(
			'div',
			{
				'data-absolute-defer': id,
				'data-absolute-defer-token': token,
				'data-component': props.component,
				'data-framework': props.framework,
				...(key ? { [DEFERRED_ISLAND_SLOT_KEY_ATTRIBUTE]: key } : {})
			},
			[
				fallback?.(),
				...(key
					? Object.entries(islandSlots).map(([name, render]) =>
							h(
								'div',
								{
									[ISLAND_SLOT_SOURCE_ATTRIBUTE]: key,
									[ISLAND_SLOT_SOURCE_NAME_ATTRIBUTE]: name
								},
								render?.()
							)
						)
					: []),
				h('script', {
					innerHTML: deferredIslandLoaderScript(hasSlots),
					nonce: readCspNonce()
				})
			]
		);
};

export const Island: VueIslandComponent = defineRuntimeIslandComponent(
	(props, slots, noscriptSlots, deferred) => {
		if (deferred) return deferredPlaceholder(props, slots);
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

			if (!key) return nodes;
			const sources = slotSources(key, slots);
			if (!noscriptSlots) return [...nodes, ...sources];
			const copy = noscriptCopy(
				key,
				`<div ${serializeIslandAttributes(markerAttributes)}>${html}</div>`,
				slots
			);

			// Before the script, which removes it.
			return [
				...nodes,
				...sources.slice(0, -1),
				copy,
				...sources.slice(-1)
			];
		};
	}
);
