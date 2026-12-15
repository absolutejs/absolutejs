import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REACT_SERVER_RUNTIME_FILE } from '../../../src/react/serverComponents/constants';
import { reactServerFileRoute } from '../../../src/react/serverComponents/fileRoute';

/* What an RSC file route hands its page: the props `load` returned, plus
 * Next App Router's `params` and `searchParams`, each a promise of the
 * value that is also the value. Rendered through a stand-in page bundle
 * and renderer that write down the props instead of rendering them. */

let dir = '';
let pageBundle = '';

const PAGE_BUNDLE = `export const clientManifest = {};
export const Page = () => null;
export const createElement = (type, props) => ({ props, type });
export const renderToReadableStream = (model) => {
	globalThis.__rscRouteTestModel = model;

	return new Response('flight').body;
};
`;

const RENDERER = `export const renderHtml = async () =>
	new Response('<!DOCTYPE html><html><head></head><body>page</body></html>').body;
`;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), 'absolutejs-rsc-route-'));
	pageBundle = join(dir, 'RoutePostabc123.js');
	await Promise.all([
		writeFile(pageBundle, PAGE_BUNDLE),
		writeFile(join(dir, 'renderer.js'), RENDERER),
		writeFile(
			join(dir, REACT_SERVER_RUNTIME_FILE),
			JSON.stringify({
				client: '/react/rsc/client.js',
				ssr: 'renderer.js'
			})
		)
	]);
});

afterAll(async () => {
	if (dir) await rm(dir, { force: true, recursive: true });
});

type RecordedProps = {
	params: Promise<Record<string, string>> & Record<string, string>;
	post: string;
	searchParams: Promise<Record<string, string | string[]>> &
		Record<string, string | string[]>;
};

const isRecordedProps = (value: unknown): value is RecordedProps =>
	typeof value === 'object' &&
	value !== null &&
	'params' in value &&
	'searchParams' in value;

const recordedProps = () => {
	const model: unknown = Reflect.get(globalThis, '__rscRouteTestModel');
	const props: unknown =
		typeof model === 'object' && model !== null
			? Reflect.get(model, 'props')
			: undefined;
	if (!isRecordedProps(props)) throw new Error('no props were rendered');

	return props;
};

describe('reactServerFileRoute', () => {
	test('renders the route bundle with load props, params and searchParams', async () => {
		const route = reactServerFileRoute<
			'/blog/:slug',
			{ default: (props: { post?: string }) => unknown },
			undefined
		>({
			name: 'RoutePostabc123',
			path: '/blog/:slug',
			source: 'rsc/routes/blog/[slug].tsx'
		});
		const response = await route.render({
			manifest: { RoutePostabc123RSC: pageBundle },
			params: { slug: 'hello' },
			props: { post: 'Hello' },
			request: new Request(
				'http://localhost/blog/hello?tag=a&tag=b&page=2'
			)
		});
		const props = recordedProps();

		expect(route.framework).toBe('react-server');
		expect(response.status).toBe(200);
		expect(await response.text()).toContain('page');
		expect(props.post).toBe('Hello');
		// Next 15: awaited. Next 14: read directly. Both are the same value.
		expect(await props.params).toEqual({ slug: 'hello' });
		expect(props.params.slug).toBe('hello');
		expect(await props.searchParams).toEqual({
			page: '2',
			tag: ['a', 'b']
		});
		expect(props.searchParams.page).toBe('2');
	});
});
