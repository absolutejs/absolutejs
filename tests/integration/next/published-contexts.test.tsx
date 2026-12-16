/* The `next/*` modules ship as separate bundles, each with its own copy of
 * what it imports (scripts/build.ts). Their shared React contexts must
 * still be one object, or a converted `_document`'s `<Main />` renders an
 * empty page and `usePathname()` misses the route. Unit tests import from
 * src, where there is only one copy, so this reads the published dist. */

import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';

const dist = (path: string) => `../../../dist/next/${path}`;

describe('published next/* contexts', () => {
	test("a custom _document's <Main /> renders the page", async () => {
		const { nextRootLayout } = await import(dist('app.js'));
		const { Html, Head, Main, NextScript } = await import(
			dist('document.js')
		);
		const Document = () =>
			createElement(
				Html,
				null,
				createElement(Head),
				createElement(
					'body',
					null,
					createElement(Main),
					createElement(NextScript)
				)
			);
		const Layout = nextRootLayout({ Document });
		const html = renderToString(
			createElement(Layout, null, createElement('p', null, 'the page'))
		);
		expect(html).toContain('<div id="__next"><p>the page</p></div>');
	});

	test('usePathname from next/navigation sees the route withNextPage set', async () => {
		const { withNextPage } = await import(dist('router.js'));
		const { usePathname } = await import(dist('navigation.js'));
		const Page = () => createElement('p', null, usePathname());
		const Wrapped = withNextPage(Page, '/blog/[slug]');
		const html = renderToString(
			createElement(Wrapped, {
				__nextRoute: { params: { slug: 'a' }, pattern: '/blog/[slug]' },
				url: '/blog/a'
			})
		);
		expect(html).toContain('<p>/blog/a</p>');
	});
});
