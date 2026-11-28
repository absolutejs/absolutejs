import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';

GlobalRegistrator.register();

afterAll(() => GlobalRegistrator.unregister());

const { reloadsServerOnlyPage } =
	await import('../../../src/dev/client/serverOnlyPage');

/* Dev: on a page rendered with `client: 'none'`, an update to the page's
 * framework has no app to apply to, so the page reloads. Updates for
 * another framework, CSS-only updates and island updates take their usual
 * paths. */

const markPage = (framework: string, serverOnly: boolean) => {
	Reflect.set(window, '__HMR_FRAMEWORK__', framework);
	Reflect.set(window, '__ABSOLUTE_SERVER_ONLY_PAGE__', serverOnly);
};

afterEach(() => {
	Reflect.deleteProperty(window, '__HMR_FRAMEWORK__');
	Reflect.deleteProperty(window, '__ABSOLUTE_SERVER_ONLY_PAGE__');
});

describe('a server-only page in dev', () => {
	test('reloads for an update to its own framework', () => {
		markPage('svelte', true);
		expect(reloadsServerOnlyPage({ data: {}, type: 'svelte-update' })).toBe(
			true
		);
		markPage('angular', true);
		expect(
			reloadsServerOnlyPage({
				data: {},
				type: 'angular:component-update'
			})
		).toBe(true);
	});

	test('lets a CSS-only update swap the stylesheet in place', () => {
		markPage('svelte', true);
		expect(
			reloadsServerOnlyPage({
				data: { updateType: 'css-only' },
				type: 'svelte-update'
			})
		).toBe(false);
	});

	test('ignores another framework’s updates and island updates', () => {
		markPage('react', true);
		expect(reloadsServerOnlyPage({ data: {}, type: 'svelte-update' })).toBe(
			false
		);
		expect(reloadsServerOnlyPage({ data: {}, type: 'island-update' })).toBe(
			false
		);
	});

	test('a page that hydrates is not one', () => {
		markPage('react', false);
		expect(reloadsServerOnlyPage({ data: {}, type: 'react-update' })).toBe(
			false
		);
	});
});
