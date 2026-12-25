import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test
} from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	inlineStylesheetsInHead,
	setInlineStylesheets,
	withInlinedStylesheets
} from '../../../src/core/inlineStylesheets';

let buildDirectory = '';
const settings = () => ({ buildDirectory, maxBytes: 1_000 });

beforeAll(() => {
	buildDirectory = mkdtempSync(join(tmpdir(), 'inline-stylesheets-'));
	mkdirSync(join(buildDirectory, 'assets', 'css'), { recursive: true });
	writeFileSync(
		join(buildDirectory, 'assets', 'css', 'page.abc123.css'),
		'body{color:red}'
	);
	writeFileSync(
		join(buildDirectory, 'assets', 'css', 'fonts.abc123.css'),
		"@font-face{src:url(../fonts/a.woff2)}.x{background:url('/img/b.png')}.y{background:url(data:image/png;base64,AA)}"
	);
	writeFileSync(
		join(buildDirectory, 'assets', 'css', 'big.abc123.css'),
		`.a{content:"${'x'.repeat(2_000)}"}`
	);
	writeFileSync(
		join(buildDirectory, 'assets', 'css', 'closes.abc123.css'),
		'.a::after{content:"</style>"}'
	);
	writeFileSync(
		join(buildDirectory, 'assets', 'css', 'imports.abc123.css'),
		'@import "./other.css";'
	);
	writeFileSync(join(buildDirectory, 'secret.txt'), 'no');
});

afterAll(() => rmSync(buildDirectory, { force: true, recursive: true }));
afterEach(() => setInlineStylesheets(undefined, buildDirectory));

const head = (links: string) =>
	`<!doctype html><html><head><title>t</title>${links}</head>`;

describe('inlineStylesheetsInHead', () => {
	test('puts a small local stylesheet in a style element and switches the link off', () => {
		const out = inlineStylesheetsInHead(
			head('<link rel="stylesheet" href="/assets/css/page.abc123.css">'),
			settings()
		);
		// The link element stays (a React page hydrates it) but never applies.
		expect(out).toContain(
			'<style>body{color:red}</style><link media="not all" rel="stylesheet" href="/assets/css/page.abc123.css">'
		);
	});

	test('carries the nonce and a media query', () => {
		const out = inlineStylesheetsInHead(
			head(
				'<link rel="stylesheet" media="print" href="/assets/css/page.abc123.css">'
			),
			settings(),
			'n0nce'
		);
		expect(out).toContain(
			'<style nonce="n0nce" media="print">body{color:red}</style><link media="not all" rel="stylesheet" href="/assets/css/page.abc123.css">'
		);
	});

	test('rebases relative urls against the stylesheet and leaves absolute ones', () => {
		const out = inlineStylesheetsInHead(
			head('<link rel="stylesheet" href="/assets/css/fonts.abc123.css">'),
			settings()
		);
		expect(out).toContain('url(/assets/fonts/a.woff2)');
		expect(out).toContain("url('/img/b.png')");
		expect(out).toContain('url(data:image/png;base64,AA)');
	});

	test('leaves links it must not or cannot inline', () => {
		const links = [
			'<link rel="stylesheet" href="/assets/css/big.abc123.css">',
			'<link rel="stylesheet" href="/assets/css/closes.abc123.css">',
			'<link rel="stylesheet" href="/assets/css/imports.abc123.css">',
			'<link rel="stylesheet" href="/assets/css/missing.css">',
			'<link rel="stylesheet" href="https://cdn.example/x.css">',
			'<link rel="stylesheet" href="//cdn.example/x.css">',
			'<link rel="stylesheet" href="/../secret.txt">',
			'<link rel="stylesheet" integrity="sha384-x" href="/assets/css/page.abc123.css">',
			'<link rel="stylesheet" precedence="default" href="/assets/css/page.abc123.css">',
			'<link rel="stylesheet" data-island-style="X" href="/assets/css/page.abc123.css">',
			'<link rel="preload" as="style" href="/assets/css/page.abc123.css">'
		];
		const input = head(links.join(''));
		expect(inlineStylesheetsInHead(input, settings())).toBe(input);
	});
});

describe('withInlinedStylesheets', () => {
	const page = (body: string, type = 'text/html; charset=utf-8') =>
		new Response(body, { headers: { 'content-type': type } });

	test('does nothing unless configured', async () => {
		const html = head(
			'<link rel="stylesheet" href="/assets/css/page.abc123.css">'
		);
		const response = withInlinedStylesheets(page(html));
		expect(await response.text()).toBe(html);
	});

	test('inlines into a streamed page whose head spans chunks', async () => {
		setInlineStylesheets({ maxBytes: 1_000 }, buildDirectory);
		const encoder = new TextEncoder();
		const parts = [
			'<!doctype html><html><head><link rel="style',
			'sheet" href="/assets/css/page.abc123.css"></he',
			'ad><body>hello</body></html>'
		];
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				parts.forEach((part) =>
					controller.enqueue(encoder.encode(part))
				);
				controller.close();
			}
		});
		const response = withInlinedStylesheets(
			new Response(body, {
				headers: {
					'content-length': '999',
					'content-type': 'text/html'
				}
			})
		);
		expect(response.headers.has('content-length')).toBe(false);
		expect(await response.text()).toBe(
			'<!doctype html><html><head><style>body{color:red}</style><link media="not all" rel="stylesheet" href="/assets/css/page.abc123.css"></head><body>hello</body></html>'
		);
	});

	test('leaves responses that are not HTML pages', async () => {
		setInlineStylesheets(true, buildDirectory);
		const html = head(
			'<link rel="stylesheet" href="/assets/css/page.abc123.css">'
		);
		expect(
			await withInlinedStylesheets(page(html, 'application/json')).text()
		).toBe(html);
		const failed = new Response(html, {
			headers: { 'content-type': 'text/html' },
			status: 500
		});
		expect(await withInlinedStylesheets(failed).text()).toBe(html);
	});
});
