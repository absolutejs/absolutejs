import { afterEach, describe, expect, test } from 'bun:test';
import {
	linkBasePath,
	withLinkBasePath,
	withoutLinkBasePath
} from '../../../src/utils/linkBasePath';

const saved = process.env.ABSOLUTE_BASE_PATH;
afterEach(() => {
	if (saved === undefined) delete process.env.ABSOLUTE_BASE_PATH;
	else process.env.ABSOLUTE_BASE_PATH = saved;
	Reflect.deleteProperty(globalThis, 'window');
});

describe('withLinkBasePath', () => {
	test('puts a route of the app under the prefix', () => {
		expect(withLinkBasePath('/about', '/docs')).toBe('/docs/about');
		expect(withLinkBasePath('/about?tab=1#top', '/docs')).toBe(
			'/docs/about?tab=1#top'
		);
		expect(withLinkBasePath('/', '/docs')).toBe('/docs');
		expect(withLinkBasePath('/?q=1', '/docs')).toBe('/docs?q=1');
	});

	test('prefixes a route that starts with the prefix too, as Next does', () => {
		// The server takes the prefix off once, so this reaches /docs/intro.
		expect(withLinkBasePath('/docs/intro', '/docs')).toBe(
			'/docs/docs/intro'
		);
	});

	test('leaves relative links, hashes and other sites alone', () => {
		for (const href of [
			'about',
			'#top',
			'?q=1',
			'//cdn.example.com/x',
			'https://example.com/a',
			'mailto:a@example.com'
		])
			expect(withLinkBasePath(href, '/docs')).toBe(href);
	});

	test('changes nothing without a prefix', () => {
		expect(withLinkBasePath('/about', '')).toBe('/about');
	});
});

describe('withoutLinkBasePath', () => {
	test('takes the prefix off once', () => {
		expect(withoutLinkBasePath('/docs', '/docs')).toBe('/');
		expect(withoutLinkBasePath('/docs?q=1', '/docs')).toBe('/?q=1');
		expect(withoutLinkBasePath('/docs/a', '/docs')).toBe('/a');
		expect(withoutLinkBasePath('/docs/docs/a', '/docs')).toBe('/docs/a');
		expect(withoutLinkBasePath('/docsearch', '/docs')).toBe('/docsearch');
	});
});

describe('linkBasePath', () => {
	test('reads the process on the server', () => {
		process.env.ABSOLUTE_BASE_PATH = 'docs/';
		expect(linkBasePath()).toBe('/docs');
		delete process.env.ABSOLUTE_BASE_PATH;
		expect(linkBasePath()).toBe('');
	});

	test('reads what the page head left in the browser', () => {
		process.env.ABSOLUTE_BASE_PATH = '/server-side';
		Reflect.set(globalThis, 'window', { __ABSOLUTE_BASE_PATH__: '/docs' });
		expect(linkBasePath()).toBe('/docs');
		Reflect.set(globalThis, 'window', {});
		expect(linkBasePath()).toBe('');
	});
});
