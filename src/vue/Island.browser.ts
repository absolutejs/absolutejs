import { defineComponent, h, useId } from 'vue';
import { claimDeferredPlaceholder } from '../client/claimDeferredPlaceholder';
import { preserveIslandMarkup } from '../client/preserveIslandMarkup';
import { getIslandMarkerAttributes } from '../core/islandMarkupAttributes';
import { normalizeRuntimeIslandRenderProps } from '../core/normalizeIslandProps';
import {
	VUE_ISLAND_PROPS,
	type VueIslandComponent,
	type VueIslandProps
} from './islandComponentType';
import {
	hydratedIslandStyleLink,
	withIslandStyleLink
} from './islandStyleLink';

export const Island: VueIslandComponent = defineComponent(
	(rawProps: VueIslandProps, { slots }) => {
		const props = normalizeRuntimeIslandRenderProps(rawProps);
		if (rawProps.defer !== undefined && rawProps.defer !== false) {
			/* A deferred island: the server's placeholder (Island.ts), by
			 * the `useId()` both sides share, kept opaque with what it
			 * holds — the fallback or the fetched island, which the loader
			 * and the islands runtime change from there. With no server
			 * markup (a client-side render), an ordinary marker, which the
			 * islands runtime renders. */
			const claimed = claimDeferredPlaceholder(useId());

			return () =>
				h('div', {
					...(claimed?.attributes ??
						getIslandMarkerAttributes(props)),
					'data-allow-mismatch': '',
					innerHTML: claimed?.innerHTML
				});
		}
		const styleLink = hydratedIslandStyleLink(props);
		// Slot content was rendered on the server and moved into the
		// island (Island.ts); what is left here is the marker, as an
		// array, because the server's render was one.
		const hasSlots = Object.keys(slots).length > 0;
		/* The server's markup, claimed once. The island's framework owns
		 * what is inside the marker from here on, and Vue patches
		 * `innerHTML` only when the string changes, so it is never
		 * written again; new props change `data-props` alone, and the
		 * islands runtime hands them to the island, which keeps its state
		 * (client/islandPropsUpdates.ts). */
		const { attributes, innerHTML } = preserveIslandMarkup(props);

		return () => {
			const { 'data-props': current } = getIslandMarkerAttributes(
				normalizeRuntimeIslandRenderProps(rawProps)
			);
			const island = withIslandStyleLink(
				styleLink,
				h('div', {
					...attributes,
					'data-allow-mismatch': '',
					'data-props': current,
					innerHTML
				})
			);
			if (!hasSlots || Array.isArray(island)) return island;

			return [island];
		};
	},
	{ name: 'AbsoluteIsland', props: VUE_ISLAND_PROPS }
);
