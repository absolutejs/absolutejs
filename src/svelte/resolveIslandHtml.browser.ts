import type { RuntimeIslandRenderProps } from '../../types/island';
import {
	getIslandMarkerAttributes,
	serializeIslandAttributes
} from '../core/islandMarkupAttributes';

const getIslandSnapshot = (slotId: string) => {
	if (typeof window === 'undefined') {
		return null;
	}

	const snapshot = window.__ABS_SVELTE_ISLAND_HTML__;
	if (!snapshot || typeof snapshot !== 'object') {
		return null;
	}

	const value = snapshot[slotId];

	return typeof value === 'string' ? value : null;
};

/* What the lowering hands the slot action (svelte/lowerIslandSyntax.ts):
 * how to get the island's markup, and the island's props. */
type IslandSlotParameter = {
	props: unknown;
	resolve: () => string;
};

const buildFallbackMarkup = (props: RuntimeIslandRenderProps) =>
	`<div ${serializeIslandAttributes(getIslandMarkerAttributes(props))}></div>`;

/* Fill an island slot only when it is empty.
 *
 * The slot's client template has no children at all, which is the whole
 * point: Svelte hydration leaves the DOM children of an element whose
 * template has none exactly where they are. An `{@html}` writes the markup
 * again, and an `{#if}` wrapped around one is worse — the block's
 * hydration anchors make Svelte remove the nodes between them, so the
 * island disappears.
 *
 * It matters because the islands runtime hydrates an island from its own
 * bootstrap, independently of the page: by the time a Svelte page
 * hydrates, the island in its slot can already be a live instance.
 * Rewriting the slot replaced those nodes, the runtime hydrated the new
 * copy, and the first instance was left running on nodes no longer in the
 * document — two instances and two disposers for one element, on every
 * load of every Svelte page with an island.
 *
 * A MOUNTING render still needs the markup, and gets it here: a
 * client-rendered page, a page whose server markup was discarded and an
 * HMR remount all build a fresh tree whose slots are empty. "Empty" is
 * the condition rather than a flag about which render this is, because it
 * is the question that actually matters, and it is asked of the DOM. */
export const absoluteIslandSlot = (
	node: HTMLElement,
	parameter: IslandSlotParameter | (() => string)
) => {
	// A page compiled before the props were passed hands the bare
	// resolver: still filled, and simply never updated.
	const resolve =
		typeof parameter === 'function' ? parameter : parameter.resolve;
	// A deferred island's placeholder is the server's markup too: it
	// fetches the island itself (core/deferredIslands.ts).
	if (node.querySelector('[data-island], [data-absolute-defer]') === null) {
		node.innerHTML = resolve();
	}

	return {
		/* The page's props changed, and with them maybe the island's.
		 * Only its `data-props` changes; the islands runtime hands them to
		 * the island, which keeps its state (client/islandPropsUpdates.ts).
		 * Svelte calls this whenever what the parameter reads changes,
		 * which is why the props travel in it. */
		update: ({ props }: IslandSlotParameter) => {
			const current = JSON.stringify(props ?? {});
			// A deferred island's marker is inside its placeholder.
			const marker = node.querySelector(
				':scope > [data-island="true"], :scope > [data-absolute-defer] > [data-island="true"]'
			);
			if (marker && marker.getAttribute('data-props') !== current)
				marker.setAttribute('data-props', current);
		}
	};
};

/* A deferred island the browser mounts from nothing is a plain island
 * marker, which the islands runtime renders; the placeholder's halves
 * are server-only (lowerIslandSyntax.ts). */
export const deferredIslandEnd = () => '';
export const deferredIslandMarker = (props: RuntimeIslandRenderProps) =>
	buildFallbackMarkup(props);
export const deferredIslandStart = () => '';

/* The browser's island has no slot content to key or move: the client
 * template drops it (lowerIslandSyntax.ts). These exist so the lowering's
 * one import resolves in both builds. */
export const islandNoscriptParts = async () => [];
export const islandSlotScript = () => '';
export const nextIslandSlotKey = () => '';

export const resolveIslandHtml = (
	slotId: string,
	props: RuntimeIslandRenderProps
) => {
	const snapshot = getIslandSnapshot(slotId);
	if (snapshot !== null) {
		return snapshot;
	}

	if (typeof document === 'undefined') {
		return buildFallbackMarkup(props);
	}

	const slot = document.querySelector<HTMLElement>(
		`[data-absolute-island-slot="${slotId}"]`
	);

	/* An EMPTY slot is not markup to reuse. This is only asked when the
	 * slot holds no island (see `absoluteIslandSlot`), and on a page the
	 * browser renders from nothing the slot is there and empty — `??`
	 * took that empty string as the answer, so the island's placeholder
	 * was never written and nothing ever mounted. */
	return slot?.innerHTML || buildFallbackMarkup(props);
};
