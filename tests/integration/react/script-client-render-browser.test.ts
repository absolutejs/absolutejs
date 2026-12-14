import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { openPage, type BrowserSession } from '../../helpers/browser';
import { scriptTag } from '../../../src/utils/scriptAttributes';
import { Page } from '../../fixtures/react-script-client/page';

/* `<Script>` rendered by React in the browser.
 *
 * A `<script>` React creates never runs (browsers don't run script
 * elements made through innerHTML, which is how React makes them), and
 * React 19.3 says so in the console: "Encountered a script tag while
 * rendering React component". Studio's builder hit it on a site whose
 * layout used `<Script>` for its theme boot (2026-12-14).
 *
 * A tag sent with the page must still be adopted as it is, keep its
 * identity and run once; a tag first rendered in the browser must run,
 * once, unless a tag with its identity is already in the page. */

const fixture = resolve(
	import.meta.dir,
	'..',
	'..',
	'fixtures',
	'react-script-client'
);
let server: ReturnType<typeof Bun.serve> | undefined;
let session: BrowserSession | undefined;
let outdir = '';
const consoleLines: string[] = [];

beforeAll(async () => {
	outdir = await mkdtemp(join(tmpdir(), 'react-script-client-'));
	const built = await Bun.build({
		define: { 'process.env.NODE_ENV': '"development"' },
		entrypoints: [join(fixture, 'client.tsx')],
		outdir,
		target: 'browser'
	});
	if (!built.success)
		throw new AggregateError(built.logs, 'client build failed');
	const html = renderToString(createElement(Page))
		// A tag the server sent for "shared", as another part of the page would: the browser copy must not run it again.
		.replace(
			'</head>',
			`${scriptTag({ code: 'window.__runs = window.__runs || {}; window.__runs.shared = (window.__runs.shared || 0) + 1;', id: 'shared' })}</head>`
		);
	server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: (request) => {
			const { pathname } = new URL(request.url);
			if (pathname === '/client.js')
				return new Response(Bun.file(join(outdir, 'client.js')), {
					headers: { 'content-type': 'text/javascript' }
				});
			if (pathname === '/external.js')
				return new Response(
					'window.__external = (window.__external || 0) + 1;',
					{ headers: { 'content-type': 'text/javascript' } }
				);

			return new Response(`<!DOCTYPE html>${html}`, {
				headers: { 'content-type': 'text/html' }
			});
		}
	});
	session = await openPage(`http://127.0.0.1:${server.port}/`, {
		consoleLog: (message) => consoleLines.push(message)
	});
	await session.page.waitForSelector('#again');
	await session.page.click('#again');
	await session.page.waitForFunction(
		() => document.querySelector('#again')?.textContent === 'render 2'
	);
	await session.page.waitForFunction(
		() => Reflect.get(window, '__external') !== undefined
	);
}, 60_000);

afterAll(async () => {
	await session?.close();
	server?.stop(true);
	await rm(outdir, { force: true, recursive: true });
});

const runs = async () =>
	(await session?.page.evaluate(() => ({
		external: Reflect.get(window, '__external'),
		...Reflect.get(window, '__runs')
	}))) as Record<string, number>;

describe('<Script> rendered by React in the browser', () => {
	test('a tag sent with the page is adopted as it is: it ran once and keeps its identity', async () => {
		expect((await runs()).hydrated).toBe(1);
		const tag = await session?.page.evaluate(() => {
			const element = document.querySelector(
				'script[data-absolute-script="hydrated"]'
			);

			return (
				element && {
					pending: element.hasAttribute(
						'data-absolute-script-pending'
					),
					type: element.getAttribute('type')
				}
			);
		});
		expect(tag).toEqual({ pending: false, type: null });
		expect(
			consoleLines.filter(
				(line) =>
					line.includes('recoverable') || line.includes('hydrat')
			)
		).toEqual([]);
	});

	test('a tag first rendered in the browser runs, once, across a re-render', async () => {
		const counts = await runs();
		expect(counts.fresh).toBe(1);
		expect(counts.anonymous).toBe(1);
		expect(counts.external).toBe(1);
		const identities = await session?.page.evaluate(() =>
			[...document.querySelectorAll('script[data-absolute-script]')].map(
				(element) => element.getAttribute('data-absolute-script')
			)
		);
		// The tags that run carry the identity; the inert placeholders don't.
		expect(
			identities?.filter((identity) => identity === 'fresh')
		).toHaveLength(1);
	});

	test('a script whose identity is already in the page is not run again', async () => {
		expect((await runs()).shared).toBe(1);
	});

	test('a data block stays as written', async () => {
		const type = await session?.page.evaluate(
			() =>
				document.querySelectorAll('script[type="application/ld+json"]')
					.length
		);
		expect(type).toBe(1);
	});
});
