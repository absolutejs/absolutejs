import { describe, expect, test } from 'bun:test';
import { NotFound } from 'elysia';
import { answerPageSignal, pageSignalOf } from '../../../src/core/pageSignal';
import { NextNavigationSignal } from '../../../src/next/navigation';
import { PAGE_SIGNAL } from '../../../src/utils/pageSignalKey';

describe('page signals', () => {
	test("Elysia's NotFound and Next's notFound() are a not-found", () => {
		expect(pageSignalOf(new NotFound())).toEqual({ kind: 'not-found' });
		expect(pageSignalOf(new NextNavigationSignal('not-found'))).toEqual({
			kind: 'not-found'
		});
		expect(() =>
			answerPageSignal(new NextNavigationSignal('not-found'))
		).toThrow(NotFound);
	});

	test("Next's redirect() answers with the redirect", () => {
		const response = answerPageSignal(
			new NextNavigationSignal('redirect', '/moved', 308)
		);
		expect(response?.status).toBe(308);
		expect(response?.headers.get('location')).toBe('/moved');
	});

	test('anything else, or a malformed signal, is not one', () => {
		expect(pageSignalOf(new Error('boom'))).toBeUndefined();
		expect(pageSignalOf('boom')).toBeUndefined();
		expect(answerPageSignal(new Error('boom'))).toBeUndefined();
		const badStatus: Record<symbol, unknown> = {
			[PAGE_SIGNAL]: { kind: 'redirect', location: '/x', status: 200 }
		};
		expect(pageSignalOf(badStatus)).toBeUndefined();
	});
});
