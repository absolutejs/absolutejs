import type { ReactNode } from 'react';
import type {
	IslandRegistry,
	IslandRegistryInput,
	IslandSlotsProp,
	TypedIslandRenderProps
} from '../../types/island';
import {
	getStableInnerHtml,
	preserveIslandMarkup
} from '../client/preserveIslandMarkup';
import { IslandWithStylesheet } from './IslandStyleLink';

export const createTypedIsland = <T extends IslandRegistryInput>(
	_registry: IslandRegistry<T>
) => {
	// `slots` were rendered into the island's markup on the server, which
	// this keeps as it is.
	const Island = ({
		slots: _slots,
		...props
	}: TypedIslandRenderProps<T> & IslandSlotsProp<ReactNode>) => {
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

	return Island;
};
