import type { ReactNode } from 'react';
import type {
	IslandSlotsProp,
	RuntimeIslandRenderProps
} from '../../types/island';
import {
	getStableInnerHtml,
	preserveIslandMarkup
} from '../client/preserveIslandMarkup';
import { IslandWithStylesheet } from './IslandStyleLink';

// `slots` were rendered into the island's markup on the server, which this
// keeps as it is.
export const Island = ({
	slots: _slots,
	...props
}: RuntimeIslandRenderProps & IslandSlotsProp<ReactNode>) => {
	const { attributes, innerHTML } = preserveIslandMarkup(props);

	return (
		<IslandWithStylesheet
			component={props.component}
			framework={props.framework}
			marker={{
				...attributes,
				dangerouslySetInnerHTML: getStableInnerHtml(innerHTML),
				suppressHydrationWarning: true
			}}
		/>
	);
};
