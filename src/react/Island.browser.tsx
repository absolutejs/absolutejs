import { type ReactNode, useState } from 'react';
import type {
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

// The claimed marker's attributes, with the island's current props.
const markerAttributes = (
	claimed: Record<string, string>,
	props: RuntimeIslandRenderProps
): Record<string, string> => ({
	...claimed,
	'data-props': getIslandMarkerAttributes(props)['data-props']
});

// `slots` were rendered into the island's markup on the server, which this
// keeps as it is.
export const Island = ({
	slots: _slots,
	...props
}: IslandRenderProps & IslandSlotsProp<ReactNode>) => {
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
