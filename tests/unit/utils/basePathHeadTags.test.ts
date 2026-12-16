import { describe, expect, test } from 'bun:test';
import { withBasePathHeadTags } from '../../../src/utils/basePath';

describe('withBasePathHeadTags', () => {
	test('puts the import map and the prefix first in the head', () => {
		const head = withBasePathHeadTags(
			'<head data-x="1"><script type="module" src="/a.js"></script></head>',
			undefined,
			'/sub'
		);
		expect(
			head.startsWith('<head data-x="1"><script type="importmap"')
		).toBe(true);
		expect(head).toContain('window.__ABSOLUTE_BASE_PATH__="/sub"');
		expect(head.indexOf('importmap')).toBeLessThan(head.indexOf('/a.js'));
	});

	test('leaves the head alone without a prefix', () => {
		expect(withBasePathHeadTags('<head></head>', undefined, '')).toBe(
			'<head></head>'
		);
	});
});
