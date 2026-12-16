import { describe, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import {
	basePathPrefix,
	strippedBasePath
} from '../../../src/plugins/basePathPrefix';

/* There is no server here, so the stripped request goes back through the
 * app's own `handle`. */
const build = (basePath: string) => {
	const app = new Elysia();
	app.use(
		basePathPrefix({
			basePath,
			dispatch: (request) => app.handle(request)
		})
	)
		.get('/', () => 'home')
		.get('/about', ({ query }) => `about ${query.tab ?? ''}`)
		.get('/docs/intro', () => 'own docs route')
		.post('/form', async ({ request }) => `posted ${await request.text()}`);

	const fetchPath = (path: string, init?: RequestInit) =>
		app.handle(new Request(`http://localhost${path}`, init));

	return { fetchPath };
};

describe('an app under basePath', () => {
	test('answers its own prefixed URLs, as when started directly', async () => {
		const { fetchPath } = build('/docs');
		expect(await (await fetchPath('/docs')).text()).toBe('home');
		expect(await (await fetchPath('/docs/')).text()).toBe('home');
		expect(await (await fetchPath('/docs/about?tab=x')).text()).toBe(
			'about x'
		);
	});

	test('still answers stripped URLs, as behind a stripping proxy', async () => {
		const { fetchPath } = build('/docs');
		expect(await (await fetchPath('/about')).text()).toBe('about ');
	});

	test('keeps the method and body', async () => {
		const { fetchPath } = build('/docs');
		const response = await fetchPath('/docs/form', {
			body: 'a=1',
			method: 'POST'
		});
		expect(await response.text()).toBe('posted a=1');
	});

	test('strips once: a route of its own under the prefix stays reachable', async () => {
		const { fetchPath } = build('/docs');
		expect(await (await fetchPath('/docs/docs/intro')).text()).toBe(
			'own docs route'
		);
	});

	test('a lookalike prefix is not stripped', async () => {
		const { fetchPath } = build('/docs');
		expect((await fetchPath('/docsearch')).status).toBe(404);
	});

	test('a visitor cannot send the mark to skip the strip', async () => {
		const { fetchPath } = build('/docs');
		const response = await fetchPath('/docs/about', {
			headers: { 'x-absolute-base-path': 'forged' }
		});
		expect(await response.text()).toBe('about ');
	});
});

describe('strippedBasePath', () => {
	test('names the path under the prefix', () => {
		expect(strippedBasePath('/docs', '/docs')).toBe('/');
		expect(strippedBasePath('/docs/a/b', '/docs')).toBe('/a/b');
		expect(strippedBasePath('/docsx', '/docs')).toBeUndefined();
		expect(strippedBasePath('/a', '')).toBeUndefined();
	});
});
