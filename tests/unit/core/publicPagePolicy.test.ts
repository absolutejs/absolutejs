import { expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { publicPagePolicy } from '../../../src/core/guardProbe';
import {
	absoluteRequestContext,
	recordRequestRoute
} from '../../../src/core/requestContext';

test('compiled public captures yield to live GET and HEAD guards', () => {
	const deny = () => new Response('no', { status: 403 });
	const app = new Elysia()
		.use(absoluteRequestContext)
		.get('/open', () => 'ok')
		.get('/head', () => 'ok')
		.head('/head', { beforeHandle: deny }, () => 'blocked')
		.onBeforeHandle(deny)
		.get('/private', () => 'private')
		.get('/shop/:id', () => 'item');
	const allowed = publicPagePolicy(app, recordRequestRoute);
	expect(allowed('GET', '/open')).toBe(true);
	expect(allowed('GET', '/head')).toBe(true);
	expect(allowed('HEAD', '/head')).toBe(false);
	expect(allowed('GET', '/private')).toBe(false);
	expect(allowed('HEAD', '/private')).toBe(false);
	expect(allowed('GET', '/shop/42')).toBe(false);
});
