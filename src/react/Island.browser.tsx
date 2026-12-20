import { type ReactNode, useState } from 'react';
import type {
	IslandDeferProp,
	IslandRenderProps,
	IslandSlotsProp,
	RuntimeIslandRenderProps
} from '../../types/island';
import {
	getStableInnerHtml,
	preserveIslandMarkup
} from '../client/preserveIslandMarkup';
import { getIslandMarkerAttributes } from '../core/islandMarkupAttributes';
import { IslandWithStylesheet } from './IslandStyleLink';
import { DeferredIslandPlaceholder } from './DeferredIsland.browser';

// The claimed marker's attributes, with the island's current props.
const markerAttributes = (
	claimed: Record<string, string>,
	props: RuntimeIslandRenderProps
): Record<string, string> => ({
	...claimed,
	'data-props': getIslandMarkerAttributes(props)['data-props']
});

const ClaimedIsland = (props: IslandRenderProps) => {
	/* The server's markup, claimed once. The island's framework owns what
	 * is inside the marker from here on, so a render of the page never
	 * writes it again; new props change `data-props` alone, and the
	 * islands runtime hands them to the island, which keeps its state
	 * (client/islandPropsUpdates.ts). */
	const [claimed] = useState(() => preserveIslandMarkup(props));

	return (
		<IslandWithStylesheet
			component={props.component}
			framework={props.framework}
			marker={{
				...markerAttributes(claimed.attributes, props),
				dangerouslySetInnerHTML: getStableInnerHtml(claimed.innerHTML),
				suppressHydrationWarning: true
			}}
		/>
	);
};

// `slots` were rendered into the island's markup on the server, which this
// keeps as it is; a deferred island's `fallback` is in its placeholder.
export const Island = ({
	defer,
	fallback: _fallback,
	noscriptSlots: _noscriptSlots,
	slots: _slots,
	...props
}: IslandRenderProps &
	IslandSlotsProp<ReactNode> &
	IslandDeferProp<ReactNode>) =>
	defer ? (
		<DeferredIslandPlaceholder island={props} />
	) : (
		<ClaimedIsland {...props} />
	);
