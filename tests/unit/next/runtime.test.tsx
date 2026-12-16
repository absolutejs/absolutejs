import { describe, expect, test } from 'bun:test';
import { type Context, NotFound } from 'elysia';
import { renderToString } from 'react-dom/server';
import {
	fromGetServerSideProps,
	fromGetStaticPaths,
	fromGetStaticProps,
	nextApiRoute,
	nextRouteLoad
} from '../../../src/next';
import {
	formatNextUrl,
	useRouter,
	withNextPage
} from '../../../src/next/router';
import {
	useParams,
	usePathname,
	useSearchParams
} from '../../../src/next/navigation';
import type { FileRouteContext } from '../../../types/fileRoutes';
import type { NextRouteInfo } from '../../../src/next/route';
import css from '../../../src/next/styledJsxCss';

const contextFor = (
	url: string,
	params: Record<string, string>,
	headers: Record<string, string> = {}
) => {
	const set: Context['set'] = { headers: {}, status: 200 };
	const context: FileRouteContext = {
		headers,
		params,
		path: new URL(url).pathname,
		query: Object.fromEntries(new URL(url).searchParams),
		request: new Request(url, { headers }),
		set,
		redirect: (location: string, status = 302) =>
			new Response(null, { headers: { location }, status })
	};

	return { context, set };
};

describe('data functions', () => {
	test("getServerSideProps sees Next's context, catch-alls as arrays, and its props reach the page", async () => {
		const { context, set } = contextFor(
			'http://x/docs/a/b?tab=1',
			{ rest: 'a/b' },
			{ cookie: 'session=abc' }
		);
		const load = fromGetServerSideProps(
			async ({ params, query, req, res, resolvedUrl }) => {
				res.setHeader('Cache-Control', 'no-store');

				return {
					props: {
						cookie: req.cookies.session,
						params,
						query,
						resolvedUrl
					}
				};
			},
			{ catchAll: ['rest'], pattern: '/docs/[...rest]' }
		);
		const props = await load(context);
		expect(props).toMatchObject({
			cookie: 'abc',
			params: { rest: ['a', 'b'] },
			query: { rest: ['a', 'b'], tab: '1' },
			resolvedUrl: '/docs/a/b?tab=1'
		});
		expect(props).toMatchObject({
			__nextRoute: {
				params: { rest: ['a', 'b'] },
				pattern: '/docs/[...rest]'
			}
		});
		expect(set.headers['cache-control']).toBe('no-store');
	});

	test('redirect and notFound are read the way Next reads them', async () => {
		const { context } = contextFor('http://x/old', {});
		const redirect = await fromGetServerSideProps(
			() => ({ redirect: { destination: '/new', permanent: true } }),
			{ pattern: '/old' }
		)(context);
		expect(redirect).toBeInstanceOf(Response);
		if (!(redirect instanceof Response))
			throw new Error('expected a redirect Response');
		expect(redirect.status).toBe(308);
		expect(redirect.headers.get('location')).toBe('/new');
		await expect(
			fromGetStaticProps(() => ({ notFound: true }), { pattern: '/old' })(
				context
			)
		).rejects.toBeInstanceOf(NotFound);
		// Next 12 allows a promise of props.
		expect(
			await fromGetStaticProps(
				() => ({ props: Promise.resolve({ a: 1 }), revalidate: 60 }),
				{ pattern: '/old' }
			)(context)
		).toMatchObject({ a: 1 });
	});

	test('getStaticPaths becomes entries, from params objects or path strings', async () => {
		const entries = fromGetStaticPaths(
			() => ({
				fallback: 'blocking',
				paths: [{ params: { slug: ['x', 'y'] } }, '/docs/z/w']
			}),
			{ catchAll: ['slug'], pattern: '/docs/[...slug]' }
		);
		expect(await entries()).toEqual([{ slug: 'x/y' }, { slug: 'z/w' }]);
	});

	test("with next.config's i18n, the data functions get the default locale, as an unprefixed path does in Next", async () => {
		const i18n: NonNullable<NextRouteInfo['i18n']> = {
			defaultLocale: 'en',
			locales: ['en', 'de']
		};
		const { context } = contextFor('http://x/', {});
		const seen: unknown[] = [];
		await fromGetStaticProps(
			(nextContext) => {
				seen.push(nextContext);

				return { props: {} };
			},
			{ i18n, pattern: '/' }
		)(context);
		expect(seen[0]).toMatchObject({
			defaultLocale: 'en',
			locale: 'en',
			locales: ['en', 'de']
		});
		const entries = fromGetStaticPaths(
			() => ({
				fallback: false,
				paths: [
					{ locale: 'en', params: { slug: 'a' } },
					{ locale: 'de', params: { slug: 'a' } },
					{ params: { slug: 'b' } }
				]
			}),
			{ i18n, pattern: '/[slug]' }
		);
		expect(await entries()).toEqual([{ slug: 'a' }, { slug: 'b' }]);
	});

	test('a route with no data function still knows its params', () => {
		const { context } = contextFor('http://x/blog/hello', {
			slug: 'hello'
		});
		expect(nextRouteLoad({ pattern: '/blog/[slug]' })(context)).toEqual({
			__nextRoute: { params: { slug: 'hello' }, pattern: '/blog/[slug]' }
		});
	});
});

