import type { RuntimeIslandRenderProps } from '../../types/island';
import { serializeIslandAttributes } from './islandMarkupAttributes';
import { fillIslandSlots, ISLAND_SLOT_TAG } from './islandSlots';

/* `<absolute-island>` elements in finished HTML — an HTML page's source,
 * an Angular page's render — turned into island markup, with their slot
 * content (docs/ISLAND_SLOTS_PLAN.md).
 *
 * Inside the element, each `<absolute-slot name="…">` child holds that
 * slot's content, written in the page: the same element the island's
 * component renders, empty, to say where it goes.
 *
 *   <absolute-island framework="svelte" component="Tabs">
 *     <absolute-slot name="first"><article>…</article></absolute-slot>
 *   </absolute-island>
 *
 * The content can hold islands of its own, with slots of their own, so
 * the elements are matched by nesting, not by the first closing tag a
 * lazy pattern reaches: that cut an outer island short at its inner
 * island's end. */

type IslandElementOptions = {
	/** Tag names that open an island (`island` too, on HTML pages). */
	islandTags: readonly string[];
	/** The island an element's attribute string describes, or null to
	 *  leave the element as it is. */
	parse: (attributes: string) => RuntimeIslandRenderProps | null;
	/** The island's marker attributes and its server render
	 *  (`renderIslandResult`). Apart, so slot content the island does not
	 *  render yet goes inside the marker element, where the runtime looks
	 *  for it, rather than after it. */
	render: (
		props: RuntimeIslandRenderProps
	) => Promise<{ attributes: Record<string, string>; html: string }>;
};

type Token = {
	attributes: string;
	closing: boolean;
	end: number;
	name: string;
	selfClosing: boolean;
	start: number;
};

type Element = {
	attributes: string;
	end: number;
	inner: string;
	start: number;
};

const tokenPattern = (names: readonly string[]) =>
	new RegExp(`<(\\/?)(${names.join('|')})\\b([^>]*?)(\\/?)>`, 'gi');

const tokensOf = (html: string, names: readonly string[]) =>
	Array.from(html.matchAll(tokenPattern(names)), (match): Token => {
		const [
			text,
			closing = '',
			name = '',
			attributes = '',
			selfClosing = ''
		] = match;

		return {
			attributes,
			closing: closing === '/',
			end: match.index + text.length,
			name: name.toLowerCase(),
			selfClosing: selfClosing === '/',
			start: match.index
		};
	});

/* The outermost elements named `wanted` in `html`, with what is between
 * their tags. Elements named in `nesting` count towards depth, so an
 * element of one kind inside another is not taken for a top-level one. */
const elementOf = (open: Token, close: Token, html: string): Element => ({
	attributes: open.attributes,
	end: close.end,
	inner: open.selfClosing ? '' : html.slice(open.end, close.start),
	start: open.start
});

/* One token's effect on the walk: an element opened, closed (and, at the
 * top, taken when it is a wanted one), or complete in one tag. */
const step = (
	token: Token,
	stack: Token[],
	keep: (open: Token, close: Token) => void
) => {
	if (token.selfClosing) {
		if (stack.length === 0) keep(token, token);

		return;
	}
	if (!token.closing) {
		stack.push(token);

		return;
	}
	const open = stack.pop();
	if (open && stack.length === 0) keep(open, token);
};

/* The outermost elements named `wanted` in `html`, with what is between
 * their tags. Elements named in `nesting` count towards depth, so an
 * element of one kind inside another is not taken for a top-level one. */
const outermost = (
	html: string,
	wanted: readonly string[],
	nesting: readonly string[]
) => {
	const elements: Element[] = [];
	const stack: Token[] = [];
	const keep = (open: Token, close: Token) => {
		if (wanted.includes(open.name))
			elements.push(elementOf(open, close, html));
	};
	tokensOf(html, nesting).forEach((token) => step(token, stack, keep));

	return elements;
};

/** The outermost `<absolute-island>` elements (by `islandTags`) in
 *  `html`: attributes, content, and where each starts and ends. */
export const outermostIslandElements = (
	html: string,
	islandTags: readonly string[]
) => outermost(html, islandTags, [...islandTags, ISLAND_SLOT_TAG]);

const NAME_ATTRIBUTE = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

/** The slot content an island element's children declare, by name. */
export const islandSlotChildren = (
	inner: string,
	islandTags: readonly string[]
) => {
	const slots: Record<string, string> = {};
	for (const slot of outermost(
		inner,
		[ISLAND_SLOT_TAG],
		[...islandTags, ISLAND_SLOT_TAG]
	)) {
		const match = NAME_ATTRIBUTE.exec(slot.attributes);
		const name = match?.[1] ?? match?.[2] ?? 'default';
		slots[name] = slot.inner;
	}

	return slots;
};

/** `html` with every `<absolute-island>` element (by `options.islandTags`)
 *  replaced by its island's markup, each slot's content placed in it, and
 *  islands inside that content lowered the same way. */
export const lowerIslandElements = async (
	html: string,
	options: IslandElementOptions
): Promise<string> => {
	const elements = outermost(html, options.islandTags, [
		...options.islandTags,
		ISLAND_SLOT_TAG
	]);
	if (elements.length === 0) return html;

	const lowered = await Promise.all(
		elements.map(async (element) => {
			const props = options.parse(element.attributes);
			if (!props) return html.slice(element.start, element.end);
			const declared = islandSlotChildren(
				element.inner,
				options.islandTags
			);
			const slots = Object.fromEntries(
				await Promise.all(
					Object.entries(declared).map(
						async ([name, content]) =>
							[
								name,
								await lowerIslandElements(content, options)
							] as const
					)
				)
			);
			const { attributes, html: inner } = await options.render(props);
			const filled =
				Object.keys(slots).length > 0
					? fillIslandSlots(inner, slots)
					: inner;

			return `<div ${serializeIslandAttributes(attributes)}>${filled}</div>`;
		})
	);

	let result = '';
	let last = 0;
	elements.forEach((element, index) => {
		result += html.slice(last, element.start) + (lowered[index] ?? '');
		last = element.end;
	});

	return result + html.slice(last);
};

/** An island element's children without its `<absolute-slot>` children:
 *  what a deferred island shows until it arrives (its fallback). */
export const withoutIslandSlotChildren = (
	inner: string,
	islandTags: readonly string[]
) => {
	let result = '';
	let last = 0;
	outermost(
		inner,
		[ISLAND_SLOT_TAG],
		[...islandTags, ISLAND_SLOT_TAG]
	).forEach((slot) => {
		result += inner.slice(last, slot.start);
		last = slot.end;
	});

	return result + inner.slice(last);
};
