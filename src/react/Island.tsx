import type {
	IslandRegistry,
	IslandRegistryInput,
	RuntimeIslandRenderProps
} from '../../types/island';
import type { ReactNode } from 'react';
import { getIslandMarkerAttributes } from '../core/islandMarkupAttributes';
import { fillIslandSlots } from '../core/islandSlots';
import { requireCurrentIslandRegistry } from '../core/currentIslandRegistry';
import { renderIslandResult } from '../core/renderIslandMarkup';
import { IslandStyleLink, IslandWithStylesheet } from './IslandStyleLink';

/** Content rendered on the server, by name, for the island's
 *  `<absolute-slot name="…">` elements (prototype). */
type IslandSlots = { slots?: Record<string, ReactNode> };

type ServerIslandProps = {
	island: RuntimeIslandRenderProps;
	registry: IslandRegistry<IslandRegistryInput>;
} & IslandSlots;

const renderSlot = async (node: ReactNode) => {
	const { renderToReadableStream } = await import('react-dom/server');
	const stream = await renderToReadableStream(node);
	await stream.allReady;

	return new Response(stream).text();
};

const renderSlots = async (slots: Record<string, ReactNode>) =>
	Object.fromEntries(
		await Promise.all(
			Object.entries(slots).map(
				async ([name, node]) => [name, await renderSlot(node)] as const
			)
		)
	);

export const Island = ({
	slots,
	...props
}: RuntimeIslandRenderProps & IslandSlots) => {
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

/** The island's server render, preceded by its stylesheet. */
export const ServerIsland = async ({
	island,
	registry,
	slots
}: ServerIslandProps) => {
	const { attributes, html: islandHtml } = await renderIslandResult(
		registry,
		island
	);
	const html = slots
		? fillIslandSlots(islandHtml, await renderSlots(slots))
		: islandHtml;

	return (
		<>
			<IslandStyleLink
				component={island.component}
				framework={island.framework}
			/>
			<div {...attributes} dangerouslySetInnerHTML={{ __html: html }} />
		</>
	);
};
