import { expect, test } from 'bun:test';
import { locationHeader } from '../../../src/cli/aotLocations';
import { projectFrame } from '../../../src/core/aotLocations';

test('AOT project positions include the loader header and omit source text', () => {
	const map = JSON.stringify({
		mappings: 'AAEI',
		names: [],
		sources: ['../fault.ts'],
		sourcesContent: ['private text'],
		version: 3
	});
	const source = `//# sourceMappingURL=data:application/json;base64,${Buffer.from(
		map
	).toString('base64')}`;
	const header = locationHeader(
		'dist/server.js',
		source,
		JSON.stringify({
			mappings: ';EAAA',
			names: [],
			sources: ['input.js'],
			version: 3
		}),
		6
	);
	expect(header).toContain('fault.ts');
	expect(header).not.toContain('private text');
	expect(header).not.toContain(process.cwd());
	expect(locationHeader('dist/server.js', '', map, 6)).toBe('');
	const key = Symbol.for('absolutejs.aot.locations');
	const tables = new Map([
		['./dist/server.js', JSON.stringify({ 8: [[3, 'fault.ts', 3, 5]] })]
	]);
	const previous = Object.getOwnPropertyDescriptor(globalThis, key);
	try {
		Object.defineProperty(globalThis, key, {
			configurable: true,
			value: tables
		});
		const error = new Error();
		error.stack = 'Error\n    at fail (./dist/server.js:8:2)';
		expect(projectFrame(error)).toBeUndefined();
		error.stack = 'Error\n    at fail (./dist/server.js:8:3)';
		expect(projectFrame(error)).toBe('fault.ts:3:5');
		Object.defineProperty(error, 'stack', {
			get() {
				throw new Error('custom formatter');
			}
		});
		expect(projectFrame(error)).toBeUndefined();
	} finally {
		if (previous) Object.defineProperty(globalThis, key, previous);
		else Reflect.deleteProperty(globalThis, key);
	}
});
