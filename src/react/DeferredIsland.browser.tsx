import { useId, useState } from 'react';
import type { RuntimeIslandRenderProps } from '../../types/island';
import { getStableInnerHtml } from '../client/preserveIslandMarkup';
import { getIslandMarkerAttributes } from '../core/islandMarkupAttributes';
import { IslandWithStylesheet } from './IslandStyleLink';

const PLACEHOLDER_ATTRIBUTE = 'data-absolute-defer';

/* The server's placeholder for this instance, by the `useId()` both sides
 * share, with what it holds now: the fallback, or the island once it has
 * arrived. */
const claimPlaceholder = (id: string) => {
	if (typeof document === 'undefined') return undefined;
	const element = Array.from(
		document.querySelectorAll(`[${PLACEHOLDER_ATTRIBUTE}]`)
	).find((candidate) => candidate.getAttribute(PLACEHOLDER_ATTRIBUTE) === id);
	if (!element) return undefined;

	return {
		attributes: Object.fromEntries(
			element
				.getAttributeNames()
				.map((name) => [name, element.getAttribute(name) ?? ''])
		),
		innerHTML: element.innerHTML
	};
};

/** A deferred island in the browser (DeferredIsland.tsx).
 *
 *  Hydrating, it renders the server's placeholder with what it holds,
 *  opaque: the streamed island, the fallback, or the fetched island are
 *  all kept as they are, and the loader or the islands runtime changes
 *  them from there without React writing over it. Rendered with no
 *  server markup to find (a client-side render), it is an ordinary island
 *  marker, which the islands runtime renders in the browser. */
export const DeferredIslandPlaceholder = ({
	island
}: {
	island: RuntimeIslandRenderProps;
}) => {
	const id = useId();
	const [claimed] = useState(() => claimPlaceholder(id));

	return (
		<IslandWithStylesheet
			component={island.component}
			framework={island.framework}
			marker={
				claimed
					? {
							...claimed.attributes,
							dangerouslySetInnerHTML: getStableInnerHtml(
								claimed.innerHTML
							),
							suppressHydrationWarning: true
						}
					: {
							...getIslandMarkerAttributes(island),
							suppressHydrationWarning: true
						}
			}
		/>
	);
};
