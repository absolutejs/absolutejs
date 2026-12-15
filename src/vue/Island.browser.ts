import { defineComponent, h } from 'vue';
import { preserveIslandMarkup } from '../client/preserveIslandMarkup';
import { getIslandMarkerAttributes } from '../core/islandMarkupAttributes';
import { normalizeRuntimeIslandRenderProps } from '../core/normalizeIslandProps';
import {
	hydratedIslandStyleLink,
	withIslandStyleLink
} from './islandStyleLink';

export const Island = defineComponent({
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
		/* A strategy name, or `{ media: '…' }`. */
		hydrate: {
			required: false,
			type: [String, Object]
		},
		/* The `persist` key the navigation layer matches on. An undeclared
		   prop never reaches `setup`, so without this Vue's own island
		   markup drops the key. */
		persist: {
			required: false,
			type: String
		},
		/* Accept either an object or a JSON-serialized string — see
		   the SSR `Island.ts` for the rationale. */
		props: {
			required: false,
			type: [Object, String]
		}
	},
	setup(rawProps, { slots }) {
		const props = normalizeRuntimeIslandRenderProps(rawProps);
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
	}
});
