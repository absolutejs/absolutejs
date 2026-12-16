import { describe, expect, test } from 'bun:test';
import { loaderFor } from '../../../../src/dev/hot/plugin';

describe('the hot plugin loader', () => {
	test('parses .js as JSX, as Bun and the production build do', () => {
		expect(loaderFor('/app/components/Pixel.js')).toBe('jsx');
		expect(loaderFor('/app/lib/data.mjs')).toBe('js');
		expect(loaderFor('/app/lib/data.ts')).toBe('ts');
	});
});
