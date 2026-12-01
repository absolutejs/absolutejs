import { beforeEach, describe, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import {
	clearRenderedPages,
	pageFromHandlerSource,
	routePageOf,
	setPageSourceLookup
} from '../../../src/core/renderedPages';
import { absoluteRequestContext } from '../../../src/core/requestContext';
import {
	ABS_RENDER_ATTRS,
	withRenderSpan
} from '../../../src/core/renderTracing';

/* Which page each route renders, for `/__absolute/routes` and Studio. Source
 * reading failed on Embroidery Place and Management (2026-12-01): a handler
 * passed by reference, a block body, a helper. The render names the page
 * for any of them. */

// What every framework handler does: open a page span and name the page,
// in the input (HTML, HTMX) or as an attribute once known (React and the rest).
const renderReact = (name: string) =>
	withRenderSpan(
		'render.page',
		{ framework: 'react', phase: 'page' },
		async (span) => {
			span.setAttribute(ABS_RENDER_ATTRS.page, name);

			return new Response(name);
		}
	);
const renderHtml = (name: string) =>
	withRenderSpan(
		'render.page',
		{ framework: 'html', page: name, phase: 'page' },
		async () => new Response(name)
	);

const renderManagement = () => renderReact('Management');
const adminPageHandler = () => handleReactPageRequest({ Page: Admin });
// Stand-ins so the handler sources read as they do in a project.
const Admin = 'Admin';
const handleReactPageRequest = (input: { Page: string }) =>
	renderReact(input.Page);

const app = () =>
	new Elysia()
		.use(absoluteRequestContext)
		.get('/', () => renderManagement())
		.get('/products/:product', () => renderReact('Product'))
		.get('/about', () => renderHtml('About'))
		.group('/admin', (admin) => admin.get('/*', adminPageHandler))
		.get('/api/health', () => ({ ok: true }));

const handlerOf = (built: ReturnType<typeof app>, path: string) =>
	built.routes.find((route) => route.path === path)?.handler.toString();

beforeEach(() => {
	clearRenderedPages();
	setPageSourceLookup((name) =>
		name === 'Management'
			? `${process.cwd()}/src/frontend/react/pages/Management.tsx`
			: undefined
	);
});

describe("a route's page", () => {
	test('is the one it rendered, through a helper, with its file', async () => {
		const built = app();
		expect(routePageOf('/', handlerOf(built, '/'))).toBeNull();

		const response = await built.handle(new Request('http://app/'));

		expect(routePageOf('/', handlerOf(built, '/'))).toEqual({
			framework: 'react',
			name: 'Management',
			source: 'src/frontend/react/pages/Management.tsx',
			via: 'rendered'
		});
		expect(response.headers.get('x-absolute-page')).toBe('Management');
		expect(response.headers.get('x-absolute-page-framework')).toBe('react');
		expect(response.headers.get('x-absolute-page-source')).toBe(
			'src/frontend/react/pages/Management.tsx'
		);
	});

	test('is recorded against the pattern of a dynamic route', async () => {
		const built = app();
		await built.handle(new Request('http://app/products/polo'));

		expect(routePageOf('/products/:product', undefined)).toMatchObject({
			name: 'Product',
			via: 'rendered'
		});
	});

	test('a page named in the span input counts the same', async () => {
		const built = app();
		const response = await built.handle(new Request('http://app/about'));

		expect(response.headers.get('x-absolute-page')).toBe('About');
		expect(routePageOf('/about', undefined)).toMatchObject({
			framework: 'html',
			name: 'About'
		});
	});

	test('before it renders, comes from a handler passed by reference', () => {
		const built = app();

		expect(routePageOf('/admin/*', handlerOf(built, '/admin/*'))).toEqual({
			framework: 'react',
			name: 'Admin',
			source: null,
			via: 'handler'
		});
	});

	test('is not guessed for a route that is not a page', async () => {
		const built = app();
		const response = await built.handle(
			new Request('http://app/api/health')
		);

		expect(
			routePageOf('/api/health', handlerOf(built, '/api/health'))
		).toBeNull();
		expect(response.headers.get('x-absolute-page')).toBeNull();
	});
});

describe("a page read from a handler's source", () => {
	test('reads Page wherever it sits in the call, or the Index key', () => {
		expect(
			pageFromHandlerSource(
				"async ({ cookie }) => handleReactPageRequest({ index: asset(manifest, 'CartIndex'), Page: Cart })"
			)
		).toEqual({ framework: 'react', name: 'Cart' });
		expect(
			pageFromHandlerSource(
				"() => handleSveltePageRequest({ index: asset(manifest, 'QuoteIndex') })"
			)
		).toEqual({ framework: 'svelte', name: 'Quote' });
	});

	test('takes the last page a handler renders: earlier ones are fallbacks', () => {
		expect(
			pageFromHandlerSource(`async ({ params }) => {
				if (!found) return handleReactPageRequest({ Page: NotFound });
				return handleReactPageRequest({ index: asset(manifest, 'ProductIndex'), Page: Product });
			}`)
		).toEqual({ framework: 'react', name: 'Product' });
	});

	test('says nothing for a helper call or a non-page handler', () => {
		expect(
			pageFromHandlerSource('({ request }) => renderManagement(request)')
		).toBeNull();
		expect(pageFromHandlerSource('() => ({ ok: true })')).toBeNull();
	});
});