describe('API routes', () => {
	const call = (
		handler: Parameters<typeof nextApiRoute>[0],
		url: string,
		init: RequestInit = {},
		body?: unknown,
		params: Record<string, string> = {}
	) =>
		nextApiRoute(handler, { pattern: '/api/x' })({
			body,
			params,
			request: new Request(url, init)
		});

	test('req is a Node stream, which libraries test for', async () => {
		const response = await call(
			(req, res) => {
				res.json({
					// whatwg-node (graphql-yoga) takes a request with `read`
					// as Node's, and calls `headers.get()` on anything else.
					isStream: typeof req.read === 'function',
					type: req.headers['content-type']
				});
			},
			'http://x/api/x',
			{ headers: { 'content-type': 'application/json' } }
		);
		expect(await response.json()).toEqual({
			isStream: true,
			type: 'application/json'
		});
	});

	test('answers once the response is sent, though the handler never settles', async () => {
		// next-connect's promise never settles when the handler sends
		// without calling next().
		const response = await call((_req, res) => {
			res.json({ ok: true });

			return new Promise(() => undefined);
		}, 'http://x/api/x');
		expect(await response.json()).toEqual({ ok: true });
	});

	test('json ends through a replaced res.end, as session middleware expects', async () => {
		const response = await call((_req, res) => {
			const original = res.end;
			res.end = (...args) => {
				res.setHeader('x-session', 'committed');

				return original(...args);
			};
			res.json({ ok: true });
		}, 'http://x/api/x');
		expect(response.headers.get('x-session')).toBe('committed');
	});

	test('Set-Cookie reads back as a list, as from Next', async () => {
		const response = await call((_req, res) => {
			res.setHeader('Set-Cookie', 'a=1');
			res.end(JSON.stringify(res.getHeader('Set-Cookie')));
		}, 'http://x/api/x');
		expect(await response.text()).toBe('["a=1"]');
	});

	test('res writes like ServerResponse and emits its events', async () => {
		const events: string[] = [];
		const response = await call((_req, res) => {
			res.once('finish', () => events.push('finish'));
			res.once('close', () => events.push('close'));
			// whatwg-node's form: status, reason, headers; then byte chunks.
			res.writeHead(202, 'Accepted', { 'x-kind': ['a', 'b'] });
			res.write(new TextEncoder().encode('he'));
			res.write('l');
			res.end(new TextEncoder().encode('lo'));
		}, 'http://x/api/x');
		expect(response.status).toBe(202);
		expect(response.headers.get('x-kind')).toBe('a, b');
		expect(await response.text()).toBe('hello');
		expect(events).toEqual(['finish', 'close']);
	});

	test('status, json, headers and query', async () => {
		const response = await call(
			(req, res) => {
				res.setHeader('x-id', String(req.query.id));
				res.status(201).json({ body: req.body, method: req.method });
			},
			'http://x/api/x?id=7',
			{ method: 'POST' },
			{ name: 'a' }
		);
		expect(response.status).toBe(201);
		expect(response.headers.get('x-id')).toBe('7');
		expect(await response.json()).toEqual({
			body: { name: 'a' },
			method: 'POST'
		});
	});

	test('send, redirect, write then end, and a handler that sends later', async () => {
		expect(
			await (
				await call((_req, res) => res.send('hi'), 'http://x/api/x')
			).text()
		).toBe('hi');
		const moved = await call(
			(_req, res) => res.redirect(301, '/elsewhere'),
			'http://x/api/x'
		);
		expect([moved.status, moved.headers.get('location')]).toEqual([
			301,
			'/elsewhere'
		]);
		expect(
			await (
				await call((_req, res) => {
					res.write('a');
					res.write('b');
					res.end('c');
				}, 'http://x/api/x')
			).text()
		).toBe('abc');
		expect(
			await (
				await call((_req, res) => {
					setTimeout(() => res.json({ late: true }), 5);
				}, 'http://x/api/x')
			).json()
		).toEqual({ late: true });
	});

	test('a route without params (Elysia passes none) still runs', async () => {
		const response = await nextApiRoute((req, res) => res.json(req.query), {
			pattern: '/api/x'
		})({
			body: undefined,
			params: undefined,
			request: new Request('http://x/api/x?a=1')
		});
		expect(await response.json()).toEqual({ a: '1' });
	});

	test('a handler that throws before sending answers 500', async () => {
		expect(
			(
				await call(() => {
					throw new Error('boom');
				}, 'http://x/api/x')
			).status
		).toBe(500);
	});
});

