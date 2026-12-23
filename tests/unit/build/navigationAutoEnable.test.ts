import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	injectNavigationScriptHtml,
	materializeNavigationScript,
	NAVIGATION_SCRIPT_PATH,
	navigationAutoEnabled,
	setNavigationAutoEnable,
	withNavigationAutoEnable
} from '../../../src/build/navigationAutoEnable';

/* `config.navigation`, as it reaches a page's client entry: the call
 * appended to the entry, and what it is called with. */

const SOURCE = 'const page = 1;';

afterEach(() => {
	// Process-wide, like the config it mirrors.
	setNavigationAutoEnable(false);
});

describe('config.navigation in a hydration index', () => {
	test('off, the entry is left as it is', () => {
		setNavigationAutoEnable(false);

		expect(navigationAutoEnabled()).toBe(false);
		expect(withNavigationAutoEnable(SOURCE)).toBe(SOURCE);
	});

	test('left out is off', () => {
		setNavigationAutoEnable(undefined);

		expect(withNavigationAutoEnable(SOURCE)).toBe(SOURCE);
	});

	test('`true` calls enableNavigation() with nothing', () => {
		setNavigationAutoEnable(true);

		const source = withNavigationAutoEnable(SOURCE);
		expect(source.startsWith(SOURCE)).toBe(true);
		expect(source).toContain('__absoluteEnableNavigation__();');
	});

	test('an object turns the layer on and is what the call is given', () => {
		setNavigationAutoEnable({ inPlace: false });

		expect(navigationAutoEnabled()).toBe(true);
		expect(withNavigationAutoEnable(SOURCE)).toContain(
			'__absoluteEnableNavigation__({"inPlace":false});'
		);
	});

	test('an empty object is on, with the defaults', () => {
		setNavigationAutoEnable({});

		expect(withNavigationAutoEnable(SOURCE)).toContain(
			'__absoluteEnableNavigation__({});'
		);
	});
});

describe('config.navigation on a static page', () => {
	const TAG = `<script type="module" src="${NAVIGATION_SCRIPT_PATH}" data-absolute-navigation-layer></script>`;

	test('the layer goes in before </head>, once', () => {
		const html =
			'<!doctype html><html><head><title>x</title></HEAD><body></body></html>';
		const once = injectNavigationScriptHtml(html);

		expect(once).toBe(
			`<!doctype html><html><head><title>x</title>${TAG}</HEAD><body></body></html>`
		);
		expect(injectNavigationScriptHtml(once)).toBe(once);
	});

	test('a page that already mentions the navigation attributes still gets it', () => {
		// The dev HMR client a page carries names `data-absolute-navigation`.
		const html =
			'<html><head><script>el.dataset.absoluteNavigation="off";/* data-absolute-navigation data-absolute-navigation-layer */</script></head></html>';

		expect(injectNavigationScriptHtml(html)).toContain(TAG);
	});

	test('a page with no head gets it first', () => {
		expect(injectNavigationScriptHtml('<p>hi</p>')).toBe(`${TAG}<p>hi</p>`);
	});

	test('the bundle calls enableNavigation() with the config options and imports nothing', async () => {
		setNavigationAutoEnable({ inPlace: false });
		const root = await mkdtemp(join(tmpdir(), 'abs-nav-script-'));
		try {
			await materializeNavigationScript({
				buildPath: join(root, 'build'),
				generatedRoot: join(root, 'generated'),
				isDev: false
			});
			const bundle = await readFile(
				join(root, 'build', NAVIGATION_SCRIPT_PATH),
				'utf8'
			);

			expect(bundle).toContain('{inPlace:!1}');
			expect(bundle).toContain('absolutejs.navigation');
			expect(bundle).not.toMatch(/\bfrom\s*["']|\bimport\s*["']/);
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	});
});
