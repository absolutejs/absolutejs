import { expect, test } from 'bun:test';
import { browserChecks } from '../../../src/cli/browserDoctor';
test('Doctor catches runtime, network and island errors without revealing private content', async () => {
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch(request) {
			if (new URL(request.url).pathname !== '/')
				return new Response('PRIVATE_MARKER', { status: 404 });

			return new Response(
				'<div data-island="true" data-error="PRIVATE_MARKER"></div><script src="/missing.js?PRIVATE_MARKER"></script><script>throw Error("PRIVATE_MARKER")</script>',
				{ headers: { 'content-type': 'text/html' } }
			);
		}
	});
	try {
		const checks = await browserChecks({ url: server.url });
		expect(JSON.stringify(checks)).not.toContain('PRIVATE_MARKER');
		for (const label of [
			'Browser assets',
			'Browser runtime',
			'Browser hydration'
		])
			expect(checks).toContainEqual(
				expect.objectContaining({ label, status: 'fail' })
			);
	} finally {
		server.stop(true);
	}
}, 30000);
test('Doctor detects a full document load even when the address is correct', async () => {
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch() {
			return new Response('<a href="/next">Next</a>', {
				headers: { 'content-type': 'text/html' }
			});
		}
	});
	try {
		const checks = await browserChecks({
			navigate: new URL('/next', server.url),
			url: server.url
		});
		expect(checks).toContainEqual(
			expect.objectContaining({
				detail: expect.stringContaining('new document'),
				label: 'Client navigation',
				status: 'fail'
			})
		);
	} finally {
		server.stop(true);
	}
}, 30000);
