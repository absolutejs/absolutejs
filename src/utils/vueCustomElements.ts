import { ISLAND_SLOT_TAG } from '../core/islandSlots';

/* Tags Vue's compiler must leave as elements. Vue resolves any hyphenated
 * tag as a component, and one it cannot resolve renders as an empty
 * comment on the server: an `<absolute-slot>` would lose its content. One
 * check for every place a template is compiled (build, server islands,
 * dev). */
const ABSOLUTE_CUSTOM_ELEMENTS = new Set([
	'absolute-island',
	'absolute-region',
	ISLAND_SLOT_TAG
]);

export const isAbsoluteCustomElement = (tag: string) =>
	ABSOLUTE_CUSTOM_ELEMENTS.has(tag);
