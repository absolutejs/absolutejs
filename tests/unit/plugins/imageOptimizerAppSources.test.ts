import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { imageOptimizer } from '../../../src/plugins/imageOptimizer';

/* An image a route serves, optimized as Next's optimizer does: through the
 * app itself, when the URL is no file in the build directory (the Next
 * corpus: image-secure-compute's `<Image src="/image-api/frog.png">`). */

const SOURCE_IMAGE = resolve(
	import.meta.dir,
	'..',
	'..',
	'..',
	'example',
	'assets',
	'png',
	'absolutejs-temp.png'
);

const hits: Record<string, number> = {};
const seen: Record<string, string | null> = {};
const count = (name: string) => {
	hits[name] = (hits[name] ?? 0) + 1;
};
let buildDir = '';
let png: Buffer;
let app: { stop: () => Promise<void> | void } | undefined;
let origin = '';

beforeAll(async () => {
	buildDir = await mkdtemp(join(tmpdir(), 'absolute-image-app-'));
	png = await readFile(SOURCE_IMAGE);
	const image = () =>
		new Response(new Uint8Array(png), {
			headers: { 'content-type': 'image/png' }
		});
	const server = new Elysia()
		.use(imageOptimizer(undefined, buildDir))
		.get('/image-api/frog.png', ({ request }) => {
			count('frog');
			seen.cookie = request.headers.get('cookie');
			seen.authorization = request.headers.get('authorization');

			return image();
		})
		.get('/image-api/private.png', () => {
			count('private');
			const response = image();
			response.headers.set('cache-control', 'private, max-age=60');

			return response;
		})
		.get('/image-api/text.png', () => 'not an image')
		.get('/image-api/missing.png', ({ status }) => status(404, 'missing'))
		.listen(0);
	const port = server.server?.port;
	if (port === undefined) throw new Error('the app did not listen');
	origin = `http://localhost:${port}`;
	app = server;
});

afterAll(async () => {
	await app?.stop();
	await rm(buildDir, { force: true, recursive: true });
});

const optimize = (url: string, headers: Record<string, string> = {}) =>
	fetch(
		`${origin}/_absolute/image?url=${encodeURIComponent(url)}&w=640&q=75`,
		{ headers: { accept: 'image/webp', ...headers } }
	);

describe('image optimizer, an image a route serves', () => {
	test('is fetched through the app and optimized', async () => {
		const response = await optimize('/image-api/frog.png');
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toBe('image/webp');
	});

	test("is asked for without the visitor's cookie or authorization, and cached", async () => {
		const before = hits.frog ?? 0;
		const response = await optimize('/image-api/frog.png?v=2', {
			authorization: 'Bearer secret',
			cookie: 'session=secret'
		});
		expect(response.status).toBe(200);
		expect(seen).toEqual({ authorization: null, cookie: null });
		await optimize('/image-api/frog.png?v=2');
		expect(hits.frog).toBe(before + 1);
	});

	test('marked private, is optimized for each request and not cached', async () => {
		await optimize('/image-api/private.png');
		await optimize('/image-api/private.png');
		expect(hits.private).toBe(2);
	});

	test('that is not an image, or not there, is not found', async () => {
		expect((await optimize('/image-api/text.png')).status).toBe(404);
		expect((await optimize('/image-api/missing.png')).status).toBe(404);
	});

	test('never leaves the app or reaches the optimizer itself', async () => {
		expect((await optimize('//example.com/frog.png')).status).toBe(404);
		expect(
			(
				await optimize(
					'/_absolute/image?url=%2Fimage-api%2Ffrog.png&w=640&q=75'
				)
			).status
		).toBe(404);
		expect((await optimize('/image-api/../.env')).status).toBe(404);
	});
});
