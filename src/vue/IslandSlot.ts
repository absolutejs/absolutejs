import { defineComponent, h } from 'vue';
import { ISLAND_SLOT_TAG } from '../core/islandSlots';

/** Where an island places content the page rendered on the server for it
 *  (docs/ISLAND_SLOTS_PLAN.md). It renders an empty `<absolute-slot>`;
 *  the content arrives with the page and stays the page's, never the
 *  island's props.
 *
 *    <IslandSlot v-if="tab === 0" name="first" />
 *    <IslandSlot v-else name="second" />
 *
 *  Keyed by its name, so a slot whose name changes is a new element and
 *  each slot keeps its own content. `hidden` keeps a slot in the page
 *  without showing it. */
export const IslandSlot = defineComponent({
	name: 'AbsoluteIslandSlot',
	props: {
		hidden: Boolean,
		name: {
			required: true,
			type: String
		}
	},
	setup(props) {
		return () =>
			h(ISLAND_SLOT_TAG, {
				hidden: props.hidden,
				key: props.name,
				name: props.name
			});
	}
});
