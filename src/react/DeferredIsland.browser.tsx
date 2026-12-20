import { useId, useState } from 'react';
import type { RuntimeIslandRenderProps } from '../../types/island';
import { claimDeferredPlaceholder } from '../client/claimDeferredPlaceholder';
import { getStableInnerHtml } from '../client/preserveIslandMarkup';
import { getIslandMarkerAttributes } from '../core/islandMarkupAttributes';
import { IslandWithStylesheet } from './IslandStyleLink';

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
	const [claimed] = useState(() => claimDeferredPlaceholder(id));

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
