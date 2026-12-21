import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import type { ReactNode } from 'react';
import type { RuntimeIslandRenderProps } from '../../../types/island';
import { renderToReadableStream } from 'react-dom/server';
import { transformStaticPageHtml } from '../../../src/build/staticIslandPages';
import { setCurrentIslandRegistry } from '../../../src/core/currentIslandRegistry';
import { handleDeferredIslandsRequest } from '../../../src/core/deferredIslandEndpoint';
import {
	deferredIslandLoaderScript,
	deferredIslandPlaceholderHtml,
	signDeferredIsland,
	verifyDeferredIsland
} from '../../../src/core/deferredIslands';
import { htmlContainsIslands } from '../../../src/core/islandPageContext';
import { runWithAbsoluteRequest } from '../../../src/core/requestContext';
import { rateLimit } from '../../../src/plugins/rateLimit';
import { Island } from '../../../src/react/Island';

/* Deferred islands (docs/DEFERRED_ISLANDS_PLAN.md): the token, the
 * endpoint that renders what a token names, and the two ways a React
 * `<Island defer>` renders. */

const Greeting = ({ name }: { name: string }) => <p>Hello {name}</p>;
const Broken = () => {
	throw new Error('render failed');
};

const greeting = {
	component: 'Greeting',
	framework: 'react',
	props: { name: 'Ada' }
} as const;

beforeAll(() => {
	setCurrentIslandRegistry({ react: { Broken, Greeting } });
});
afterAll(() => {
	setCurrentIslandRegistry(undefined);
});

const ask = (body: unknown, headers: Record<string, string> = {}) => {
	const text = typeof body === 'string' ? body : JSON.stringify(body);

	return handleDeferredIslandsRequest(
		new Request('http://app.test/__absolute/islands', {
			body: text,
			headers: {
				'content-length': String(Buffer.byteLength(text)),
				'content-type': 'application/json',
				'sec-fetch-site': 'same-origin',
				...headers
			},
			method: 'POST'
		})
	);
};

const linesOf = async (response: Response) =>
	(await response.text())
		.split('\n')
		.filter((line) => line !== '')
		.map((line) => JSON.parse(line));

const renderPage = async (node: ReactNode) => {
	const stream = await renderToReadableStream(node);
	await stream.allReady;

	return new Response(stream).text();
};

describe('a token', () => {
	test('names the island it was signed for', () => {
		expect(verifyDeferredIsland(signDeferredIsland(greeting))).toEqual(
			greeting
		);
	});

	test('keeps hydrate and persist', () => {
		const island: RuntimeIslandRenderProps = {
			...greeting,
			hydrate: { media: '(min-width: 48rem)' },
			persist: 'nav'
		};

		expect(verifyDeferredIsland(signDeferredIsland(island))).toEqual(
			island
		);
	});

	test('is refused once anything in it changes', () => {
		const token = signDeferredIsland(greeting);
		const [payload = '', signature = ''] = token.split('.');
		const forged = Buffer.from(
			JSON.stringify({ ...greeting, props: { name: 'Eve' } })
		).toString('base64url');

		expect(verifyDeferredIsland(`${forged}.${signature}`)).toBeUndefined();
		expect(
			verifyDeferredIsland(`${payload}.${signature.slice(1)}x`)
		).toBeUndefined();
		expect(verifyDeferredIsland(payload)).toBeUndefined();
		expect(verifyDeferredIsland('')).toBeUndefined();
	});
});

describe('the endpoint', () => {
	test('renders each island a token names, for every placeholder that sent it', async () => {
		const token = signDeferredIsland(greeting);
		const response = await ask({ tokens: [token, token] });

		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('private, no-store');
		expect(response.headers.get('content-type')).toContain(
			'application/x-ndjson'
		);
		const lines = await linesOf(response);
		expect(lines).toHaveLength(1);
		expect(lines[0].i).toEqual([0, 1]);
		expect(lines[0].html).toContain('data-island="true"');
		expect(lines[0].html).toContain('data-component="Greeting"');
		expect(lines[0].html).toContain('Hello <!-- -->Ada');
	});

	test('answers stale for a token it did not sign, and error for a render that throws', async () => {
		const lines = await linesOf(
			await ask({
				tokens: [
					'bm90LWEtdG9rZW4.c2lnbmF0dXJl',
					signDeferredIsland({
						component: 'Broken',
						framework: 'react',
						props: {}
					})
				]
			})
		);
		const byIndex = Object.fromEntries(
			lines.map((line) => [line.i[0], line])
		);

		expect(byIndex[0]).toEqual({ i: [0], stale: true });
		expect(byIndex[1]).toEqual({ error: true, i: [1] });
	});

	test('refuses a request from another site', async () => {
		const token = signDeferredIsland(greeting);

		expect(
			(await ask({ tokens: [token] }, { 'sec-fetch-site': 'cross-site' }))
				.status
		).toBe(403);
		const fromOrigin = await handleDeferredIslandsRequest(
			new Request('http://app.test/__absolute/islands', {
				body: JSON.stringify({ tokens: [token] }),
				headers: {
					'content-length': '40',
					'content-type': 'application/json',
					host: 'app.test',
					origin: 'https://elsewhere.test'
				},
				method: 'POST'
			})
		);
		expect(fromOrigin.status).toBe(403);
	});

	test('takes JSON only, of bounded size', async () => {
		const token = signDeferredIsland(greeting);

		expect(
			(await ask({ tokens: [token] }, { 'content-type': 'text/plain' }))
				.status
		).toBe(415);
		expect((await ask('not json')).status).toBe(400);
		expect(
			(await ask({ tokens: [token] }, { 'content-length': '300000' }))
				.status
		).toBe(413);
		expect((await ask({ tokens: [] })).status).toBe(400);
		expect(
			(await ask({ tokens: Array.from({ length: 33 }, () => token) }))
				.status
		).toBe(413);
	});

	test('is rate limited by default', async () => {
		const app = new Elysia()
			.use(
				rateLimit({
					config: undefined,
					islandsPath: '/__absolute/islands'
				})
			)
			.post('/__absolute/islands', () => 'ok');
		const statuses: number[] = [];
		for (let index = 0; index < 121; index += 1) {
			// eslint-disable-next-line no-await-in-loop -- the order is the test
			const response = await app.handle(
				new Request('http://app.test/__absolute/islands', {
					method: 'POST'
				})
			);
			statuses.push(response.status);
		}

		expect(statuses[119]).toBe(200);
		expect(statuses[120]).toBe(429);
	});
});

