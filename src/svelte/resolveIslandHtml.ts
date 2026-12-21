import type { RuntimeIslandRenderProps } from '../../types/island';
import { requireCurrentIslandRegistry } from '../core/currentIslandRegistry';
import { serializeIslandAttributes } from '../core/islandMarkupAttributes';
import {
	islandNoscriptPieces,
	islandNoscriptStyle
} from '../core/islandNoscript';
import {
	ISLAND_SLOT_OWNER_ATTRIBUTE,
	islandSlotRelocationScript,
	nextIslandSlotKey
} from '../core/islandSlotSources';
import {
	renderIslandMarkup,
	renderIslandResult
} from '../core/renderIslandMarkup';
import { nonceAttr, readCspNonce } from '../utils/cspNonceRef';
import {
	deferredIslandPlaceholderEnd,
	deferredIslandPlaceholderStart
} from '../core/deferredIslands';

export { nextIslandSlotKey };

/** Svelte actions do not run during server rendering, and the server
 *  renders the island markup into the slot itself. This exists so the one
 *  import the island lowering emits resolves in both builds; the browser
 *  build has the real one. */
export const absoluteIslandSlot = () => undefined;

/** A deferred island's placeholder, around its fallback
 *  (lowerIslandSyntax.ts): the server always writes it, and the browser
 *  fetches the island from the islands endpoint. */
export const deferredIslandEnd = (withSlots = false) =>
	deferredIslandPlaceholderEnd(readCspNonce(), withSlots);
/** Only the browser build mounts a deferred island from nothing. */
export const deferredIslandMarker = () => '';
/** `slotKey` when the island takes slots: the key its slot content,
 *  waiting in the placeholder, carries (core/deferredIslands.ts). */
export const deferredIslandStart = (
	props: RuntimeIslandRenderProps,
	slotKey?: string
) => deferredIslandPlaceholderStart(props, slotKey);

/** The script that moves an island's slot content into place as the page
 *  loads (core/islandSlotSources.ts), with the request's CSP nonce. */
export const islandSlotScript = (key: string) =>
	`<script${nonceAttr()}>${islandSlotRelocationScript(key)}</script>`;

/* The island markup a `noscriptSlots` copy is cut from, by slot key: the
 * island renders it and the copy, later in the same render, reads it.
 * Keys never repeat within a process (core/islandSlotSources.ts), and an
 * entry is taken by the one copy that reads it. Whichever side comes
 * first makes the entry, so neither depends on the order Svelte starts
 * them in. */
type IslandMarkupEntry = {
	promise: Promise<string>;
	settle: (outcome: { html: string } | { error: unknown }) => void;
};
const islandMarkupForCopy = new Map<string, IslandMarkupEntry>();

const markupEntry = (key: string) => {
	const existing = islandMarkupForCopy.get(key);
	if (existing) return existing;
	let settle: IslandMarkupEntry['settle'] = () => undefined;
	const promise = new Promise<string>((resolve, reject) => {
		settle = (outcome) =>
			'html' in outcome ? resolve(outcome.html) : reject(outcome.error);
	});
	// A failed island whose copy never comes to read it is not an
	// unhandled rejection: the island's own render reports the error.
	promise.catch(() => undefined);
	const entry: IslandMarkupEntry = { promise, settle };
	islandMarkupForCopy.set(key, entry);

	return entry;
};

/** The `noscriptSlots` copy's pieces for the island `key`
 *  (core/islandNoscript.ts): HTML to write as it is, and after each
 *  piece naming a slot, that slot's content, which the page renders in
 *  its own tree. None when the island does not ask for a copy. */
export const islandNoscriptParts = async (
	key: string,
	names: string[],
	noscript?: unknown
) => {
	if (noscript === undefined || noscript === false) return [];
	const entry = markupEntry(key);
	try {
		const pieces = islandNoscriptPieces(await entry.promise, names);
		const style = islandNoscriptStyle(key, readCspNonce());

		return pieces.map((piece, index) =>
			index === 0 ? { ...piece, html: style + piece.html } : piece
		);
	} finally {
		islandMarkupForCopy.delete(key);
	}
};

/** The island's markup. With `slotKey`, the island has slot content
 *  rendered after it, and its marker says which (lowerIslandSyntax.ts);
 *  with `noscript` as well, a `noscriptSlots` copy is cut from it. */
export const resolveIslandHtml = async (
	_slotId: string,
	props: RuntimeIslandRenderProps,
	slotKey?: string,
	noscript?: unknown
) => {
	const registry = requireCurrentIslandRegistry();
	if (!slotKey) return renderIslandMarkup(registry, props);
	const copied = noscript !== undefined && noscript !== false;
	const result = await renderIslandResult(registry, props).catch(
		(error: unknown) => {
			if (copied) markupEntry(slotKey).settle({ error });
			throw error;
		}
	);
	const { attributes, html } = result;
	if (copied)
		markupEntry(slotKey).settle({
			html: `<div ${serializeIslandAttributes(attributes)}>${html}</div>`
		});

	return `<div ${serializeIslandAttributes({
		...attributes,
		[ISLAND_SLOT_OWNER_ATTRIBUTE]: slotKey
	})}>${html}</div>`;
};
