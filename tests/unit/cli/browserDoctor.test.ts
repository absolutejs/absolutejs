import { expect, test } from 'bun:test';
import { browserArgs } from '../../../src/cli/browserDoctor';
import { browserScenarios } from '../../../src/cli/browserScenarios';
import { defineConfig } from '../../../src/utils/defineConfig';
const target = 'http://localhost:3000/';
test('browser is opt-in and defaults to a read-only framework scan', () => {
	expect(browserArgs(['--framework-only']).probe).toBeUndefined();
	const { options, probe } = browserArgs([
		'--browser',
		target,
		'--navigate',
		'/products',
		'--arrived',
		'#loaded',
		'--ready',
		'#ready',
		'--production',
		'--json'
	]);
	expect(options).toMatchObject({
		frameworkOnly: true,
		json: true,
		production: true
	});
	expect(probe?.navigate?.href).toBe(`${target}products`);
	expect(probe?.ready).toBe('#ready');
	expect(probe?.arrived).toBe('#loaded');
	expect(browserArgs(['--browser', target, '--all']).options.all).toBe(true);
});
test('rejects ambiguous or unsafe browser requests before launching', () => {
	for (const args of [
		['--ready', 'body'],
		['--browser'],
		['--browser', 'file:///tmp/test'],
		['--browser', 'https://user:secret@example.org'],
		['--browser', target, '--browser', target],
		['--browser', target, '--fix'],
		['--browser', target, '--package', 'project'],
		['--browser', target, '--arrived', 'body'],
		['--browser', target, '--navigate', '//example.org/path'],
		['--browser', target, '--navigate', '/\\example.org/path'],
		['--browser', target, '--navigate', '/#hash'],
		['--browser', target, '--ready', '--json']
	])
		expect(() => browserArgs(args)).toThrow();
});

test('resolves names in selection order and derives the origin at runtime', () => {
	const config = defineConfig({
		doctor: {
			browser: {
				catalog: {
					path: '/catalog',
					ready: '#list',
					steps: [
						{ arrived: '#product', navigate: '/product' },
						{ navigate: '/catalog' }
					]
				},
				home: { path: '/' }
			}
		}
	});
	const { probe } = browserArgs([
		'--browser',
		target,
		'--scenario',
		'home',
		'--scenario',
		'catalog'
	]);
	expect(probe?.scenarios).toEqual(['home', 'catalog']);
	const plans = browserScenarios(config, new URL('https://ci.example'), [
		'home',
		'catalog'
	]);
	expect(plans.map((plan) => plan.name)).toEqual(['home', 'catalog']);
	expect(plans[1]?.steps[0]?.navigate.href).toBe(
		'https://ci.example/product'
	);
	expect(plans[1]?.steps[1]?.navigate.pathname).toBe('/catalog');
	expect(browserScenarios(config, new URL(target), ['all'])).toHaveLength(2);
	for (const names of [
		['missing'],
		['all', 'home'],
		['catalog', 'catalog'],
		['constructor']
	])
		expect(() =>
			browserScenarios(config, new URL(target), names)
		).toThrow();
});
test('validates all scenarios and paths before starting a browser', () => {
	for (const invalid of [
		null,
		{ path: 42 },
		{ path: '/ok', ready: '' },
		{ path: '//example.org' },
		{ path: 'https://example.org' },
		{ path: '/ok', step: [] },
		{ path: '/ok', steps: null },
		{ path: '/ok', steps: [{ navigate: '/ok#same' }] },
		{ path: '/ok', steps: [{ navigate: '//example.org' }] },
		{ path: '/ok', steps: [{ arrived: 42, navigate: '/other' }] },
		{ path: '/ok', steps: [{ arrive: '#typo', navigate: '/other' }] }
	])
		expect(() =>
			browserScenarios(
				{ doctor: { browser: { good: { path: '/' }, invalid } } },
				new URL(target),
				['good']
			)
		).toThrow();
	for (const args of [
		['--scenario', 'home'],
		['--browser', target, '--scenario'],
		['--browser', `${target}start`, '--scenario', 'home'],
		['--browser', target, '--scenario', 'all', '--ready', 'body'],
		['--browser', target, '--scenario', 'all', '--fix']
	])
		expect(() => browserArgs(args)).toThrow();
});

test('live reports require opt-in on a single local scenario', () => {
	const flag = '--probe-observability';
	expect(
		browserArgs(['--browser', target, '--scenario', 'observability']).probe
			?.probeObservability
	).toBeUndefined();
	expect(
		browserArgs(['--browser', target, flag]).probe?.probeObservability
	).toBe(true);
	for (const args of [
		[flag],
		['--browser', 'https://example.com', flag],
		['--browser', target, flag, '--scenario', 'all'],
		['--browser', target, flag, flag],
		['--browser', target, flag, '--scenario', 'a', '--scenario', 'b']
	])
		expect(() => browserArgs(args)).toThrow();
});
