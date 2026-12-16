import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { measurePageCosts } from '../../../src/build/pageCosts';
import { evaluatePageBudgets } from '../../../src/utils/sizeBudgets';

const root = mkdtempSync(join(tmpdir(), 'page-costs-'));
afterAll(() => rmSync(root, { force: true, recursive: true }));

const write = (path: string, contents: string) => {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), contents);
};

const FRAMEWORK = `export const render = () => ${JSON.stringify('x'.repeat(4000))};`;
const SHARED = `import { render } from "/vendor/framework.js"; export const shared = render;`;
const LAZY = `import { render } from "/vendor/framework.js"; export const chart = () => render() + ${JSON.stringify('y'.repeat(2000))};`;
const HOME = `import { shared } from "/chunks/shared.js"; const open = () => import("./chart.js"); shared(); open();`;
const ABOUT = `import { render } from "/vendor/framework.js"; render();`;

write('vendor/framework.js', FRAMEWORK);
write('chunks/shared.js', SHARED);
write('pages/chart.js', LAZY);
write('pages/Home.abc.js', HOME);
write('pages/About.def.js', ABOUT);
const PAGE_HTML = `<html><head><script src="/vendor/htmx.js"></script><script type="module" src="/pages/About.def.js?v=1"></script><script src="https://cdn.example/x.js"></script></head></html>`;
write('vendor/htmx.js', 'window.htmx = {};');
write('html/Contact.html', PAGE_HTML);
write(
	'manifest.json',
	JSON.stringify({
		About: '/server/About.js',
		AboutIndex: '/pages/About.def.js',
		Contact: join(root, 'html/Contact.html'),
		HomeCSS: '/pages/Home.css',
		HomeIndex: '/pages/Home.abc.js'
	})
);

const gz = (text: string) => gzipSync(text).byteLength;

describe('measurePageCosts', () => {
	const report = measurePageCosts(root);
	const home = report?.pages.find((cost) => cost.page === 'Home');
	const about = report?.pages.find((cost) => cost.page === 'About');

	test('a page costs its entry and everything it imports, not only its own file', () => {
		expect(home?.files).toBe(3);
		expect(home?.upFrontRaw).toBe(
			Buffer.byteLength(HOME) +
				Buffer.byteLength(SHARED) +
				Buffer.byteLength(FRAMEWORK)
		);
		expect(home?.upFrontGzip).toBe(gz(HOME) + gz(SHARED) + gz(FRAMEWORK));
	});

	test('what a dynamic import loads is later, without what is already up front', () => {
		expect(home?.laterRaw).toBe(Buffer.byteLength(LAZY));
		expect(home?.laterGzip).toBe(gz(LAZY));
		expect(about?.laterRaw).toBe(0);
	});

	test('an HTML page costs the scripts it links that are in the build', () => {
		const contact = report?.pages.find((cost) => cost.page === 'Contact');
		expect(contact?.entry).toBe('html/Contact.html');
		expect(contact?.files).toBe(3);
		expect(contact?.upFrontRaw).toBe(
			Buffer.byteLength('window.htmx = {};') +
				Buffer.byteLength(ABOUT) +
				Buffer.byteLength(FRAMEWORK)
		);
	});

	test('client entries and HTML pages are the pages, largest first', () => {
		const costs = report?.pages ?? [];
		expect(costs.map((cost) => cost.page).sort()).toEqual([
			'About',
			'Contact',
			'Home'
		]);
		expect(costs.map((cost) => cost.upFrontGzip)).toEqual(
			costs
				.map((cost) => cost.upFrontGzip)
				.sort((left, right) => right - left)
		);
	});
});

describe('page budgets', () => {
	const pages: { page: string; upFrontGzip: number }[] = [
		{ page: 'Home', upFrontGzip: 70_000 },
		{ page: 'AdminUsers', upFrontGzip: 200_000 },
		{ page: 'About', upFrontGzip: 30_000 }
	];

	test('an exact name beats a pattern, and a longer pattern beats a shorter one', () => {
		const report = evaluatePageBudgets(
			{ '*': '50kb', Admin: '1kb', 'Admin*': '250kb', Home: '60kb' },
			pages
		);
		expect(report.violations.map((violation) => violation.subject)).toEqual(
			['Home']
		);
		expect(report.passed.map((pass) => pass.subject).sort()).toEqual([
			'About',
			'AdminUsers'
		]);
	});

	test('a page no key matches is not budgeted, and a bad size is reported', () => {
		const report = evaluatePageBudgets({ Home: 'lots' }, pages);
		expect(report.problems).toEqual([
			{ given: 'lots', subject: 'pages.Home' }
		]);
		expect(report.passed).toEqual([]);
		expect(report.violations).toEqual([]);
	});
});
