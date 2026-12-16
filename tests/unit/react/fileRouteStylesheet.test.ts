import { describe, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { createElement } from 'react';
import { fileRoutes } from '../../../src/core/fileRoutes';
import { runWithAbsoluteRequest } from '../../../src/core/requestContext';
import { reactFileRoute } from '../../../src/react/fileRoute';

/* The CSS a React page imports is built to `<Page>BundledCSS`. A React
 * page writes its own `<head>`, and in production nothing linked that
 * file, so the page rendered unstyled. */

const Page = () =>
	createElement(
		'html',
		null,
		createElement('head', null, createElement('title', null, 'Home')),
		createElement('body', null, createElement('p', null, 'hello'))
	);

/* Inside a request's context, as the server runs every request. */
const get = (manifest: Record<string, string>) => {
	const request = new Request('http://localhost/');
	const app = new Elysia().use(
		fileRoutes(
			[
				reactFileRoute({
					name: 'RouteHome',
					path: '/',
					source: 'routes/index.tsx',
					page: async () => ({ default: Page })
				})
			],
			manifest
		)
	);

	return runWithAbsoluteRequest(request, () => app.handle(request));
};

describe("a React file route's stylesheet", () => {
	test('is linked from the head', async () => {
		const html = await (
			await get({
				RouteHomeBundledCSS: '/react/indexes/RouteHome.abc123.css',
				RouteHomeIndex: '/react/indexes/RouteHome.abc123.js'
			})
		).text();
		const head = html.slice(0, html.indexOf('</head>'));
		expect(head).toContain(
			'<link rel="stylesheet" href="/react/indexes/RouteHome.abc123.css">'
		);
	});

	test('a page that imports no CSS links none', async () => {
		const html = await (
			await get({ RouteHomeIndex: '/react/indexes/RouteHome.abc123.js' })
		).text();
		expect(html).not.toContain('rel="stylesheet"');
	});
});
