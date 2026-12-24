import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { expect, test } from 'bun:test';

GlobalRegistrator.register();

const { flushSync, mount, unmount } = await import('svelte');
const { createApp, nextTick } = await import('vue');
const { default: Counter } = await import('./Counter.svelte');
const { default: Greeting } = await import('./Greeting.vue');

test('a Svelte component mounts and reacts to a click', () => {
	const target = document.createElement('div');
	const component = mount(Counter, { props: { start: 1 }, target });
	target.querySelector('button')?.click();
	flushSync();
	expect(target.textContent).toContain('Count 2');
	unmount(component);
});

test('a Vue component mounts', async () => {
	const target = document.createElement('div');
	createApp(Greeting, { name: 'Lin' }).mount(target);
	await nextTick();
	expect(target.textContent).toContain('Hello Lin');
});
