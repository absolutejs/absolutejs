/* `<Hydrate never>` in a Svelte file, lowered per compile target.
 *
 * Svelte cannot render one template one way on the server and another in
 * the browser without hydration markers, and a marker the browser does
 * not expect is a mismatch. So the tag is rewritten before Svelte sees
 * it: the server compile gets the region element with the children in
 * it, the client compile gets the same element empty. The children are
 * then not in the browser's component at all, and their imports go with
 * them where nothing else uses them. The page bootstrap moves a region's
 * server markup out of the way while Svelte hydrates and puts it back
 * (build/compileSvelte.ts). See core/hydrateRegion.ts for the rest. */

import {
	findMarkupRegions,
	pruneRegionImports
} from '../build/stripHydrateRegions';
import { REGION_ATTRIBUTE, REGION_TAG } from '../core/hydrateRegion';

const REGION_OPEN = `<${REGION_TAG} ${REGION_ATTRIBUTE}="never" style="display: contents">`;
const REGION_CLOSE = `</${REGION_TAG}>`;

export const lowerSvelteHydrateSyntax = (
	source: string,
	mode: 'server' | 'client'
): { code: string; transformed: boolean } => {
	const regions = findMarkupRegions(source);
	if (regions.length === 0) return { code: source, transformed: false };
	const code = regions.reduceRight((text, region) => {
		// A region inside a region is part of the outer one's markup.
		const children =
			mode === 'server'
				? lowerSvelteHydrateSyntax(
						source.slice(region.contentStart, region.contentEnd),
						mode
					).code
				: '';

		return `${text.slice(0, region.open)}${REGION_OPEN}${children}${REGION_CLOSE}${text.slice(region.end)}`;
	}, source);

	return {
		code: mode === 'client' ? pruneRegionImports(source, code) : code,
		transformed: true
	};
};
