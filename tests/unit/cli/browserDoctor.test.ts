import { expect, test } from 'bun:test';
import { browserArgs } from '../../../src/cli/browserDoctor';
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
