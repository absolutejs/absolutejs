import type {
	IslandDeferProp,
	IslandRegistry,
	IslandRegistryInput,
	IslandRenderProps,
	IslandSlotsProp,
	RuntimeIslandRenderProps
} from '../../types/island';
import type { ReactNode } from 'react';
import {
	islandNoscriptHtml,
	islandNoscriptStyle
} from '../core/islandNoscript';
import {
	getIslandMarkerAttributes,
	serializeIslandAttributes
} from '../core/islandMarkupAttributes';
import {
	ISLAND_SLOT_NOSCRIPT_ATTRIBUTE,
	ISLAND_SLOT_OWNER_ATTRIBUTE,
	ISLAND_SLOT_SOURCE_ATTRIBUTE,
	ISLAND_SLOT_SOURCE_NAME_ATTRIBUTE,
	islandSlotRelocationScript,
	nextIslandSlotKey
} from '../core/islandSlotSources';
import { readCspNonce } from '../utils/cspNonceRef';
import { requireCurrentIslandRegistry } from '../core/currentIslandRegistry';
import { renderIslandResult } from '../core/renderIslandMarkup';
import {
	createServerDataCollector,
	serverDataScriptContent
} from '../vue/serverDataPayload';
import { IslandStyleLink, IslandWithStylesheet } from './IslandStyleLink';
import { DeferredIsland } from './DeferredIsland';
import { DeferredIslandPlaceholder } from './DeferredIsland.browser';

type ServerIslandProps = {
	island: RuntimeIslandRenderProps;
	ownServerData?: boolean;
	registry: IslandRegistry<IslandRegistryInput>;
} & IslandSlotsProp<ReactNode>;

const DEFERRED_SLOTS_ERROR =
	'<Island defer> cannot take slots yet: give a deferred island its content through props.';

/* A deferred island streamed into the page: it renders after the head
 * went out, so a Vue island's `useServerData` results go in a script just
 * before it, which the browser runs as the streamed segment is parsed. */
const renderDeferredServerIsland = (
	island: RuntimeIslandRenderProps,
	registry: IslandRegistry<IslandRegistryInput>
) => <ServerIsland island={island} ownServerData registry={registry} />;

export const Island = ({
	defer,
	fallback,
	noscriptSlots,
	slots,
	...props
}: IslandRenderProps &
	IslandSlotsProp<ReactNode> &
	IslandDeferProp<ReactNode>) => {
	if (defer && slots && Object.keys(slots).length > 0)
		throw new Error(DEFERRED_SLOTS_ERROR);
	if (defer && typeof window !== 'undefined')
		return <DeferredIslandPlaceholder island={props} />;
	if (defer)
		return (
			<DeferredIsland
				fallback={fallback}
				island={props}
				registry={requireCurrentIslandRegistry()}
				render={renderDeferredServerIsland}
			/>
		);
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
			noscriptSlots={noscriptSlots}
			registry={requireCurrentIslandRegistry()}
			slots={slots}
		/>
	);
};

/* One slot's content as HTML, rendered on its own: React cannot write the
 * island's markup in pieces around children of its own tree, so the
 * `<noscript>` copy's content is a separate render. Context providers
 * above the `<Island>` do not reach it; the copy only. Read once every
 * boundary has resolved, so the HTML is final and has no scripts. */
const renderSlotHtml = async (content: ReactNode) => {
	const { renderToReadableStream } = await import('react-dom/server');
	const stream = await renderToReadableStream(<>{content}</>, {
		nonce: readCspNonce()
	});
	await stream.allReady;

	return new Response(stream).text();
};

/* The island with its slots filled, and the style that hides the normal
 * island while the copy shows (core/islandNoscript.ts). */
const noscriptCopy = async (
	key: string,
	islandHtml: string,
	entries: [string, ReactNode][]
) => {
	const rendered = await Promise.all(
		entries.map(
			async ([name, content]) =>
				[name, await renderSlotHtml(content)] as const
		)
	);

	return (
		islandNoscriptStyle(key, readCspNonce()) +
		islandNoscriptHtml(islandHtml, Object.fromEntries(rendered))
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
	noscriptSlots,
	ownServerData,
	registry,
	slots
}: ServerIslandProps) => {
	const serverData = ownServerData ? createServerDataCollector() : undefined;
	const { attributes, html } = await renderIslandResult(registry, island, {
		serverData
	});
	const dataScript = serverDataScriptContent(serverData ?? null);
	const entries = Object.entries(slots ?? {});
	const key = entries.length > 0 ? nextIslandSlotKey() : undefined;
	const owner = key ? { [ISLAND_SLOT_OWNER_ATTRIBUTE]: key } : {};
	const noscript =
		key && noscriptSlots
			? await noscriptCopy(
					key,
					`<div ${serializeIslandAttributes(attributes)}>${html}</div>`,
					entries
				)
			: undefined;

	return (
		<>
			<IslandStyleLink
				component={island.component}
				framework={island.framework}
			/>
			{dataScript !== '' && (
				<script
					dangerouslySetInnerHTML={{ __html: dataScript }}
					nonce={readCspNonce()}
				/>
			)}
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
			{key && noscript !== undefined && (
				<noscript
					{...{ [ISLAND_SLOT_NOSCRIPT_ATTRIBUTE]: key }}
					dangerouslySetInnerHTML={{ __html: noscript }}
				/>
			)}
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
