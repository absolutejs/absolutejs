import { type ReactNode, Suspense, useId } from 'react';
import type {
	IslandRegistry,
	IslandRegistryInput,
	RuntimeIslandRenderProps
} from '../../types/island';
import {
	DEFERRED_ISLAND_SLOT_KEY_ATTRIBUTE,
	deferredIslandLoaderScript,
	isDeferredIslandCapture,
	signDeferredIsland
} from '../core/deferredIslands';
import {
	ISLAND_SLOT_SOURCE_ATTRIBUTE,
	ISLAND_SLOT_SOURCE_NAME_ATTRIBUTE,
	nextIslandSlotKey
} from '../core/islandSlotSources';
import { readCspNonce } from '../utils/cspNonceRef';
import { IslandStyleLink } from './IslandStyleLink';

type DeferredIslandProps = {
	fallback?: ReactNode;
	island: RuntimeIslandRenderProps;
	noscriptSlots?: boolean;
	registry: IslandRegistry<IslandRegistryInput>;
	render: (
		island: RuntimeIslandRenderProps,
		registry: IslandRegistry<IslandRegistryInput>,
		slots?: Record<string, ReactNode>,
		noscriptSlots?: boolean
	) => ReactNode;
	slots?: Record<string, ReactNode>;
};

/** A deferred island's server render (core/deferredIslands.ts).
 *
 *  Its place is a `<div data-absolute-defer>` whose value is the
 *  component's `useId()`, so the browser render finds the same element
 *  and keeps what is in it (DeferredIsland.browser.tsx), whichever way it
 *  was filled:
 *
 *  - A visitor's page streams the island into it behind a Suspense
 *    boundary, showing `fallback` until the render resolves.
 *  - A page captured for everybody holds `fallback`, the island's token
 *    and the script that fetches it. The stylesheet is linked here, so it
 *    is loaded by the time the island arrives.
 *
 *  Slot content is rendered here either way, in the page's tree, so the
 *  context above the `<Island>` reaches it: after the island in the
 *  Suspense content when streamed, inside the placeholder for the loader
 *  to move when fetched (core/deferredIslands.ts). */
export const DeferredIsland = ({
	fallback,
	island,
	noscriptSlots,
	registry,
	render,
	slots
}: DeferredIslandProps) => {
	const id = useId();
	const placeholder: Record<string, string> = {
		'data-absolute-defer': id,
		'data-component': island.component,
		'data-framework': island.framework
	};

	if (!isDeferredIslandCapture())
		return (
			<>
				<IslandStyleLink
					component={island.component}
					framework={island.framework}
				/>
				{/* eslint-disable-next-line absolute/no-unnecessary-div -- the
				 * placeholder the browser render finds by its id */}
				<div {...placeholder}>
					<Suspense fallback={fallback}>
						{render(island, registry, slots, noscriptSlots)}
					</Suspense>
				</div>
			</>
		);

	const entries = Object.entries(slots ?? {});
	const slotKey = entries.length > 0 ? nextIslandSlotKey() : undefined;
	const keyed: Record<string, string> = slotKey
		? { [DEFERRED_ISLAND_SLOT_KEY_ATTRIBUTE]: slotKey }
		: {};

	return (
		<>
			<IslandStyleLink
				component={island.component}
				framework={island.framework}
			/>
			<div
				{...placeholder}
				{...keyed}
				data-absolute-defer-token={signDeferredIsland(island)}
			>
				{fallback}
				{slotKey &&
					entries.map(([name, content]) => (
						<div
							key={name}
							{...{
								[ISLAND_SLOT_SOURCE_ATTRIBUTE]: slotKey,
								[ISLAND_SLOT_SOURCE_NAME_ATTRIBUTE]: name
							}}
						>
							{content}
						</div>
					))}
				<script
					dangerouslySetInnerHTML={{
						__html: deferredIslandLoaderScript(
							slotKey !== undefined
						)
					}}
					nonce={readCspNonce()}
				/>
			</div>
		</>
	);
};
