import { afterEach, describe, expect, test } from 'bun:test';
import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { Link } from '../../../src/vue/router/Link';

const saved = process.env.ABSOLUTE_BASE_PATH;
afterEach(() => {
	if (saved === undefined) delete process.env.ABSOLUTE_BASE_PATH;
	else process.env.ABSOLUTE_BASE_PATH = saved;
});

describe('Vue <Link> under basePath', () => {
	test('sends the browser to the route under the prefix', async () => {
		process.env.ABSOLUTE_BASE_PATH = '/docs';
		const html = await renderToString(
			createSSRApp({
				render: () => h(Link, { href: '/about' }, () => 'About')
			})
		);
		expect(html).toContain('href="/docs/about"');
	});
});
