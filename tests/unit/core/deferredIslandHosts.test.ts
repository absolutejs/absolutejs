import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { lowerAngularServerIslands } from '../../../src/angular/lowerServerIslands';
import { setCurrentIslandRegistry } from '../../../src/core/currentIslandRegistry';
import { handleDeferredIslandsRequest } from '../../../src/core/deferredIslandEndpoint';
import { verifyDeferredIsland } from '../../../src/core/deferredIslands';
import { getIslandStyleManifestKey } from '../../../src/core/islandManifest';
import { lowerSvelteIslandSyntax } from '../../../src/svelte/lowerIslandSyntax';
import { Island } from '../../../src/vue/Island';
import { clearingSetupStateOnFailure } from '../../../src/vue/clearLeakedSetupState';

/* Deferred islands on Svelte, Vue and Angular pages
 * (docs/DEFERRED_ISLANDS_PLAN.md): each host writes the signed placeholder
 * around its fallback, and the browser fetches the island. */

const Greeting = () => null;

beforeAll(() => {
	setCurrentIslandRegistry({ react: { Greeting } } as never);
});
afterAll(() => {
	setCurrentIslandRegistry(undefined);
});

const TOKEN = /data-absolute-defer-token="([^"]+)"/;

const tokenOf = (html: string) => {
	const [, token = ''] = TOKEN.exec(html) ?? [];

	return token;
};

const markupOf = (source: string, mode: 'server' | 'client') =>
	lowerSvelteIslandSyntax(source, mode).code.replace(
		/^<script lang="ts">[\s\S]*?<\/script>\n/,
		''
	);

describe('a deferred Svelte island', () => {
	const SOURCE = `<Island framework="react" component="Greeting" props={{ name }} defer>
	{#snippet fallback()}<p>Loading…</p>{/snippet}
</Island>`;

	test('the server writes the placeholder around the fallback snippet', () => {
		expect(markupOf(SOURCE, 'server')).toBe(
			'<div data-absolute-island-slot="absolute-svelte-island-0" style="display: contents">{@html __absoluteDeferredIslandStart({ component: "Greeting", framework: "react", hydrate: "load", props: { name } })}<p>Loading…</p>{@html __absoluteDeferredIslandEnd()}</div>'
		);
	});

	test('the browser keeps the empty slot, with a marker for a mounting render', () => {
		expect(markupOf(SOURCE, 'client')).toBe(
			'<div data-absolute-island-slot="absolute-svelte-island-0" style="display: contents" use:__absoluteIslandSlot={{ props: { name }, resolve: () => __absoluteDeferredIslandMarker({ component: "Greeting", framework: "react", hydrate: "load", props: { name } }) }}></div>'
		);
	});

	test('reads defer={true}, and not defer={false} or another attribute', () => {
		expect(
			markupOf(
				'<Island framework="react" component="Greeting" defer={true} />',
				'server'
			)
		).toContain('__absoluteDeferredIslandStart');
		expect(
			markupOf(
				'<Island framework="react" component="Greeting" defer={false} />',
				'server'
			)
		).toContain('__absoluteResolveIslandHtml');
		expect(
			markupOf(
				'<Island framework="react" component="Greeting" data-defer />',
				'server'
			)
		).toContain('__absoluteResolveIslandHtml');
	});

	test('refuses slots other than the fallback', () => {
		expect(() =>
			markupOf(
				`<Island framework="react" component="Greeting" defer>{#snippet first()}<p>x</p>{/snippet}</Island>`,
				'server'
			)
		).toThrow('cannot take slots yet');
	});
});

describe('a deferred Vue island', () => {
	test('renders the placeholder with the fallback slot, a signed token and the loader', async () => {
		const html = await renderToString(
			createSSRApp({
				render: () =>
					h(
						Island,
						{
							component: 'Greeting',
							defer: true,
							framework: 'react',
							props: { name: 'Ada' }
						},
						{ fallback: () => h('p', 'Loading…') }
					)
			})
		);

		expect(html).toMatch(/^<div data-absolute-defer="[^"]+"/);
		expect(html).toContain('<p>Loading…</p>');
		expect(html).toContain('<script>((script, relocate) =>');
		// The loader's own source names the attribute, so look before it.
		expect(html.split('<script>')[0]).not.toContain('data-island="true"');
		expect(verifyDeferredIsland(tokenOf(html))).toMatchObject({
			component: 'Greeting',
			framework: 'react',
			props: { name: 'Ada' }
		});
	});

	test('refuses slots other than the fallback', async () => {
		const app = createSSRApp({
			render: () =>
				h(
					Island,
					{
						component: 'Greeting',
						defer: true,
						framework: 'react',
						props: {}
					},
					{ first: () => h('p', 'x') }
				)
		});

		await expect(
			clearingSetupStateOnFailure(renderToString(app))
		).rejects.toThrow('cannot take slots yet');
	});
});

describe('a deferred Angular island', () => {
	test('is lowered to the placeholder, its projected content the fallback', async () => {
		const html = await lowerAngularServerIslands(
			'<main><absolute-island component="Greeting" framework="react" data-abs-defer="" data-abs-props="{&quot;name&quot;:&quot;Ada&quot;}"><div></div><p>Loading…</p></absolute-island></main>'
		);

		expect(html).toStartWith(
			'<main><div data-absolute-defer="" data-absolute-defer-token="'
		);
		expect(html).toContain(
			'data-framework="react"><p>Loading…</p><script>'
		);
		expect(html).not.toContain('absolute-island');
		expect(verifyDeferredIsland(tokenOf(html))).toMatchObject({
			component: 'Greeting',
			props: { name: 'Ada' }
		});
	});

	test('refuses slot content', async () => {
		await expect(
			lowerAngularServerIslands(
				'<absolute-island component="Greeting" framework="react" data-abs-defer=""><div></div><absolute-slot name="a">x</absolute-slot></absolute-island>'
			)
		).rejects.toThrow('cannot take <absolute-slot> content yet');
	});
});

describe('the islands endpoint', () => {
	test('names the island stylesheet, which the page never linked', async () => {
		const key = getIslandStyleManifestKey('react', 'Greeting');
		Reflect.set(globalThis, '__absoluteManifest', {
			[key]: '/islands/react/Greeting.abc.css'
		});
		try {
			const html = await lowerAngularServerIslands(
				'<absolute-island component="Greeting" framework="react" data-abs-defer=""><div></div></absolute-island>'
			);
			const body = JSON.stringify({ tokens: [tokenOf(html)] });
			const response = await handleDeferredIslandsRequest(
				new Request('http://app.test/__absolute/islands', {
					body,
					headers: {
						'content-length': String(body.length),
						'content-type': 'application/json',
						'sec-fetch-site': 'same-origin'
					},
					method: 'POST'
				})
			);
			const [line = '{}'] = (await response.text()).split('\n');

			expect(JSON.parse(line)).toMatchObject({
				i: [0],
				style: '/islands/react/Greeting.abc.css'
			});
		} finally {
			Reflect.deleteProperty(globalThis, '__absoluteManifest');
		}
	});
});