describe('router hooks', () => {
	test("useRouter, usePathname, useSearchParams and useParams see the page's route on the server", () => {
		const Page = () => {
			const router = useRouter();
			const search = useSearchParams();

			return (
				<p>{`${router.pathname}|${router.asPath}|${JSON.stringify(router.query)}|${usePathname()}|${search.get('tab')}|${JSON.stringify(useParams())}`}</p>
			);
		};
		const Wrapped = withNextPage(Page, '/blog/[slug]');
		const html = renderToString(
			<Wrapped
				__nextRoute={{
					params: { slug: 'hello' },
					pattern: '/blog/[slug]'
				}}
				url="/blog/hello?tab=2"
			/>
		);
		expect(html).toContain(
			'/blog/[slug]|/blog/hello?tab=2|{&quot;tab&quot;:&quot;2&quot;,&quot;slug&quot;:&quot;hello&quot;}|/blog/hello|2|{&quot;slug&quot;:&quot;hello&quot;}'
		);
	});

	test("useRouter's locale is next.config's default locale", () => {
		const Page = () => {
			const { defaultLocale, locale, locales } = useRouter();

			return <p>{`${locale}|${defaultLocale}|${locales?.join(',')}`}</p>;
		};
		const Wrapped = withNextPage(Page, '/');
		const html = renderToString(
			<Wrapped
				__nextRoute={{
					i18n: { defaultLocale: 'en', locales: ['en', 'fr'] },
					params: {},
					pattern: '/'
				}}
				url="/"
			/>
		);
		expect(html).toContain('en|en|en,fr');
	});

	test('a page with no data function gets the locales withNextPage was given', () => {
		const Page = () => {
			const { locale, locales } = useRouter();

			return <p>{`${locale}|${locales?.join(',')}`}</p>;
		};
		const Wrapped = withNextPage(Page, '/', undefined, {
			defaultLocale: 'en',
			locales: ['en', 'nl']
		});
		expect(renderToString(<Wrapped url="/" />)).toContain('en|en,nl');
	});

	test('_app wraps the page with its props as pageProps, Component being the page', () => {
		const Page = ({ title }: { title?: string; url?: string }) => (
			<h1>{title}</h1>
		);
		const App = ({
			Component,
			pageProps
		}: {
			Component: typeof Page;
			pageProps: { title?: string };
		}) => (
			<main data-title={pageProps.title}>
				<Component {...pageProps} />
			</main>
		);
		const Wrapped = withNextPage(Page, '/', App);
		expect(renderToString(<Wrapped title="Hi" url="/" />)).toBe(
			'<main data-title="Hi"><h1>Hi</h1></main>'
		);
	});

	test('formatNextUrl fills a pattern from a query object', () => {
		expect(
			formatNextUrl({
				pathname: '/blog/[slug]',
				query: { page: 2, slug: 'a b' }
			})
		).toBe('/blog/a%20b?page=2');
		expect(
			formatNextUrl({
				pathname: '/docs/[...rest]',
				query: { rest: ['x', 'y'] }
			})
		).toBe('/docs/x/y');
		expect(formatNextUrl('/plain')).toBe('/plain');
	});
});

describe('publicEnv', () => {
	test('browser process.env holds only the public prefix, plus NODE_ENV', async () => {
		const { resolvePublicEnvDefine } =
			await import('../../../src/build/resolveBuildMode');
		const define = resolvePublicEnvDefine(
			'NEXT_PUBLIC_',
			{ NEXT_PUBLIC_A: 'a', SECRET: 's' },
			{ NODE_ENV: 'production' }
		);
		expect(JSON.parse(define['process.env'] ?? '{}')).toEqual({
			NEXT_PUBLIC_A: 'a',
			NODE_ENV: 'production'
		});
		expect(
			resolvePublicEnvDefine(undefined, { NEXT_PUBLIC_A: 'a' })
		).toEqual({});
		const { findClientProcessEnv } =
			await import('../../../src/build/clientServerBoundary');
		expect(
			findClientProcessEnv({
				define,
				fileName: 'a.ts',
				source: 'export const s = process.env.SECRET;'
			})
		).toEqual([]);
	});
});

describe('styled-jsx/css', () => {
	const flat = (text: string) => text.replace(/\s+/g, ' ').trim();

	test('a tagged template is its CSS text; resolve gives a <style> and no class', () => {
		const color = 'red';
		expect(
			flat(css`
				a {
					color: ${color};
				}
			`)
		).toBe('a { color: red; }');
		expect(
			flat(css.global`
				body {
					margin: 0;
				}
			`)
		).toBe('body { margin: 0; }');
		const { className, styles } = css.resolve`
			p {
				color: ${color};
			}
		`;
		expect(className).toBe('');
		expect(flat(renderToString(styles))).toBe(
			'<style> p { color: red; } </style>'
		);
	});
});
