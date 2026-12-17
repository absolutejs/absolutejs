import { expect, test } from 'bun:test';
import { browserScenarios } from '../../../src/cli/browserScenarios';
import {
	browserChecks,
	runBrowserJourneys
} from '../../../src/cli/browserDoctor';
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

test('a failed step stops that journey and the next scenario has fresh storage', async () => {
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			const html =
				path === '/clean'
					? '<script>if(localStorage.getItem("first"))throw Error("leak")</script>'
					: "<a href=\"/first\" onclick=\"event.preventDefault();localStorage.setItem('first','yes');history.pushState({},'',this.href)\">Start</a>";

			return new Response(html, {
				headers: { 'content-type': 'text/html' }
			});
		}
	});
	try {
		const plans = browserScenarios(
			{
				doctor: {
					browser: {
						broken: {
							path: '/',
							steps: [
								{ navigate: '/first' },
								{ navigate: '/absent' },
								{ navigate: '/never' }
							]
						},
						clean: { path: '/clean' }
					}
				}
			},
			server.url,
			['all']
		);
		const checks = await runBrowserJourneys(plans);
		expect(checks.filter((entry) => entry.status === 'fail')).toEqual([
			expect.objectContaining({ scenario: 'broken', step: 2 })
		]);
		expect(checks).toContainEqual(
			expect.objectContaining({
				label: 'clean / Browser runtime',
				scenario: 'clean',
				status: 'ok'
			})
		);
		expect(checks).not.toContainEqual(expect.objectContaining({ step: 3 }));
	} finally {
		server.stop(true);
	}
}, 30000);

// Synthetic wire responses exercise the browser boundary without external services.
const exerciseProbe = async (mode: string) => {
	const script = `
window.addEventListener('error',event=>{
const input=document.querySelector('input');
const send=(name,data)=>fetch('/api/observability/'+name,{method:'POST',body:JSON.stringify(data),headers:{'content-type':'application/json'}});
send('errors',{project:'test',events:[{message:event.message,replayId:'one'}]});
send('replays',{manifest:{project:'test',replayId:'one'},chunks:[{events:[
{data:{source:0,adds:[{node:{tagName:'input',id:42,attributes:{id:input.id}}}]}},
{data:{source:5,id:42,text:${mode === 'leak' ? 'input.value' : "'*'.repeat(input.value.length)"}}}
]}]});
});`;
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path.endsWith('/errors'))
				return Response.json({ accepted: 1, project: 'test' });
			if (path.endsWith('/replays'))
				return Response.json({
					accepted: 1,
					replayId: mode === 'mismatch' ? 'other' : 'one'
				});

			return new Response(
				`<!doctype html><body><script>${script}</script></body>`,
				{ headers: { 'content-type': 'text/html' } }
			);
		}
	});
	try {
		const checks = await browserChecks({
			probeObservability: true,
			url: server.url
		});
		expect(JSON.stringify(checks)).not.toContain('abs-probe-');

		return checks.find((check) => check.label === 'Observability probe');
	} finally {
		server.stop(true);
	}
};
test('live reporting requires matching uploads and a masked test input', async () => {
	expect((await exerciseProbe('good'))?.status).toBe('ok');
	expect(await exerciseProbe('leak')).toMatchObject({
		detail: expect.stringContaining('unmasked'),
		status: 'fail'
	});
	expect((await exerciseProbe('mismatch'))?.status).toBe('fail');
}, 60000);
