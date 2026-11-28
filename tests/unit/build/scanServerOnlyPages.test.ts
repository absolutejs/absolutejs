import { afterEach, describe, expect, test } from 'bun:test';
import {
	mkdtempSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanServerOnlyPages } from '../../../src/build/scanServerOnlyPages';

const scanVueSsrOnlyPages = (dir: string, memoise = false) =>
	scanServerOnlyPages(dir, memoise).vue;

const tempDirs: string[] = [];

const ssrOnlyServer = (name: string) =>
	`handleVuePageRequest({ client: 'none', pagePath: asset(manifest, '${name}') });`;

const hydratedServer = (name: string) =>
	`handleVuePageRequest({ pagePath: asset(manifest, '${name}') });`;

/* Byte-identical lengths, so a rewrite between the two changes nothing a
 * `(mtimeMs, size)` stamp can see. That is the only way to tell a real memo
 * apart from a rescan, and the only way to reproduce a coarse-mtime
 * filesystem's worst case on a nanosecond-resolution one. */
const SAME_LENGTH_SSR_ONLY = ssrOnlyServer('LandingPage');
const SAME_LENGTH_HYDRATED = `${hydratedServer('LandingPage')} //`.padEnd(
	SAME_LENGTH_SSR_ONLY.length,
	'-'
);

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { force: true, recursive: true });
	}
});

describe('vue ssr-only page scanning', () => {
	test('reads the literal manifest key of a client:none page', () => {
		const dir = mkdtempSync(join(tmpdir(), 'absolute-ssr-only-'));
		tempDirs.push(dir);
		writeFileSync(join(dir, 'server.ts'), ssrOnlyServer('LandingPage'));

		expect(scanVueSsrOnlyPages(dir)).toEqual(new Set(['LandingPage']));
	});

	test('memoised scans see a page that becomes ssr-only after the first scan', () => {
		const dir = mkdtempSync(join(tmpdir(), 'absolute-ssr-only-memo-'));
		tempDirs.push(dir);
		const server = join(dir, 'server.ts');
		writeFileSync(server, hydratedServer('LandingPage'));

		expect(scanVueSsrOnlyPages(dir, true)).toEqual(new Set());

		writeFileSync(server, ssrOnlyServer('LandingPage'));

		expect(scanVueSsrOnlyPages(dir, true)).toEqual(
			new Set(['LandingPage'])
		);
	});

	test('memoised scans see a page that stops being ssr-only', () => {
		const dir = mkdtempSync(join(tmpdir(), 'absolute-ssr-only-memo-drop-'));
		tempDirs.push(dir);
		const server = join(dir, 'server.ts');
		writeFileSync(server, ssrOnlyServer('LandingPage'));

		expect(scanVueSsrOnlyPages(dir, true)).toEqual(
			new Set(['LandingPage'])
		);

		writeFileSync(server, hydratedServer('LandingPage'));

		expect(scanVueSsrOnlyPages(dir, true)).toEqual(new Set());
	});

	test('memoised scans reuse the parse of a file whose stamp is unchanged', () => {
		const dir = mkdtempSync(join(tmpdir(), 'absolute-ssr-only-memo-hit-'));
		tempDirs.push(dir);
		const server = join(dir, 'server.ts');
		writeFileSync(server, SAME_LENGTH_HYDRATED);
		// Backdate past the settle window so the stamp is trusted.
		const past = new Date(Date.now() - 60_000);
		utimesSync(server, past, past);
		const { mtime } = statSync(server);

		expect(scanVueSsrOnlyPages(dir, true)).toEqual(new Set());

		writeFileSync(server, SAME_LENGTH_SSR_ONLY);
		utimesSync(server, mtime, mtime);

		expect(scanVueSsrOnlyPages(dir, true)).toEqual(new Set());
		expect(scanVueSsrOnlyPages(dir)).toEqual(new Set(['LandingPage']));
	});

	test('memoised scans never trust the stamp of a just-written file', () => {
		const dir = mkdtempSync(
			join(tmpdir(), 'absolute-ssr-only-memo-settle-')
		);
		tempDirs.push(dir);
		const server = join(dir, 'server.ts');
		writeFileSync(server, SAME_LENGTH_HYDRATED);
		const { mtime } = statSync(server);

		expect(scanVueSsrOnlyPages(dir, true)).toEqual(new Set());

		// Coarse-mtime filesystem worst case: identical mtime and size after
		// a real edit. Files touched inside the settle window are recomputed,
		// so the edit is still seen.
		writeFileSync(server, SAME_LENGTH_SSR_ONLY);
		utimesSync(server, mtime, mtime);

		expect(scanVueSsrOnlyPages(dir, true)).toEqual(
			new Set(['LandingPage'])
		);
	});

	test('memoised scans see a newly added ssr-only registration file', () => {
		const dir = mkdtempSync(join(tmpdir(), 'absolute-ssr-only-memo-add-'));
		tempDirs.push(dir);
		writeFileSync(join(dir, 'server.ts'), hydratedServer('LandingPage'));

		expect(scanVueSsrOnlyPages(dir, true)).toEqual(new Set());

		writeFileSync(join(dir, 'routes.ts'), ssrOnlyServer('AboutPage'));

		expect(scanVueSsrOnlyPages(dir, true)).toEqual(new Set(['AboutPage']));
	});

	/* beta.168 only read literals, so `client: CLIENT_MODE` still built an
	 * unused client bundle for the page. */
	const scan = (source: string) => {
		const dir = mkdtempSync(join(tmpdir(), 'absolute-ssr-only-'));
		tempDirs.push(dir);
		writeFileSync(join(dir, 'server.ts'), source);

		return scanVueSsrOnlyPages(dir);
	};

	test('resolves client and the manifest key from same-file consts', () => {
		expect(
			scan(`const SSR_ONLY = 'none' as const;
const PAGE = 'LandingPage';
handleVuePageRequest({ client: SSR_ONLY, pagePath: asset(manifest, PAGE) });`)
		).toEqual(new Set(['LandingPage']));
	});

	test('resolves a shorthand client property and satisfies', () => {
		expect(
			scan(`const client = 'none' satisfies 'auto' | 'none';
export const route = () => handleVuePageRequest({ client, pagePath: asset(manifest, 'AboutPage') });`)
		).toEqual(new Set(['AboutPage']));
	});

	test('keeps the client bundle when the value is not a known const', () => {
		expect(
			scan(`import { CLIENT } from './mode';
let mutable = 'none';
handleVuePageRequest({ client: CLIENT, pagePath: asset(manifest, 'Imported') });
handleVuePageRequest({ client: mutable, pagePath: asset(manifest, 'Mutable') });
handleVuePageRequest({ client: 'auto', pagePath: asset(manifest, 'Hydrated') });`)
		).toEqual(new Set());
	});

	test('treats a const shadowed with another value as unknown', () => {
		expect(
			scan(`const mode = 'none';
const render = () => {
	const mode = 'auto';
	return handleVuePageRequest({ client: mode, pagePath: asset(manifest, 'Shadowed') });
};`)
		).toEqual(new Set());
	});
});

