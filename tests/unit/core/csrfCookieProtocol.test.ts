import { expect, test } from 'bun:test';
import { attachCsrfCookie } from '../../../src/core/formActionFlash';

test('a JSON response without a minted cookie skips protocol detection', () => {
	const request = new Request('http://localhost/api');
	let reads = 0;
	Object.defineProperty(request, 'url', {
		get() {
			reads++;

			return 'http://localhost/api';
		}
	});

	expect(attachCsrfCookie(request, Response.json({}))).toBeUndefined();
	expect(reads).toBe(0);
});
