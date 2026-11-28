import type {
	IslandRegistry,
	IslandRegistryInput,
	IslandSlotsProp,
	RuntimeIslandRenderProps
} from '../../types/island';
import type { ReactNode } from 'react';
import { getIslandMarkerAttributes } from '../core/islandMarkupAttributes';
import {
	ISLAND_SLOT_OWNER_ATTRIBUTE,
	ISLAND_SLOT_SOURCE_ATTRIBUTE,
	ISLAND_SLOT_SOURCE_NAME_ATTRIBUTE,
	islandSlotRelocationScript
} from '../core/islandSlotSources';
import { readCspNonce } from '../utils/cspNonceRef';
import { requireCurrentIslandRegistry } from '../core/currentIslandRegistry';
import { renderIslandResult } from '../core/renderIslandMarkup';
import { IslandStyleLink, IslandWithStylesheet } from './IslandStyleLink';

type ServerIslandProps = {
	island: RuntimeIslandRenderProps;
	registry: IslandRegistry<IslandRegistryInput>;
} & IslandSlotsProp<ReactNode>;

let slotKeySequence = 0;

/* Unique within the process, so within any page: it only pairs an island
 * with the slot content rendered right after it. */
const nextSlotKey = () => {
	slotKeySequence += 1;

	return `s${slotKeySequence.toString(36)}`;
};

export const Island = ({
	slots,
	...props
}: RuntimeIslandRenderProps & IslandSlotsProp<ReactNode>) => {
	if (typeof window !== 'undefined') {
		return (
			<IslandWithStylesheet
				component={props.component}
				framework={props.framework}
				marker={{
					...getIslandMarkerAttributes(props),
					suppressHydrationWarning: true
				}}
			/>
		);
	}

	return (
		<ServerIsland
			island={props}
			registry={requireCurrentIslandRegistry()}
			slots={slots}
		/>
	);
};

/** The island's server render, preceded by its stylesheet.
 *
 *  Slot content is rendered here, in the page's own tree, so it sees every
 *  context provider above the `<Island>`: right after the island, one
 *  wrapper per slot, then a script that moves it into the island's slots
 *  while the page loads (core/islandSlotSources.ts). The browser `Island`
 *  renders only the marker; by the time the page hydrates, the wrappers
 *  and the script are gone and the content is inside it. */
export const ServerIsland = async ({
	island,
	registry,
	slots
}: ServerIslandProps) => {
	const { attributes, html } = await renderIslandResult(registry, island);
	const entries = Object.entries(slots ?? {});
	const key = entries.length > 0 ? nextSlotKey() : undefined;
	const owner = key ? { [ISLAND_SLOT_OWNER_ATTRIBUTE]: key } : {};

	return (
		<>
			<IslandStyleLink
				component={island.component}
				framework={island.framework}
			/>
			<div
				{...attributes}
				{...owner}
				dangerouslySetInnerHTML={{ __html: html }}
			/>
			{key &&
				entries.map(([name, content]) => (
					<div
						key={name}
						{...{
							[ISLAND_SLOT_SOURCE_ATTRIBUTE]: key,
							[ISLAND_SLOT_SOURCE_NAME_ATTRIBUTE]: name
						}}
					>
						{content}
					</div>
				))}
			{key && (
				<script
					dangerouslySetInnerHTML={{
						__html: islandSlotRelocationScript(key)
					}}
					nonce={readCspNonce()}
				/>
			)}
		</>
	);
};
