import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
// Loaded before NODE_ENV changes below: react and react-dom pick their build by it.
import 'react-dom/server';
import { runWithAbsoluteRequest } from '../../../src/core/requestContext';
import { handleReactPageRequest } from '../../../src/react/pageHandler';

/* A page served by `handleReactPageRequest` that imports its own CSS. The
 * build writes it as `<Page>BundledCSS`, and in production nothing linked
 * it: the page was styled in dev and plain once deployed. */

const INDEX = '/react/indexes/Shop.abc123.js';
const STYLES = '/react/indexes/Shop.def456.css';
const LINK = `<link rel="stylesheet" href="${STYLES}">`;

const Shop = ({ cssPath }: { cssPath?: string }) =>
	createElement(
		'html',
		null,
		createElement(
			'head',
			null,
			createElement('title', null, 'Shop'),
			cssPath
				? createElement('link', { href: cssPath, rel: 'stylesheet' })
				: null
		),
		createElement('body', null, createElement('p', null, 'hello'))
	);

const headOf = async (cssPath?: string) => {
	const response = await runWithAbsoluteRequest(
		new Request('http://localhost/shop'),
		() =>
			handleReactPageRequest({
				index: INDEX,
				Page: Shop,
				props: { cssPath }
			})
	);
	const html = await response.text();

	return html.slice(0, html.indexOf('</head>'));
};

const previousEnv = process.env.NODE_ENV;
const previousManifest = globalThis.__absoluteManifest;

beforeEach(() => {
	process.env.NODE_ENV = 'production';
	globalThis.__absoluteManifest = {
		ShopBundledCSS: STYLES,
		ShopIndex: INDEX
	};
});
afterEach(() => {
	process.env.NODE_ENV = previousEnv;
	globalThis.__absoluteManifest = previousManifest;
});

describe('the CSS a React page imports', () => {
	test('is linked in production, after what the page links itself', async () => {
		const head = await headOf('/indexes/shared.css');
		expect(head).toContain(LINK);
		expect(head.indexOf(LINK)).toBeGreaterThan(
			head.indexOf('/indexes/shared.css')
		);
	});

	test('is not linked twice when the page links it', async () => {
		expect((await headOf(STYLES)).split(STYLES)).toHaveLength(2);
	});

	test('is left to the entry in dev', async () => {
		process.env.NODE_ENV = 'development';
		expect(await headOf()).not.toContain(STYLES);
	});

	test('a page that imports none links none', async () => {
		globalThis.__absoluteManifest = { ShopIndex: INDEX };
		expect(await headOf()).not.toContain('rel="stylesheet"');
	});
});
