import { defineAsyncComponent, defineComponent, Fragment, h } from 'vue';
import { REGION_ATTRIBUTE, REGION_TAG } from '../../core/hydrateRegion';

/* Never loads. Vue hydrating an async component that has not loaded
 * claims the server's markup for it — one node, or one fragment — and
 * leaves it as it is, which is exactly a region that never hydrates. */
const NeverResolves = defineAsyncComponent(
	() => new Promise<never>(() => undefined)
);

/** Part of a page that is server-rendered and never hydrated:
 *
 *    <Hydrate never><HeavyReport :rows="rows" /></Hydrate>
 *
 *  The children's markup stays; their code does not run in the browser
 *  and their state never exists there. Islands inside still hydrate.
 *  When the page gets new data (a refresh, or a navigation to the same
 *  page), its markup is rendered again on the server and replaced. */
export const Hydrate = defineComponent({
	name: 'AbsoluteHydrate',
	props: {
		never: {
			required: true,
			type: Boolean
		}
	},
	setup(_props, { slots }) {
		const isBrowser = typeof window !== 'undefined';

		/* On the server the children render inside a fragment, so the
		 * markup is one fragment however many roots they have: what the
		 * never-loading component claims in the browser. */
		return () =>
			h(
				REGION_TAG,
				{ [REGION_ATTRIBUTE]: 'never', style: 'display: contents' },
				isBrowser
					? [h(NeverResolves)]
					: [h(Fragment, slots.default?.())]
			);
	}
});
