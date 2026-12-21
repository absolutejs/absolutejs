import { BASE_36_RADIX } from '../constants';

const ISLAND_OPEN_RE = /<Island(?=[\s/>])/g;
const ISLAND_CLOSE_RE = /<\/Island\s*>/g;
const SNIPPET_OPEN_RE = /\{#snippet\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\}/g;
const SNIPPET_CLOSE = '{/snippet}';
const QUOTES = new Set(['"', "'", '`']);

const extractBracedExpression = (text: string, braceStart: number) => {
	let depth = 0;
	for (let index = braceStart; index < text.length; index += 1) {
		const char = text[index];
		if (char === '{') depth += 1;
		if (char === '}') depth -= 1;
		if (depth === 0) {
			return text.slice(braceStart + 1, index).trim();
		}
	}

	return null;
};

const extractIslandAttribute = (attributeString: string, name: string) => {
	const quotedMatch = attributeString.match(
		new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`)
	);
	if (quotedMatch?.[1]) {
		return { expression: JSON.stringify(quotedMatch[1]), found: true };
	}

	const attributeIndex = attributeString.search(
		new RegExp(`\\b${name}\\s*=\\s*\\{`)
	);
	if (attributeIndex < 0) {
		return { expression: '', found: false };
	}

	const braceStart = attributeString.indexOf('{', attributeIndex);
	if (braceStart < 0) {
		return { expression: '', found: false };
	}

	const expression = extractBracedExpression(attributeString, braceStart);
	if (expression === null) {
		return { expression: '', found: false };
	}

	return { expression, found: true };
};

type TagScan = { depth: number; quote: string | null };

/* One character of a tag's attributes; true when it ends the tag. */
const advanceTagScan = (scan: TagScan, char: string) => {
	if (scan.quote !== null) {
		if (char === scan.quote) scan.quote = null;

		return false;
	}
	if (QUOTES.has(char)) scan.quote = char;
	if (char === '{') scan.depth += 1;
	if (char === '}') scan.depth -= 1;

	return char === '>' && scan.depth === 0;
};

/* An `<Island …>` tag from `start`: its attribute text, where it ends, and
 * whether it closes itself. Quotes and braces are respected, so a `>` or
 * `/>` inside an expression (`props={{ a: b > c }}`) does not end it. */
const readIslandTag = (source: string, start: number) => {
	const scan: TagScan = { depth: 0, quote: null };
	const attributesStart = start + '<Island'.length;
	for (let index = attributesStart; index < source.length; index += 1) {
		if (!advanceTagScan(scan, source[index] ?? '')) continue;
		const selfClosing = source[index - 1] === '/';

		return {
			attributes: source.slice(
				attributesStart,
				selfClosing ? index - 1 : index
			),
			end: index + 1,
			selfClosing
		};
	}

	return null;
};

type TagRange = { end: number; start: number };

/* Where the `</Island>` that closes a tag ending at `from` is, counting
 * the islands opened inside it. */
const findIslandClose = (
	source: string,
	from: number,
	depth = 1
): TagRange | null => {
	ISLAND_CLOSE_RE.lastIndex = from;
	const close = ISLAND_CLOSE_RE.exec(source);
	if (!close) return null;
	ISLAND_OPEN_RE.lastIndex = from;
	const open = ISLAND_OPEN_RE.exec(source);
	const tag =
		open && open.index < close.index
			? readIslandTag(source, open.index)
			: null;
	if (tag)
		return findIslandClose(
			source,
			tag.end,
			tag.selfClosing ? depth : depth + 1
		);
	const closeEnd = close.index + close[0].length;
	if (depth === 1) return { end: closeEnd, start: close.index };

	return findIslandClose(source, closeEnd, depth - 1);
};

/* Where the `{/snippet}` closing a snippet whose body starts at `from` is,
 * counting snippets declared inside it; -1 when there is none. */
const findSnippetClose = (
	children: string,
	from: number,
	depth = 1
): number => {
	const closeAt = children.indexOf(SNIPPET_CLOSE, from);
	if (closeAt < 0) return -1;
	SNIPPET_OPEN_RE.lastIndex = from;
	const inner = SNIPPET_OPEN_RE.exec(children);
	if (inner && inner.index < closeAt)
		return findSnippetClose(
			children,
			inner.index + inner[0].length,
			depth + 1
		);
	if (depth === 1) return closeAt;

	return findSnippetClose(
		children,
		closeAt + SNIPPET_CLOSE.length,
		depth - 1
	);
};

type IslandSnippet = { body: string; name: string };

/* Where an island nested in `children` before `before` ends, when one is:
 * the snippets inside it are its own, not the outer island's. */
const nestedIslandEnd = (children: string, from: number, before: number) => {
	ISLAND_OPEN_RE.lastIndex = from;
	const open = ISLAND_OPEN_RE.exec(children);
	if (!open || open.index >= before) return null;
	const tag = readIslandTag(children, open.index);
	if (!tag) return null;
	if (tag.selfClosing) return tag.end;

	return findIslandClose(children, tag.end)?.end ?? null;
};

/* The next snippet the island itself declares, at or after `from`. */
const nextOwnSnippet = (
	children: string,
	from: number
): RegExpExecArray | null => {
	SNIPPET_OPEN_RE.lastIndex = from;
	const open = SNIPPET_OPEN_RE.exec(children);
	if (!open) return null;
	const skipTo = nestedIslandEnd(children, from, open.index);

	return skipTo === null ? open : nextOwnSnippet(children, skipTo);
};

/* The snippets an island's children declare, by name: each becomes that
 * slot's content. Anything outside a snippet (nested islands included) is
 * the `default` slot. */
const readIslandSnippets = (children: string) => {
	const slots: IslandSnippet[] = [];
	let rest = '';
	let position = 0;
	for (;;) {
		const open = nextOwnSnippet(children, position);
		const bodyStart = open ? open.index + open[0].length : 0;
		const closeAt = open ? findSnippetClose(children, bodyStart) : -1;
		if (!open || closeAt < 0) break;
		rest += children.slice(position, open.index);
		slots.push({
			body: children.slice(bodyStart, closeAt),
			name: open[1] ?? 'default'
		});
		position = closeAt + SNIPPET_CLOSE.length;
	}
	rest += children.slice(position);
	if (rest.trim() !== '') slots.push({ body: rest, name: 'default' });

	return slots;
};

type LoweringState = {
	islandIndex: number;
	/** Lowers the islands in a slot's body, the same way. */
	lowerBody: (markup: string) => string;
	mode: 'server' | 'client';
};

/* `noscriptSlots` as written on the `<Island>`: `true` for the bare
 * attribute, the expression for `noscriptSlots={…}`, null without it. */
const readNoscriptSlots = (attributeString: string) => {
	const given = extractIslandAttribute(attributeString, 'noscriptSlots');
	if (given.found) return given.expression;

	return /(?:^|\s)noscriptSlots(?=\s|\/|>|$)(?!\s*=)/.test(attributeString)
		? 'true'
		: null;
};

/* The `noscriptSlots` copy (core/islandNoscript.ts), server only: the
 * island's markup cut at its slots, each slot's body rendered between the
 * pieces in the page's own render, so context reaches it as it reaches
 * the content after the island. Everything is inside the `<noscript>`,
 * which the relocation script removes before the page hydrates, so its
 * blocks' hydration markers go with it; an island not asking for a copy
 * at render time gets an empty one. The bodies are lowered a second time
 * with the same island indices, so islands after this one keep the slot
 * ids the client template gives them. */
const lowerNoscriptCopy = (
	keyName: string,
	noscript: string,
	slots: IslandSnippet[],
	state: LoweringState,
	bodiesStart: number
) => {
	state.islandIndex = bodiesStart;
	const branches = slots
		.map(({ body, name }, index) => {
			const opener = index === 0 ? '{#if' : '{:else if';

			return `${opener} __absolutePiece.slot === ${JSON.stringify(name)}}${state.lowerBody(body)}`;
		})
		.join('');
	const names = JSON.stringify(slots.map(({ name }) => name));

	return `<noscript data-absolute-slot-noscript={${keyName}}>{#each await __absoluteIslandNoscriptParts(${keyName}, ${names}, ${noscript}) as __absolutePiece}{@html __absolutePiece.html}${branches}{/if}{/each}</noscript>`;
};

/* `defer` as written on the `<Island>`: the bare attribute, or
 * `defer={true}` / `defer="true"`. Read at compile time, since a deferred
 * island is written differently on both sides. */
const DEFER_ATTRIBUTE = /(?:^|\s)defer(?=[\s/>]|$)/;
const isDeferred = (attributeString: string) => {
	if (DEFER_ATTRIBUTE.test(attributeString)) return true;
	const given = extractIslandAttribute(attributeString, 'defer');

	return given.found && /^(?:true|"true")$/.test(given.expression);
};

/* A deferred island (core/deferredIslands.ts): the server writes a
 * placeholder holding the `fallback` snippet's content, the island's
 * signed token and the script that fetches it; the browser's template is
 * the same empty slot as any island's, so hydration leaves the
 * placeholder, and whatever arrives in it, where it is. A mounting render
 * (no server markup) gets an ordinary island marker, rendered in the
 * browser. */
const lowerDeferredIsland = (
	slotId: string,
	island: string,
	props: string,
	children: string | null,
	state: LoweringState,
	keyName: string
) => {
	const snippets = children === null ? [] : readIslandSnippets(children);
	const slots = snippets.filter(({ name }) => name !== 'fallback');
	const fallback = snippets.find(({ name }) => name === 'fallback');
	if (state.mode === 'client') {
		const slot = `<div data-absolute-island-slot="${slotId}" style="display: contents" use:__absoluteIslandSlot={{ props: ${props}, resolve: () => __absoluteDeferredIslandMarker(${island}) }}></div>`;

		// The same one-item `{#each}` as the server's, so the hydration
		// markers on both sides match.
		return slots.length === 0
			? slot
			: `{#each [0] as ${keyName}}${slot}{/each}`;
	}
	const fallbackBody = fallback ? state.lowerBody(fallback.body) : '';
	if (slots.length === 0)
		return `<div data-absolute-island-slot="${slotId}" style="display: contents">{@html __absoluteDeferredIslandStart(${island})}${fallbackBody}{@html __absoluteDeferredIslandEnd()}</div>`;

	/* Slot content waits in the placeholder, after the fallback, for the
	 * loader to move into the island once it arrives. It is inside the
	 * slot element, which the client template leaves empty, so hydration
	 * leaves it alone. */
	const sources = slots
		.map(
			({ body, name }) =>
				`<div data-absolute-slot-source={${keyName}} data-absolute-slot-name=${JSON.stringify(name)}>${state.lowerBody(body)}</div>`
		)
		.join('');

	return `{#each [__absoluteNextIslandSlotKey()] as ${keyName}}<div data-absolute-island-slot="${slotId}" style="display: contents">{@html __absoluteDeferredIslandStart(${island}, ${keyName})}${fallbackBody}${sources}{@html __absoluteDeferredIslandEnd(true)}</div>{/each}`;
};

/* `await` on the server, nothing on the client — which is the difference
 * between an island that hydrates once and one that hydrates twice.
 *
 * The server resolver renders the island (`renderIslandMarkup`) and is
 * async; the browser resolver reads the markup snapshot the page index
 * captured and is synchronous. Awaiting it anyway made the `{@html}` block
 * resolve AFTER hydration, so Svelte wrote the slot's markup afresh over
 * an island the islands runtime had already hydrated: the runtime then
 * hydrated the new copy as well, and the first instance was left running
 * on detached nodes — two island instances, two disposers, one element.
 *
 * Synchronous on the client, the block has its content while hydrating, so
 * Svelte hydrates the markup that is already there instead of replacing
 * it.
 *
 * Slots (docs/ISLAND_SLOTS_PLAN.md): an `<Island>` with children declares
 * its slots as snippets. On the server each snippet's body is rendered in
 * the page's own render — so `setContext` above the island reaches it —
 * right after the island, one wrapper per slot, followed by the script
 * that moves it into the island's slots as the page loads
 * (core/islandSlotSources.ts), as on React and Vue pages. The client
 * template has neither: slot content is not hydrated. Both wrap the island
 * in a one-item `{#each}`: on the server it draws a key per render (an
 * island inside an `{#each}` renders many times from one occurrence), and
 * in the browser it is empty, so the hydration markers on both sides
 * match once the script has removed the wrappers. */
const lowerIsland = (
	attributeString: string,
	children: string | null,
	state: LoweringState
) => {
	const framework = extractIslandAttribute(attributeString, 'framework');
	const component = extractIslandAttribute(attributeString, 'component');
	if (!framework.found || !component.found) return null;

	const hydrate = extractIslandAttribute(attributeString, 'hydrate');
	const persist = extractIslandAttribute(attributeString, 'persist');
	const props = extractIslandAttribute(attributeString, 'props');
	const noscript = readNoscriptSlots(attributeString);
	const index = state.islandIndex;
	const slotId = `absolute-svelte-island-${index.toString(BASE_36_RADIX)}`;
	state.islandIndex += 1;
	const slots = children === null ? [] : readIslandSnippets(children);
	const keyName = `__absoluteSlotKey${index.toString(BASE_36_RADIX)}`;
	const keyArgument =
		slots.length > 0 && state.mode === 'server'
			? `, ${keyName}${noscript === null ? '' : `, ${noscript}`}`
			: '';

	const persistField = persist.found
		? `persist: ${persist.expression}, `
		: '';
	const islandObject = `{ component: ${component.expression}, framework: ${framework.expression}, hydrate: ${
		hydrate.found ? hydrate.expression : JSON.stringify('load')
	}, ${persistField}props: ${props.found ? props.expression : '{}'} }`;
	if (isDeferred(attributeString))
		return lowerDeferredIsland(
			slotId,
			islandObject,
			props.found ? props.expression : '{}',
			children,
			state,
			keyName
		);
	const call = `__absoluteResolveIslandHtml(${JSON.stringify(
		slotId
	)}, ${islandObject}${keyArgument})`;
	const resolveExpression = state.mode === 'server' ? `await ${call}` : call;

	const island =
		state.mode === 'server'
			? `<div data-absolute-island-slot="${slotId}" style="display: contents">{@html ${resolveExpression}}</div>`
			: /* No children in the client template, so Svelte hydration
				 * leaves the markup already in the slot exactly where it is.
				 * The action fills the slot only when it is empty, which is
				 * every mounting render.
				 *
				 * An `{#if}` around the `{@html}` was tried instead and is
				 * worse than either: the block's hydration anchors make Svelte
				 * remove the nodes between them, so the island disappears from
				 * a hydrating page altogether.
				 *
				 * The island's props go in the action's parameter, so the
				 * action hears when the page's props change them. */
				`<div data-absolute-island-slot="${slotId}" style="display: contents" use:__absoluteIslandSlot={{ props: ${props.found ? props.expression : '{}'}, resolve: () => ${resolveExpression} }}></div>`;
	if (slots.length === 0) return island;

	if (state.mode === 'client')
		return `{#each [0] as ${keyName}}${island}{/each}`;

	const bodiesStart = state.islandIndex;
	const sources = slots
		.map(
			({ body, name }) =>
				`<div data-absolute-slot-source={${keyName}} data-absolute-slot-name=${JSON.stringify(name)}>${state.lowerBody(body)}</div>`
		)
		.join('');

	const copy =
		noscript === null
			? ''
			: lowerNoscriptCopy(keyName, noscript, slots, state, bodiesStart);

	return `{#each [__absoluteNextIslandSlotKey()] as ${keyName}}${island}${sources}${copy}{@html __absoluteIslandSlotScript(${keyName})}{/each}`;
};

/* The island at `open` in `markup`, lowered, and where it ends; the
 * source as it was when it is not an island that can be lowered. */
const lowerIslandAt = (markup: string, open: number, state: LoweringState) => {
	const tag = readIslandTag(markup, open);
	if (!tag) return null;
	const close = tag.selfClosing ? null : findIslandClose(markup, tag.end);
	const end = close ? close.end : tag.end;
	const children = close ? markup.slice(tag.end, close.start) : null;
	const lowered =
		tag.selfClosing || close
			? lowerIsland(tag.attributes, children, state)
			: null;

	return { end, text: lowered ?? markup.slice(open, end) };
};

const lowerMarkup = (markup: string, state: LoweringState) => {
	let output = '';
	let position = 0;
	for (;;) {
		ISLAND_OPEN_RE.lastIndex = position;
		const open = ISLAND_OPEN_RE.exec(markup);
		const island = open ? lowerIslandAt(markup, open.index, state) : null;
		if (!open || !island) break;
		output += markup.slice(position, open.index) + island.text;
		position = island.end;
	}

	return output + markup.slice(position);
};

export const lowerSvelteIslandSyntax = (
	source: string,
	mode: 'server' | 'client' = 'server'
) => {
	if (!source.includes('<Island')) {
		return { code: source, transformed: false };
	}

	const state: LoweringState = {
		islandIndex: 0,
		mode,
		lowerBody: (markup) => lowerMarkup(markup, state)
	};
	const transformedMarkup = lowerMarkup(source, state);

	const importLine =
		'import { resolveIslandHtml as __absoluteResolveIslandHtml, absoluteIslandSlot as __absoluteIslandSlot, nextIslandSlotKey as __absoluteNextIslandSlotKey, islandSlotScript as __absoluteIslandSlotScript, islandNoscriptParts as __absoluteIslandNoscriptParts, deferredIslandStart as __absoluteDeferredIslandStart, deferredIslandEnd as __absoluteDeferredIslandEnd, deferredIslandMarker as __absoluteDeferredIslandMarker } from "@absolutejs/absolute/svelte";';

	if (transformedMarkup.includes('<script')) {
		return {
			code: transformedMarkup.replace(
				/<script(\s[^>]*)?>/,
				(match) => `${match}\n${importLine}\n`
			),
			transformed: true
		};
	}

	return {
		code: `<script lang="ts">\n${importLine}\n</script>\n${transformedMarkup}`,
		transformed: true
	};
};
