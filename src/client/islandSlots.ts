import {
	ISLAND_SLOT_TAG,
	ISLAND_SLOT_TEMPLATE_ATTRIBUTE
} from '../core/islandSlots';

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

const lifted = new WeakMap<Element, SlotContent>();

const islandOf = (slot: Element) => slot.closest('[data-island="true"]');

/* The island's own slots: not those of an island nested in a slot's
 * content. */
const slotsOf = (island: Element) =>
	Array.from(island.querySelectorAll(ISLAND_SLOT_TAG)).filter(
		(slot) => islandOf(slot) === island
	);

const nameOf = (slot: Element) => slot.getAttribute('name') ?? 'default';

/* Content for slots the island did not render on the server. */
const templatesOf = (island: Element) =>
	Array.from(island.children).filter(
		(child): child is HTMLTemplateElement =>
			child instanceof HTMLTemplateElement &&
			child.hasAttribute(ISLAND_SLOT_TEMPLATE_ATTRIBUTE)
	);

export const hasIslandSlots = (island: Element) =>
	slotsOf(island).length > 0 || templatesOf(island).length > 0;

const fill = (slot: Element, content: SlotContent | undefined) => {
	const nodes = content?.get(nameOf(slot));
	if (!nodes || slot.childNodes.length > 0) return;
	slot.append(...nodes);
};

/** Runs `hydrate` with the island's slot content lifted out, then puts it
 *  back. `hydrate` must finish synchronously. */
export const hydrateAroundIslandSlots = <Result>(
	island: Element,
	hydrate: () => Result
) => {
	const slots = slotsOf(island);
	const templates = templatesOf(island);
	if (slots.length === 0 && templates.length === 0) return hydrate();
	const content: SlotContent = lifted.get(island) ?? new Map();
	for (const slot of slots) {
		content.set(nameOf(slot), Array.from(slot.childNodes));
		slot.replaceChildren();
	}
	for (const template of templates) {
		const name =
			template.getAttribute(ISLAND_SLOT_TEMPLATE_ATTRIBUTE) ?? 'default';
		content.set(
			name,
			Array.from(document.importNode(template.content, true).childNodes)
		);
		template.remove();
	}
	lifted.set(island, content);
	try {
		return hydrate();
	} finally {
		for (const slot of slotsOf(island)) fill(slot, content);
	}
};

const defineSlotElement = () => {
	if (typeof customElements === 'undefined') return;
	if (customElements.get(ISLAND_SLOT_TAG)) return;
	customElements.define(
		ISLAND_SLOT_TAG,
		class extends HTMLElement {
			connectedCallback() {
				const island = islandOf(this);
				if (island) fill(this, lifted.get(island));
			}
		}
	);
};

defineSlotElement();
