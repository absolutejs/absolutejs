/* The client half of `<Hydrate never>` regions: see core/hydrateRegion.ts.
 *
 * A page given new data in place keeps every component's state, but its
 * regions were never rendered here, so the props cannot reach them. The
 * route-data request says the page has regions, the answer carries their
 * markup, and it replaces what each region showed. An answer without
 * markup for every region on screen is not applied at all: the caller
 * falls back to loading the document, which is always right. */

import { REGION_ATTRIBUTE, REGIONS_HEADER } from '../core/hydrateRegion';

const REGION_SELECTOR = `[${REGION_ATTRIBUTE}]`;

/** The page's outermost regions, in document order. A region inside
 *  another is part of the outer one's markup. */
const outermostRegions = () =>
	typeof document === 'undefined' ||
	typeof document.querySelectorAll !== 'function'
		? []
		: Array.from(document.querySelectorAll(REGION_SELECTOR)).filter(
				(region) => !region.parentElement?.closest(REGION_SELECTOR)
			);

export const hasRegions = () => outermostRegions().length > 0;

/** The header a route-data request carries when regions are on screen. */
const NO_HEADERS: Record<string, string> = {};
const REGION_HEADERS: Record<string, string> = { [REGIONS_HEADER]: '1' };

export const regionRequestHeaders = () =>
	hasRegions() ? REGION_HEADERS : NO_HEADERS;

const isStringArray = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((entry) => typeof entry === 'string');

/** Whether `envelope` brings markup for exactly the regions on screen
 *  (trivially true for a page without any). */
export const coversRegions = (envelope: Record<string, unknown>) => {
	const count = outermostRegions().length;
	if (count === 0) return true;
	const { regions } = envelope;

	return isStringArray(regions) && regions.length === count;
};

const isComment = (node: ChildNode | null): node is Comment =>
	node?.nodeType === Node.COMMENT_NODE;

/* React keeps a dehydrated boundary as the comments around its markup
 * and removes exactly what lies between them when it lets go. So when a
 * region's content is wrapped in comments, only what is between them is
 * replaced; the framework's own bookends stay where it expects them. */
const replaceContent = (region: Element, markup: string) => {
	const holder = document.createElement('template');
	holder.innerHTML = markup;
	const incoming = holder.content;
	const first = region.firstChild;
	const last = region.lastChild;
	if (!isComment(first) || !isComment(last) || first === last) {
		region.replaceChildren(incoming);

		return;
	}
	if (isComment(incoming.firstChild)) incoming.firstChild.remove();
	if (isComment(incoming.lastChild)) incoming.lastChild.remove();
	while (first.nextSibling && first.nextSibling !== last)
		first.nextSibling.remove();
	region.insertBefore(incoming, last);
};

/** Puts each region's new markup in place. Call after `coversRegions`
 *  said yes. */
export const applyRegions = (envelope: Record<string, unknown>) => {
	const { regions } = envelope;
	if (!isStringArray(regions)) return;
	outermostRegions().forEach((region, index) => {
		const markup = regions[index];
		if (markup !== undefined) replaceContent(region, markup);
	});
};
