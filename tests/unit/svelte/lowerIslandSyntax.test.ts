import { describe, expect, test } from 'bun:test';
import { lowerSvelteIslandSyntax } from '../../../src/svelte/lowerIslandSyntax';

/* `<Island>` in a Svelte page, lowered at compile time: self-closing as it
 * always was, and with snippets for its slots (docs/ISLAND_SLOTS_PLAN.md). */

const markupOf = (source: string, mode: 'server' | 'client') =>
	lowerSvelteIslandSyntax(source, mode).code.replace(
		/^<script lang="ts">[\s\S]*?<\/script>\n/,
		''
	);

describe('a self-closing island', () => {
	test('is lowered as before, on the server and in the browser', () => {
		const source =
			'<Island framework="react" component="Counter" props={{ start: 1 }} />';

		expect(markupOf(source, 'server')).toBe(
			'<div data-absolute-island-slot="absolute-svelte-island-0" style="display: contents">{@html await __absoluteResolveIslandHtml("absolute-svelte-island-0", { component: "Counter", framework: "react", hydrate: "load", props: { start: 1 } })}</div>'
		);
		expect(markupOf(source, 'client')).toBe(
			'<div data-absolute-island-slot="absolute-svelte-island-0" style="display: contents" use:__absoluteIslandSlot={{ props: { start: 1 }, resolve: () => __absoluteResolveIslandHtml("absolute-svelte-island-0", { component: "Counter", framework: "react", hydrate: "load", props: { start: 1 } }) }}></div>'
		);
	});

	test('a `>` inside an expression does not end the tag', () => {
		const server = markupOf(
			'<Island framework="react" component="Counter" props={{ big: a > b }} /><p>after</p>',
			'server'
		);

		expect(server).toContain('props: { big: a > b }');
		expect(server).toEndWith('</div><p>after</p>');
	});
});

describe('an island with slots', () => {
	const SOURCE = `<Island framework="svelte" component="Tabs">
	{#snippet first()}<article>{title}<Island framework="react" component="Counter" /></article>{/snippet}
	{#snippet second()}<p>SECOND</p>{/snippet}
</Island>
<p>after</p>`;

	test('renders each snippet after the island on the server, with the script, keyed per render', () => {
		const server = markupOf(SOURCE, 'server');

		expect(server).toStartWith(
			'{#each [__absoluteNextIslandSlotKey()] as __absoluteSlotKey0}<div data-absolute-island-slot="absolute-svelte-island-0" style="display: contents">{@html await __absoluteResolveIslandHtml("absolute-svelte-island-0", { component: "Tabs", framework: "svelte", hydrate: "load", props: {} }, __absoluteSlotKey0)}</div>'
		);
		expect(server).toContain(
			'<div data-absolute-slot-source={__absoluteSlotKey0} data-absolute-slot-name="first"><article>{title}'
		);
		expect(server).toContain(
			'<div data-absolute-slot-source={__absoluteSlotKey0} data-absolute-slot-name="second"><p>SECOND</p></div>'
		);
		expect(server).toContain(
			'{@html __absoluteIslandSlotScript(__absoluteSlotKey0)}{/each}\n<p>after</p>'
		);
		// The island inside the first snippet is lowered too.
		expect(server).toContain('absolute-svelte-island-1');
		expect(server).not.toContain('<Island');
	});

	test('the browser keeps only the island, in the same one-item block', () => {
		expect(markupOf(SOURCE, 'client')).toBe(
			'{#each [0] as __absoluteSlotKey0}<div data-absolute-island-slot="absolute-svelte-island-0" style="display: contents" use:__absoluteIslandSlot={{ props: {}, resolve: () => __absoluteResolveIslandHtml("absolute-svelte-island-0", { component: "Tabs", framework: "svelte", hydrate: "load", props: {} }) }}></div>{/each}\n<p>after</p>'
		);
	});

	test('content outside any snippet is the default slot; islands with children nest', () => {
		const server = markupOf(
			'<Island framework="svelte" component="Outer"><p>plain</p><Island framework="svelte" component="Inner">{#snippet x()}X{/snippet}</Island></Island>',
			'server'
		);

		expect(server).toContain(
			'data-absolute-slot-name="default"><p>plain</p>{#each'
		);
		expect(server).toContain('data-absolute-slot-name="x">X</div>');
		expect(server.match(/\{#each/g)).toHaveLength(2);
		expect(server.match(/\{\/each\}/g)).toHaveLength(2);
	});
});

describe('an island with noscriptSlots', () => {
	const SOURCE = `<Island framework="svelte" component="Tabs" noscriptSlots>
	{#snippet first()}<p>{title}<Island framework="react" component="Counter" /></p>{/snippet}
	{#snippet second()}<p>SECOND</p>{/snippet}
</Island>
<Island framework="react" component="After" />`;

	test('renders the copy on the server, the slots’ content between the island’s pieces', () => {
		const server = markupOf(SOURCE, 'server');

		expect(server).toContain(
			'"absolute-svelte-island-0", { component: "Tabs", framework: "svelte", hydrate: "load", props: {} }, __absoluteSlotKey0, true)'
		);
		expect(server).toContain(
			'<noscript data-absolute-slot-noscript={__absoluteSlotKey0}>{#each await __absoluteIslandNoscriptParts(__absoluteSlotKey0, ["first","second"], true) as __absolutePiece}{@html __absolutePiece.html}{#if __absolutePiece.slot === "first"}<p>{title}'
		);
		expect(server).toContain(
			'{:else if __absolutePiece.slot === "second"}<p>SECOND</p>{/if}{/each}</noscript>{@html __absoluteIslandSlotScript(__absoluteSlotKey0)}{/each}'
		);
		// The copy's island has the index the content's island has, so the
		// island after keeps its own.
		expect(server.match(/absolute-svelte-island-1"/g)).toHaveLength(4);
		expect(server).toContain('"absolute-svelte-island-2"');
		expect(server).not.toContain('absolute-svelte-island-3');
	});

	test('takes an expression, and the browser has no copy', () => {
		const server = markupOf(
			'<Island framework="svelte" component="Tabs" noscriptSlots={wanted}>{#snippet a()}A{/snippet}</Island>',
			'server'
		);

		expect(server).toContain('__absoluteSlotKey0, wanted)');
		expect(server).toContain('["a"], wanted)');
		expect(markupOf(SOURCE, 'client')).not.toContain('noscript');
	});

	test('is not read from another attribute’s name', () => {
		expect(
			markupOf(
				'<Island framework="svelte" component="Tabs" noscriptSlotsOff>{#snippet a()}A{/snippet}</Island>',
				'server'
			)
		).not.toContain('noscript');
	});
});
