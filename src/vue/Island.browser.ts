import { defineComponent, h } from 'vue';
import { preserveIslandMarkup } from '../client/preserveIslandMarkup';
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
		hydrate: {
			required: false,
			type: String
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

		return () => {
			const { attributes, innerHTML } = preserveIslandMarkup(props);
			const island = withIslandStyleLink(
				styleLink,
				h('div', {
					...attributes,
					'data-allow-mismatch': '',
					innerHTML
				})
			);
			if (!hasSlots || Array.isArray(island)) return island;

			return [island];
		};
	}
});
