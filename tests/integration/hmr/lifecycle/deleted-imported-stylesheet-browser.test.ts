import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { existsSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { openPage, type BrowserSession } from '../../../helpers/browser';
import { startDevServer, type DevServer } from '../../../helpers/devServer';
import { createFile, mutateFile, restoreAllFiles } from '../../../helpers/file';

const PROJECT_ROOT = resolve(import.meta.dir, '..', '..', '..', '..');
const APP = resolve(PROJECT_ROOT, 'example/react/components/App.tsx');
const COMPONENT_CSS = resolve(
	PROJECT_ROOT,
	'example/react/components/DeletedProbe.css'
);
const STYLESHEET = resolve(
	PROJECT_ROOT,
	'example/styles/indexes/react-example.css'
);
const STYLE_SELECTOR = 'style[data-hmr-src*="DeletedProbe.css"]';
const TIMING = /styles css .*react-example\.css.*?(applied|failed) /;

let server: DevServer | undefined;
let session: BrowserSession | undefined;

afterEach(() => {
	restoreAllFiles();
	if (existsSync(COMPONENT_CSS)) rmSync(COMPONENT_CSS);
});

afterAll(async () => {
	await session?.close();
	await server?.kill();
}, 20_000);

/* A component imports a stylesheet, then the stylesheet is deleted and the
 * import removed (an agent moving the rules into the page's stylesheet).
 * The page still held the `<style>` the import injected, and every later
 * stylesheet update tried to reload it: the dev server answered the deleted
 * file with a 500, so the deleted rules stayed on the page and every update
 * after it reported failed until a reload. A deleted stylesheet now answers
 * 404, and the page drops its `<style>`. */
describe('a stylesheet a component imported, then deleted', () => {
	test('leaves the page, and later stylesheet updates apply', async () => {
		server = await startDevServer();
		const dev = server;
		session = await openPage(`${dev.baseUrl}/react`);
		const { page } = session;

		createFile(COMPONENT_CSS, '.deleted-probe { color: red; }\n');
		mutateFile(APP, (source) => `import './DeletedProbe.css';\n${source}`);
		await page.waitForSelector(STYLE_SELECTOR, {
			state: 'attached',
			timeout: 30_000
		});
		await dev.waitForIdle({ timeoutMs: 30_000 });

		rmSync(COMPONENT_CSS);
		mutateFile(APP, (source) =>
			source.replace("import './DeletedProbe.css';\n", '')
		);
		await dev.waitForIdle({ timeoutMs: 30_000 });

		const from = dev.outputLines.length;
		mutateFile(
			STYLESHEET,
			(css) => `${css}\n.deleted-probe { color: blue; }\n`
		);
		await page.waitForSelector(STYLE_SELECTOR, {
			state: 'detached',
			timeout: 30_000
		});
		await dev.waitForOutput(TIMING, { timeoutMs: 30_000 });
		const timing = dev.outputLines
			.slice(from)
			.map((line) => TIMING.exec(line)?.[1])
			.find((outcome) => outcome !== undefined);
		expect(timing).toBe('applied');
	}, 120_000);
});
