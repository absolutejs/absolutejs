import { afterEach, describe, expect, test } from 'bun:test';
import { redirect, useRouter } from '../../../src/next/navigation';
import { Router } from '../../../src/next/router';

const saved = process.env.ABSOLUTE_BASE_PATH;
afterEach(() => {
	if (saved === undefined) delete process.env.ABSOLUTE_BASE_PATH;
	else process.env.ABSOLUTE_BASE_PATH = saved;
	Reflect.deleteProperty(globalThis, 'window');
});

const fakeWindow = (pathname: string) => {
	const visited: string[] = [];
	Reflect.set(globalThis, 'window', {
		__ABSOLUTE_BASE_PATH__: '/docs',
		location: {
			pathname,
			search: '',
			assign: (url: string) => visited.push(url),
			replace: (url: string) => visited.push(`replace ${url}`)
		}
	});

	return visited;
};

describe("Next's routers under basePath", () => {
	test('router.push and replace go to the route under the prefix', async () => {
		const visited = fakeWindow('/docs/a');
		await Router.push('/about');
		await Router.replace({
			pathname: '/blog/[slug]',
			query: { slug: 'x' }
		});
		useRouter().push('/app-router');
		expect(visited).toEqual([
			'/docs/about',
			'replace /docs/blog/x',
			'/docs/app-router'
		]);
	});

	test('asPath and pathname leave the prefix off, as Next does', () => {
		fakeWindow('/docs/blog/x');
		expect(Router.asPath).toBe('/blog/x');
		expect(Router.pathname).toBe('/blog/x');
	});

	test('a server redirect names the address under the prefix', () => {
		process.env.ABSOLUTE_BASE_PATH = '/docs';
		expect(() => redirect('/login')).toThrow('NEXT_REDIRECT /docs/login');
	});
});
