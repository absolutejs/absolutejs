import { type ReactNode, Suspense, useId } from 'react';
import type {
	IslandRegistry,
	IslandRegistryInput,
	RuntimeIslandRenderProps
} from '../../types/island';
import {
	deferredIslandLoaderScript,
	isDeferredIslandCapture,
	signDeferredIsland
} from '../core/deferredIslands';
import { readCspNonce } from '../utils/cspNonceRef';
import { IslandStyleLink } from './IslandStyleLink';

type DeferredIslandProps = {
	fallback?: ReactNode;
	island: RuntimeIslandRenderProps;
	registry: IslandRegistry<IslandRegistryInput>;
	render: (
		island: RuntimeIslandRenderProps,
		registry: IslandRegistry<IslandRegistryInput>
	) => ReactNode;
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
 *    is loaded by the time the island arrives. */
export const DeferredIsland = ({
	fallback,
	island,
	registry,
	render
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
						{render(island, registry)}
					</Suspense>
				</div>
			</>
		);

	return (
		<>
			<IslandStyleLink
				component={island.component}
				framework={island.framework}
			/>
			<div
				{...placeholder}
				data-absolute-defer-token={signDeferredIsland(island)}
			>
				{fallback}
				<script
					dangerouslySetInnerHTML={{
						__html: deferredIslandLoaderScript()
					}}
					nonce={readCspNonce()}
				/>
			</div>
		</>
	);
};
