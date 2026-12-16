import { afterEach, describe, expect, test } from 'bun:test';
import { renderToString } from 'react-dom/server';
import { Link } from '../../../src/react/components';

const saved = process.env.ABSOLUTE_BASE_PATH;
afterEach(() => {
	if (saved === undefined) delete process.env.ABSOLUTE_BASE_PATH;
	else process.env.ABSOLUTE_BASE_PATH = saved;
});

describe('React <Link> under basePath', () => {
	test('sends the browser to the route under the prefix', () => {
		process.env.ABSOLUTE_BASE_PATH = '/docs';
		const html = renderToString(
			<>
				<Link href="/about">About</Link>
				<Link href="https://example.com/">Elsewhere</Link>
			</>
		);
		expect(html).toContain('href="/docs/about"');
		expect(html).toContain('href="https://example.com/"');
	});

	test('renders the href as written without one', () => {
		delete process.env.ABSOLUTE_BASE_PATH;
		expect(renderToString(<Link href="/about">About</Link>)).toContain(
			'href="/about"'
		);
	});
});