describe('a React <Island defer>', () => {
	test("streams the island behind its fallback on a visitor's page", async () => {
		const html = await runWithAbsoluteRequest(
			new Request('http://app.test/'),
			() =>
				renderPage(
					<Island {...greeting} defer fallback={<p>Loading…</p>} />
				)
		);

		// Behind a Suspense boundary; it resolved before the shell was
		// written, so React sent it in place of the fallback.
		expect(html).toContain('data-absolute-defer=');
		expect(html).toContain('<!--$-->');
		expect(html).toContain('data-component="Greeting"');
		expect(html).toContain('Hello <!-- -->Ada');
		expect(html).not.toContain('data-absolute-defer-token');
	});

	test('holds the fallback, a token and the loader on a page rendered for everybody', async () => {
		const html = await renderPage(
			<Island {...greeting} defer fallback={<p>Loading…</p>} />
		);

		expect(html).toContain('Loading…');
		expect(html).not.toContain('Hello');
		const token = /data-absolute-defer-token="([^"]+)"/.exec(html)?.[1];
		expect(token && verifyDeferredIsland(token)).toEqual(greeting);
		expect(html).toContain('<script>');
		expect(htmlContainsIslands(html)).toBe(true);
	});

	/* Slot content is the page's: rendered in its tree, it follows the
	 * island in the Suspense content with the script that moves it in. */
	test('streams slot content after the island, with the script that moves it', async () => {
		const html = await runWithAbsoluteRequest(
			new Request('http://app.test/'),
			() =>
				renderPage(
					<Island
						{...greeting}
						defer
						fallback={<p>Loading…</p>}
						slots={{ footer: <p>footer</p> }}
					/>
				)
		);
		const key = /data-absolute-slot-owner="([^"]+)"/.exec(html)?.[1];

		expect(key).toBeDefined();
		expect(html).toContain(
			`data-absolute-slot-source="${key}" data-absolute-slot-name="footer"><p>footer</p>`
		);
		expect(html).toContain(`})(document,"${key}")`);
	});

	/* On a page for everybody the island is fetched, so the content waits
	 * in the placeholder, keyed, for the loader to move. */
	test('holds slot content in the placeholder on a page rendered for everybody', async () => {
		const html = await renderPage(
			<Island
				{...greeting}
				defer
				fallback={<p>Loading…</p>}
				slots={{ footer: <p>footer</p> }}
			/>
		);
		const key = /data-absolute-slot-key="([^"]+)"/.exec(html)?.[1];

		expect(key).toBeDefined();
		expect(html).toContain(
			`<p>Loading…</p><div data-absolute-slot-source="${key}" data-absolute-slot-name="footer"><p>footer</p></div><script>`
		);
		expect(html).not.toContain('Hello');
	});
});

describe('an <absolute-island defer> on an HTML page', () => {
	test('becomes a placeholder holding its content as the fallback', async () => {
		const html = await transformStaticPageHtml(
			`<main><absolute-island defer framework="react" component="Greeting" props='{"name":"Ada"}'><p>Loading…</p></absolute-island></main>`,
			{ react: { Greeting } }
		);

		expect(html).not.toContain('absolute-island');
		expect(html).toContain('<p>Loading…</p>');
		expect(html).not.toContain('Hello');
		const token = /data-absolute-defer-token="([^"]+)"/.exec(html)?.[1];
		expect(token && verifyDeferredIsland(token)).toEqual({
			...greeting,
			hydrate: 'load'
		});
	});

	test('holds its slot children as slot content, apart from the fallback', async () => {
		const html = await transformStaticPageHtml(
			'<absolute-island defer framework="react" component="Greeting" props=\'{"name":"Ada"}\'><p>Loading…</p><absolute-slot name="a"><b>a</b></absolute-slot></absolute-island>',
			{ react: { Greeting } }
		);
		const key = /data-absolute-slot-key="([^"]+)"/.exec(html)?.[1];

		expect(key).toBeDefined();
		expect(html).not.toContain('absolute-slot name');
		expect(html).toContain(
			`<p>Loading…</p><div data-absolute-slot-source="${key}" data-absolute-slot-name="a"><b>a</b></div><script>`
		);
	});

	test('refuses the dynamic attribute', async () => {
		await expect(
			transformStaticPageHtml(
				'<absolute-island defer dynamic id="x" framework="react" component="Greeting"></absolute-island>',
				{ react: { Greeting } }
			)
		).rejects.toThrow('cannot also be dynamic');
	});
});

describe('the loader', () => {
	test('is a script on its own, with nothing from outside its body', () => {
		expect(() => new Function(deferredIslandLoaderScript())).not.toThrow();
		expect(
			() => new Function(deferredIslandLoaderScript(true))
		).not.toThrow();
		expect(
			deferredIslandPlaceholderHtml(greeting, '<p>wait</p>')
		).toContain('<p>wait</p><script>');
	});
});
