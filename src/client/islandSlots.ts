import {
	ISLAND_SLOT_TAG,
	ISLAND_SLOT_TEMPLATE_ATTRIBUTE
} from '../core/islandSlots';
import { ISLAND_SLOT_HELD_ATTRIBUTE } from '../core/islandSlotSources';

/* Server-rendered children for islands, in the browser (prototype; the
 * server half is core/islandSlots.ts).
 *
 * An island's component rendered each `<absolute-slot>` empty, and the
 * server filled it. A framework hydrating the island would find content it
 * did not render: React and Vue call that a mismatch and Vue removes it. So
 * the content is lifted out just before the island hydrates and put back
 * just after, in one synchronous step (the hydrators hydrate synchronously
 * when an island has slots), so the browser never paints the gap.
 *
 * The content is kept here, by island and slot name, for as long as the
 * island lives. `absolute-slot` is a custom element: when the island's own
 * code throws its slot element away and makes a new one (a tab rendered
 * conditionally), the new one takes the content back as it connects. That
 * is what makes this the same for every framework. */

type SlotContent = Map<string, Node[]>;

/* On `globalThis`, not in the module: a page can carry several copies of
 * this module (the islands bootstrap, a page's own bundle, an Angular
 * island's chunk), and the copy that defines `absolute-slot` must find
 * the content that another copy lifted. A module-level map gave the
 * custom element an empty store whenever the page hydrated too. */
const STORE_KEY = Symbol.for('absolutejs.islandSlotContent');

const contentStore = () => {
	const existing: unknown = Reflect.get(globalThis, STORE_KEY);
	if (existing instanceof WeakMap) return existing;
	const created = new WeakMap<Element, SlotContent>();
	Reflect.set(globalThis, STORE_KEY, created);

	return created;
};

const isSlotContent = (value: unknown): value is SlotContent =>
	value instanceof Map;

const liftedContent = (island: Element) => {
	const content: unknown = contentStore().get(island);

	return isSlotContent(content) ? content : undefined;
};

const keepContent = (island: Element, content: SlotContent) => {
	contentStore().set(island, content);
};

const islandOf = (slot: Element) => slot.closest('[data-island="true"]');

/* The island's own slots: not those of an island nested in a slot's
 * content. */
const slotsOf = (island: Element) =>
	Array.from(island.querySelectorAll(ISLAND_SLOT_TAG)).filter(
		(slot) => islandOf(slot) === island
	);

const nameOf = (slot: Element) => slot.getAttribute('name') ?? 'default';

/* Content for slots the island did not render: a template (other hosts'
 * server render, core/islandSlots.ts) or a hidden holder (a React page's
 * own render, core/islandSlotSources.ts). Its name, what it holds for a
 * refresh to compare with, and its nodes to keep: a template's copied,
 * since its content is outside the document, a holder's moved. */
type Stored = {
	element: Element;
	name: string;
	nodes: () => Node[];
	wanted: Node;
};

const storedTemplate = (template: HTMLTemplateElement) => {
	const stored: Stored = {
		element: template,
		name:
			template.getAttribute(ISLAND_SLOT_TEMPLATE_ATTRIBUTE) ?? 'default',
		wanted: template.content,
		nodes: () =>
			Array.from(document.importNode(template.content, true).childNodes)
	};

	return stored;
};

const storedHolder = (holder: Element) => {
	const stored: Stored = {
		element: holder,
		name: holder.getAttribute(ISLAND_SLOT_HELD_ATTRIBUTE) ?? 'default',
		wanted: holder,
		nodes: () => Array.from(holder.childNodes)
	};

	return stored;
};

const storedOf = (island: Element) =>
	Array.from(island.children).flatMap((child) => {
		if (
			child instanceof HTMLTemplateElement &&
			child.hasAttribute(ISLAND_SLOT_TEMPLATE_ATTRIBUTE)
		)
			return [storedTemplate(child)];

		return child.hasAttribute(ISLAND_SLOT_HELD_ATTRIBUTE)
			? [storedHolder(child)]
			: [];
	});

export const hasIslandSlots = (island: Element) =>
	slotsOf(island).length > 0 || storedOf(island).length > 0;