const scanSource = (source: string) => {
	const dir = mkdtempSync(join(tmpdir(), 'absolute-server-only-'));
	tempDirs.push(dir);
	writeFileSync(join(dir, 'server.ts'), source);

	return scanServerOnlyPages(dir);
};

describe('server-only pages in every framework', () => {
	test('Svelte and Angular pages are named by their page asset', () => {
		const pages = scanSource(`
			handleSveltePageRequest({ client: 'none', pagePath: asset(manifest, 'SveltePlain') });
			handleAngularPageRequest({ client: 'none', pagePath: asset(manifest, 'NgPlain'), request });
			handleSveltePageRequest({ indexPath: asset(manifest, 'HydratedIndex'), pagePath: asset(manifest, 'Hydrated') });
		`);

		expect(pages.svelte).toEqual(new Set(['SveltePlain']));
		expect(pages.angular).toEqual(new Set(['NgPlain']));
		expect(pages.vue).toEqual(new Set());
	});

	test('a React page is named after the file its component comes from', () => {
		const pages = scanSource(`
			import { ReactPlain } from './src/frontend/react/pages/ReactPlain';
			import Landing from './pages/Landing.tsx';
			import { Real as Renamed } from './pages/Docs';
			import { Hydrated } from './pages/Hydrated';
			handleReactPageRequest({ client: 'none', Page: ReactPlain, props: {} });
			handleReactPageRequest({ client: 'none', Page: Landing });
			handleReactPageRequest({ client: 'none', Page: Renamed });
			handleReactPageRequest({ index: asset(manifest, 'HydratedIndex'), Page: Hydrated });
		`);

		expect(pages.react).toEqual(new Set(['Docs', 'Landing', 'ReactPlain']));
	});

	test('a React page with an index is named by it', () => {
		const pages = scanSource(`
			handleReactPageRequest({ client: 'none', index: asset(manifest, 'AboutIndex'), Page: pages.About });
		`);

		expect(pages.react).toEqual(new Set(['About']));
	});

	test('a page that cannot be known at build time keeps its bundle', () => {
		const pages = scanSource(`
			let mode = 'none';
			handleReactPageRequest({ client: mode, Page: Somewhere });
			handleReactPageRequest({ client: 'none', Page: loadPage() });
			handleSveltePageRequest({ client: 'none', pagePath: pathFor('X') });
		`);

		expect(pages.react).toEqual(new Set());
		expect(pages.svelte).toEqual(new Set());
	});
});

describe('a page served both ways', () => {
	test('keeps its bundle when any route renders it with a client', () => {
		const pages = scanSource(`
			import { Showcase } from './pages/Showcase';
			import { Docs } from './pages/Docs';
			handleReactPageRequest({ index: asset(manifest, 'ShowcaseIndex'), Page: Showcase });
			handleReactPageRequest({ client: 'none', Page: Showcase });
			handleReactPageRequest({ client: 'none', Page: Docs });
			handleSveltePageRequest({ client: 'none', pagePath: asset(manifest, 'Both') });
			handleSveltePageRequest({ indexPath: asset(manifest, 'BothIndex'), pagePath: asset(manifest, 'Both') });
		`);

		expect(pages.react).toEqual(new Set(['Docs']));
		expect(pages.svelte).toEqual(new Set());
	});

	test('a hydrated registration the scan cannot name keeps every page of its framework', () => {
		const pages = scanSource(`
			handleSveltePageRequest({ client: 'none', pagePath: asset(manifest, 'Plain') });
			handleSveltePageRequest({ indexPath, pagePath: pathFor(name) });
			handleAngularPageRequest({ client: 'none', pagePath: asset(manifest, 'NgPlain') });
		`);

		expect(pages.svelte).toEqual(new Set());
		expect(pages.angular).toEqual(new Set(['NgPlain']));
	});
});
