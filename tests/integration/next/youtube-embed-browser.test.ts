import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { openPage, type BrowserSession } from '../../helpers/browser';
import { Page } from '../../fixtures/next-youtube/page';

/* `YouTubeEmbed` from `@next/third-parties` is a facade until it is
 * clicked, as Next's (`lite-youtube-embed`) is: the thumbnail and a play
 * button, then the player, playing. YouTube is never reached here; its
 * requests are recorded and refused. */

const fixture = resolve(
	import.meta.dir,
	'..',
	'..',
	'fixtures',
	'next-youtube'
);
let server: ReturnType<typeof Bun.serve> | undefined;
let session: BrowserSession | undefined;
let outdir = '';
const youtube: string[] = [];
const errors: string[] = [];
const html = renderToString(createElement(Page));

beforeAll(async () => {
	outdir = await mkdtemp(join(tmpdir(), 'next-youtube-'));
	const built = await Bun.build({
		define: { 'process.env.NODE_ENV': '"development"' },
		entrypoints: [join(fixture, 'client.tsx')],
		outdir,
		target: 'browser'
	});
	if (!built.success)
		throw new AggregateError(built.logs, 'client build failed');
	server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: (request) =>
			new URL(request.url).pathname === '/client.js'
				? new Response(Bun.file(join(outdir, 'client.js')), {
						headers: { 'content-type': 'text/javascript' }
					})
				: new Response(`<!DOCTYPE html>${html}`, {
						headers: { 'content-type': 'text/html' }
					})
	});
	session = await openPage(`http://127.0.0.1:${server.port}/`, {
		onPage: (page) => {
			void page.route(/youtube|ytimg|google\.com/, (route) => {
				youtube.push(route.request().url());

				return route.abort();
			});
			page.on('pageerror', (error) => errors.push(error.message));
			page.on('console', (message) => {
				if (message.text().startsWith('recoverable'))
					errors.push(message.text());
			});
		}
	});
}, 60_000);

afterAll(async () => {
	await session?.close();
	server?.stop(true);
	await rm(outdir, { force: true, recursive: true });
});

describe('YouTubeEmbed', () => {
	test('is sent as a link to the video, with its thumbnail, and no player', () => {
		expect(html).toContain(
			'href="https://www.youtube.com/watch?v=ogfYd705cRs"'
		);
		expect(html).toContain('aria-label="Play the demo"');
		expect(html).toContain('i.ytimg.com/vi/ogfYd705cRs/hqdefault.jpg');
		expect(html).toContain('border-radius:8px');
		expect(html).not.toContain('<iframe');
	});

	test('loads nothing of YouTube but the thumbnail until it is clicked', () => {
		expect(
			youtube.filter((url) => !url.includes('i.ytimg.com/vi/'))
		).toEqual([]);
	});

	test('becomes the player, playing, when clicked', async () => {
		const page = session?.page;
		if (!page) throw new Error('no page');
		await page.click('a[aria-label="Play the demo"]');
		const src = await page.waitForFunction(
			() => document.querySelector('iframe')?.getAttribute('src'),
			undefined,
			{ timeout: 10_000 }
		);
		expect(await src.jsonValue()).toBe(
			'https://www.youtube-nocookie.com/embed/ogfYd705cRs?controls=0&autoplay=1'
		);
		// Still the same page: the click did not follow the link.
		expect(new URL(page.url()).pathname).toBe('/');
		expect(errors).toEqual([]);
	});
});