const fill = (slot: Element, content: SlotContent | undefined) => {
	const nodes = content?.get(nameOf(slot));
	if (!nodes || slot.childNodes.length > 0) return;
	slot.append(...nodes);
};

/* What the server sent for each of `island`'s slots, in a document that
 * has not been through hydration: filled slot elements, and templates or
 * holders for slots it did not render. */
const wantedSlotsOf = (island: Element) => {
	const wanted = new Map<string, Node>();
	for (const slot of slotsOf(island)) wanted.set(nameOf(slot), slot);
	for (const stored of storedOf(island))
		wanted.set(stored.name, stored.wanted);

	return wanted;
};

const heldIn = (content: SlotContent, name: string) => {
	const holder = document.createElement('div');
	holder.append(...(content.get(name) ?? []));

	return holder;
};

/** A refresh (morph.ts) leaves an island's own markup to its framework,
 *  but its slot content is the server's: each slot is made to match what
 *  `next` (the same island in the new document) has for it. A slot on
 *  screen is changed in place; one the island is not rendering now (a
 *  hidden tab) is changed where it is held, and shows changed when the
 *  island renders it again. */
export const morphIslandSlots = (
	island: Element,
	next: Element,
	morphChildren: (parent: Node, wanted: Node) => void
) => {
	const content = liftedContent(island);
	if (!content) return;
	for (const [name, wanted] of wantedSlotsOf(next)) {
		// On screen, or held in a stand-in parent while it is not.
		const parent =
			slotsOf(island).find((slot) => nameOf(slot) === name) ??
			heldIn(content, name);
		morphChildren(parent, wanted);
		content.set(name, Array.from(parent.childNodes));
	}
};

/* Defined when the module loads and again (a no-op once defined) when
 * content is first lifted, in case the module loaded where no DOM was yet. */
const defineSlotElement = () => {
	if (typeof customElements === 'undefined') return;
	if (customElements.get(ISLAND_SLOT_TAG)) return;
	customElements.define(
		ISLAND_SLOT_TAG,
		class extends HTMLElement {
			static observedAttributes = ['name'];

			connectedCallback() {
				const island = islandOf(this);
				if (island) fill(this, liftedContent(island));
			}

			/* A framework that keeps the element and changes its name (two
			 * slots swapped in one place: React reuses an element of the
			 * same tag, Vue does with `v-if`/`v-else`) leaves the old
			 * slot's content showing. Put it back under its own name and
			 * take this name's. */
			attributeChangedCallback(
				_attribute: string,
				previous: string | null,
				current: string | null
			) {
				if (previous === current || !this.isConnected) return;
				const island = islandOf(this);
				const content = island ? liftedContent(island) : undefined;
				if (!content) return;
				content.set(previous ?? 'default', Array.from(this.childNodes));
				this.replaceChildren();
				fill(this, content);
			}
		}
	);
};

defineSlotElement();

/** Runs `hydrate` with the island's slot content lifted out, then puts it
 *  back. `hydrate` must finish synchronously. */
export const hydrateAroundIslandSlots = <Result>(
	island: Element,
	hydrate: () => Result
) => {
	liftIslandSlots(island);
	try {
		return hydrate();
	} finally {
		restoreIslandSlots(island);
	}
};

/** Takes the island's slot content out of the document and keeps it, so
 *  its framework finds the empty slot elements it rendered. Run right
 *  before the framework takes over the island's markup, in the same task. */
export const liftIslandSlots = (island: Element) => {
	defineSlotElement();
	const slots = slotsOf(island);
	const stored = storedOf(island);
	if (slots.length === 0 && stored.length === 0) return;
	const content: SlotContent = liftedContent(island) ?? new Map();
	for (const slot of slots) {
		content.set(nameOf(slot), Array.from(slot.childNodes));
		slot.replaceChildren();
	}
	for (const { element, name, nodes } of stored) {
		content.set(name, nodes());
		element.remove();
	}
	keepContent(island, content);
};

/** Puts kept content into every empty slot element the island now has. */
export const restoreIslandSlots = (island: Element) => {
	const content = liftedContent(island);
	if (!content) return;
	for (const slot of slotsOf(island)) fill(slot, content);
};
