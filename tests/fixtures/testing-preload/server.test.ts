import { expect, test } from 'bun:test';
import { render } from 'svelte/server';
import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';
import Counter from './Counter.svelte';
import { createDoubler } from './doubler.svelte';
import Greeting from './Greeting.vue';
import Plain from './Plain.vue';

test('a Svelte component renders on the server', () => {
	const { body } = render(Counter, { props: { start: 2 } });
	expect(body).toContain('Count 2');
	expect(body).toContain('class="button"');
});

test('a Svelte rune module runs', () => {
	const doubler = createDoubler(3);
	expect(doubler.doubled).toBe(6);
});

test('a Vue script-setup component renders with scoped styles', async () => {
	const html = await renderToString(createSSRApp(Greeting, { name: 'Ada' }));
	expect(html).toContain('Hello Ada');
	expect(html).toMatch(/data-v-[0-9a-f]{8}/);
});

test('a Vue options component renders', async () => {
	expect(await renderToString(createSSRApp(Plain))).toContain('plain');
});
