import { describe, expect, test } from 'bun:test';
import { redirect } from '../../../src/svelte/router/guards';
import { createSvelteRouterSsr } from '../../../src/svelte/routerSsr';
import type { SvelteRouterSsrState } from '../../../types/svelteRouter';

/* The page handler's side of the Svelte router: guards queued by a render
 * pass run before the next one, lazy route loads are awaited, and a guard
 * decision becomes the response. */

const stateOf = (ssr: ReturnType<typeof createSvelteRouterSsr>) => {
	const state = ssr.context.get(Symbol.for('absolutejs.svelte-router.ssr'));
	if (!isState(state)) throw new Error('missing router SSR state');

	return state;
};

const isState = (value: unknown): value is SvelteRouterSsrState =>
	typeof value === 'object' && value !== null && 'afterRender' in value;

const FakeComponent = () => ({});

describe('createSvelteRouterSsr', () => {
	test('a page without a router settles after one pass', async () => {
		const ssr = createSvelteRouterSsr(undefined);

		expect(await ssr.settle()).toBe(false);
		expect(ssr.response()).toBeUndefined();
		expect(ssr.bootstrapScript()).toBe('');
	});

	test('a lazy route load asks for another pass and records its source', async () => {
		const ssr = createSvelteRouterSsr(undefined);
		const state = stateOf(ssr);
		state.load('/editor', async () => ({
			__ABSOLUTE_SVELTE_SOURCE__: 'src/Editor.svelte',
			default: FakeComponent
		}));
		// A second registration of the same route doesn't load twice.
		state.load('/editor', () => Promise.reject(new Error('loaded twice')));

		expect(await ssr.settle()).toBe(true);
		expect(state.resolved.get('/editor')).toEqual({
			component: FakeComponent,
			source: 'src/Editor.svelte'
		});
		expect(await ssr.settle()).toBe(false);
		expect(ssr.bootstrapScript()).toBe(
			'window.__ABS_SVELTE_LAZY_ROUTES__={"/editor":"src/Editor.svelte"};'
		);
	});

	test('a failed lazy load is recorded as an error', async () => {
		const ssr = createSvelteRouterSsr(undefined);
		const state = stateOf(ssr);
		const failure = new Error('chunk missing');
		state.load('/broken', () => Promise.reject(failure));
		state.load('/not-a-component', async () => ({ default: 42 }));
		await ssr.settle();

		expect(state.resolved.get('/broken')).toEqual({ error: failure });
		expect(state.resolved.get('/not-a-component')).toHaveProperty('error');
		expect(ssr.bootstrapScript()).toBe('');
	});

	test('guards run in order; a redirect ends the render with a 302', async () => {
		const ssr = createSvelteRouterSsr(new Request('http://localhost/x'));
		const state = stateOf(ssr);
		const ran: string[] = [];
		state.afterRender(async () => {
			ran.push('outer');
			state.setOutcome({ kind: 'redirect', location: '/login' });
		});
		state.afterRender(async () => {
			ran.push('inner');
		});
		state.load('/x', async () => ({ default: FakeComponent }));

		expect(await ssr.settle()).toBe(false);
		expect(ran).toEqual(['outer', 'inner']);
		const response = ssr.response();
		expect(response?.status).toBe(302);
		expect(response?.headers.get('location')).toBe('/login');
	});

	test('the first decision wins and a cancel is a 403', async () => {
		const ssr = createSvelteRouterSsr(undefined);
		const state = stateOf(ssr);
		state.setOutcome({ kind: 'cancel' });
		state.setOutcome({ kind: 'redirect', location: '/ignored' });

		expect(ssr.response()?.status).toBe(403);
	});

	test('a route load runs after the guards and its data goes to the browser', async () => {
		const ssr = createSvelteRouterSsr(undefined);
		const state = stateOf(ssr);
		const order: string[] = [];
		state.afterRender(async () => {
			order.push('guard');
		});
		state.loadData('/posts/:id\u0000/posts/7', () => {
			order.push('load');

			return { title: '</script><script>alert(1)</script>' };
		});

		expect(order).toEqual([]);
		expect(await ssr.settle()).toBe(true);
		expect(order).toEqual(['guard', 'load']);
		expect(state.routeData.get('/posts/:id\u0000/posts/7')).toEqual({
			data: { title: '</script><script>alert(1)</script>' }
		});
		const script = ssr.bootstrapScript();
		expect(script).toStartWith('window.__ABS_SVELTE_ROUTE_DATA__=');
		// A string cannot end the script the data travels in.
		expect(script).not.toContain('</script>');
		expect(await ssr.settle()).toBe(false);
	});

	test('a route load that redirects answers the request with a 302', async () => {
		const ssr = createSvelteRouterSsr(undefined);
		const state = stateOf(ssr);
		state.loadData('/private', () => {
			throw redirect('/login');
		});

		expect(await ssr.settle()).toBe(false);
		expect(ssr.response()?.status).toBe(302);
		expect(ssr.response()?.headers.get('location')).toBe('/login');
	});

	test('a returned redirect redirects too; a load that throws is kept as its error', async () => {
		const ssr = createSvelteRouterSsr(undefined);
		const state = stateOf(ssr);
		const failure = new Error('broke');
		state.loadData('/broken', () => {
			throw failure;
		});

		expect(await ssr.settle()).toBe(true);
		expect(state.routeData.get('/broken')).toEqual({ error: failure });
		// An error is not sent: the browser loads that route again.
		expect(ssr.bootstrapScript()).toBe('');
		state.setStatus(404);
		state.setStatus(500);
		expect(ssr.status()).toBe(404);

		const redirected = createSvelteRouterSsr(undefined);
		stateOf(redirected).loadData('/old', () => redirect('/new'));
		expect(await redirected.settle()).toBe(false);
		expect(redirected.response()?.headers.get('location')).toBe('/new');
	});

	test('a guard that redirects stops the route loads from running', async () => {
		const ssr = createSvelteRouterSsr(undefined);
		const state = stateOf(ssr);
		let loaded = false;
		state.afterRender(async () => {
			state.setOutcome({ kind: 'redirect', location: '/login' });
		});
		state.loadData('/account', () => {
			loaded = true;

			return {};
		});

		expect(await ssr.settle()).toBe(false);
		expect(loaded).toBe(false);
	});
});
