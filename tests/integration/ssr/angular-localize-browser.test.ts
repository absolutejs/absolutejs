import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	mkdir,
	mkdtemp,
	readdir,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Page } from 'playwright';
import { openPage } from '../../helpers/browser';
import { ensureDistBuild } from '../../helpers/ensureDistBuild';
import { getAvailablePort } from '../../helpers/ports';

/* `angular.localize`: Angular's own i18n (`i18n` attributes and
 * `$localize`), translated per request from one build.
 *
 * The server renders each locale from its own translated copy of the
 * page, so requests in different locales at the same moment each get
 * their own text: Angular keeps a component's translated text for the
 * life of the process, and one shared copy would serve whichever locale
 * rendered it first. The browser hydrates with the translations of that
 * page's messages, so its text matches the server's, updates in the same
 * language, and module-level `$localize` is translated too.
 *
 * English is the source locale (the i18n config's default), French reads
 * a JSON file and German an XLIFF 1.2 one. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'dist', 'cli', 'index.js');

type LocaleText = {
	clicks: (count: number) => string;
	greeting: string;
	title: string;
};

const TEXT: Record<'de' | 'en' | 'fr', LocaleText> = {
	de: {
		greeting: 'Hallo Welt',
		title: 'Willkommen',
		clicks: (count: number) => `${count} Mal geklickt`
	},
	en: {
		greeting: 'Hello world',
		title: 'Welcome',
		clicks: (count: number) => `Clicked ${count} times`
	},
	fr: {
		greeting: 'Bonjour le monde',
		title: 'Bienvenue',
		clicks: (count: number) => `Cliqué ${count} fois`
	}
};
type Locale = keyof typeof TEXT;
const LOCALES: Locale[] = ['en', 'fr', 'de'];
const pathOf = (locale: Locale) =>
	locale === 'en' ? '/page' : `/${locale}/page`;

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '@absolutejs/absolute';
import { routing } from './routing';

export default defineConfig({
	angular: {
		localize: {
			translations: { de: './locale/de.xlf', fr: './locale/fr.json' }
		}
	},
	angularDirectory: './angular',
	buildDirectory: './build',
	i18n: routing
});
`,
	'angular/pages/page.ts': `/// <reference types="@angular/localize" />
import { Component, signal } from '@angular/core';

// Module level: runs when the module loads, before any render.
const title = $localize\`:@@title:Welcome\`;

@Component({
	selector: 'localize-page',
	standalone: true,
	template: \`
		<h1 id="greeting" i18n="@@greeting">Hello world</h1>
		<p id="title">{{ title }}</p>
		<button id="clicks" (click)="count.set(count() + 1)" i18n="@@clicks">Clicked {{ count() }} times</button>
	\`
})
export class LocalizePageComponent {
	readonly title = title;
	count = signal(0);
}
`,
	'locale/de.xlf': `<?xml version="1.0" encoding="UTF-8" ?>
<xliff version="1.2" xmlns="urn:oasis:names:tc:xliff:document:1.2">
  <file source-language="en" target-language="de" datatype="plaintext" original="ng2.template">
    <body>
      <trans-unit id="greeting" datatype="html">
        <source>Hello world</source>
        <target>Hallo Welt</target>
      </trans-unit>
      <trans-unit id="title" datatype="html">
        <source>Welcome</source>
        <target>Willkommen</target>
      </trans-unit>
      <trans-unit id="clicks" datatype="html">
        <source>Clicked <x id="INTERPOLATION" equiv-text="{{ count() }}"/> times</source>
        <target><x id="INTERPOLATION" equiv-text="{{ count() }}"/> Mal geklickt</target>
      </trans-unit>
    </body>
  </file>
</xliff>
`,
	'locale/fr.json': JSON.stringify({
		locale: 'fr',
		translations: {
			clicks: 'Cliqué {$INTERPOLATION} fois',
			greeting: 'Bonjour le monde',
			title: 'Bienvenue',
			unused: 'Jamais affiché'
		}
	}),
	'routing.ts': `import { defineI18nRouting } from '@absolutejs/absolute';

export const routing = defineI18nRouting({
	defaultLocale: 'en',
	locales: ['en', 'fr', 'de']
});
`,
	'server.ts': `import { Elysia } from 'elysia';
import { asset, defineI18n, i18nPlugin, networking, prepare } from '@absolutejs/absolute';
import { handleAngularPageRequest } from '@absolutejs/absolute/angular';
import { routing } from './routing';

const { absolutejs, manifest } = await prepare();
const i18n = defineI18n({
	...routing,
	loaders: { de: { app: 'App' }, fr: { app: 'App' } },
	messages: { app: 'App' }
});

export const server = new Elysia()
	.use(absolutejs)
	.use(i18nPlugin(i18n))
	.get('/:locale?/page', ({ request }) =>
		handleAngularPageRequest({
			indexPath: asset(manifest, 'PageIndex'),
			pagePath: asset(manifest, 'Page'),
			request
		})
	)
	.use(networking);
`
};

const linkNodeModules = async (projectRoot: string) => {
	const source = join(repoRoot, 'node_modules');
	const target = join(projectRoot, 'node_modules');
	await mkdir(join(target, '@absolutejs'), { recursive: true });
	const [entries, scoped] = await Promise.all([
		readdir(source),
		readdir(join(source, '@absolutejs'))
	]);
	await Promise.all([
		...entries
			.filter((name) => name !== '@absolutejs' && name !== '.bin')
			.map((name) => symlink(join(source, name), join(target, name))),
		...scoped
			.filter((name) => name !== 'absolute' && !name.startsWith('.'))
			.map((name) =>
				symlink(
					join(source, '@absolutejs', name),
					join(target, '@absolutejs', name)
				)
			),
		symlink(repoRoot, join(target, '@absolutejs', 'absolute'))
	]);
};

const createApp = async (name: string) => {
	const root = await mkdtemp(
		join(tmpdir(), `absolute-angular-localize-${name}-`)
	);
	await Promise.all(
		Object.entries(FILES).map(async ([path, contents]) => {
			await mkdir(dirname(join(root, path)), { recursive: true });
			await writeFile(join(root, path), contents);
		})
	);
	await linkNodeModules(root);

	return root;
};

/* Processes whose command line names the app folder: the server child that
 * `absolute dev` / `absolute start` spawned. */
const killSurvivors = async (root: string) => {
	const pgrep = Bun.spawn(['pgrep', '-f', root], {
		stderr: 'ignore',
		stdout: 'pipe'
	});
	const output = await new Response(pgrep.stdout).text();
	output
		.split('\n')
		.map(Number)
		.filter(
			(pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid
		)
		.forEach((pid) => {
			try {
				process.kill(pid, 'SIGKILL');
			} catch {
				// already gone
			}
		});
};

const startApp = async (mode: 'dev' | 'start') => {
	const root = await createApp(mode);
	const port = await getAvailablePort();
	const args =
		mode === 'dev'
			? ['bun', CLI_ENTRY, 'dev', 'server.ts']
			: [
					'bun',
					CLI_ENTRY,
					'start',
					'server.ts',
					'--outdir',
					'start-build'
				];
	const proc = Bun.spawn(args, {
		cwd: root,
		env: {
			...process.env,
			FORCE_COLOR: '0',
			NODE_ENV: mode === 'dev' ? 'development' : 'production',
			PORT: String(port),
			TELEMETRY_OFF: '1'
		},
		stderr: 'inherit',
		stdout: 'ignore'
	});
	const baseUrl = `http://localhost:${port}`;
	const stop = async () => {
		proc.kill();
		await proc.exited;
		await killSurvivors(root);
		await rm(root, { force: true, recursive: true });
	};

	for (let attempt = 0; attempt < 360; attempt++) {
		if (proc.exitCode !== null) break;
		try {
			// Dev builds Angular pages on first request, so wait for the
			// page itself rather than the server socket.
			const response = await fetch(`${baseUrl}/page`);
			if (response.ok) return { baseUrl, stop };
		} catch {
			// not listening yet
		}
		await Bun.sleep(500);
	}

	await stop();
	throw new Error(`absolute ${mode} did not serve /page`);
};

type RunningApp = Awaited<ReturnType<typeof startApp>>;

const textOf = (page: Page, selector: string) =>
	page.evaluate(
		(target) => document.querySelector(target)?.textContent?.trim() ?? '',
		selector
	);

const waitForText = (page: Page, selector: string, text: string) =>
	page.waitForFunction(
		([target, expected]) =>
			document.querySelector(target)?.textContent?.trim() === expected,
		[selector, text] as const,
		{ timeout: 10_000 }
	);

const expectServerText = (html: string, locale: Locale) => {
	const text = TEXT[locale];
	expect(html).toContain(`lang="${locale}"`);
	expect(html).toContain(text.greeting);
	expect(html).toContain(text.title);
	expect(html).toContain(text.clicks(0));
	for (const other of LOCALES.filter((candidate) => candidate !== locale))
		expect(html).not.toContain(TEXT[other].greeting);
};

/* Many requests in all three locales at once, interleaved. */
const checkConcurrentRequests = async (
	baseUrl: string,
	mode: 'dev' | 'start'
) => {
	const order = Array.from({ length: 4 }, () => LOCALES).flat();
	const pages = await Promise.all(
		order.map(async (locale) => ({
			html: await (await fetch(`${baseUrl}${pathOf(locale)}`)).text(),
			locale
		}))
	);
	for (const { html, locale } of pages) expectServerText(html, locale);

	// A built page carries the translations of the messages it uses, and
	// no others. Dev compiles templates in the browser, so it sends the
	// locale's whole file.
	const french = pages.find(({ locale }) => locale === 'fr')?.html ?? '';
	expect(french).toContain('id="__absolute_localize"');
	expect(french).toContain('Bienvenue');
	if (mode === 'start') expect(french).not.toContain('Jamais affiché');
	else expect(french).toContain('Jamais affiché');
};

const checkInBrowser = async (baseUrl: string, locale: Locale) => {
	const text = TEXT[locale];
	const errors: string[] = [];
	const messages: string[] = [];
	const session = await openPage(`${baseUrl}${pathOf(locale)}`, {
		consoleLog: (message) => messages.push(message),
		onPage: (page) => {
			page.on('pageerror', (error) => errors.push(error.message));
		}
	});
	try {
		const { page } = session;
		await page.waitForFunction(
			() =>
				Reflect.get(window, '__ANGULAR_APP__') !== undefined &&
				Reflect.get(window, '__ANGULAR_APP__') !== null,
			undefined,
			{ timeout: 20_000 }
		);
		expect(await textOf(page, '#greeting')).toBe(text.greeting);
		expect(await textOf(page, '#title')).toBe(text.title);
		// Updates after hydration render in the page's language.
		await page.click('#clicks');
		await waitForText(page, '#clicks', text.clicks(1));
		await page.click('#clicks');
		await waitForText(page, '#clicks', text.clicks(2));
		expect(errors).toEqual([]);
		expect(
			messages.filter((message) =>
				/NG0\d+|hydrat.*(mismatch|error)|No translation/i.test(message)
			)
		).toEqual([]);
	} finally {
		await session.close();
	}
};

const check = async (baseUrl: string, mode: 'dev' | 'start') => {
	await checkConcurrentRequests(baseUrl, mode);
	for (const locale of LOCALES) {
		await checkInBrowser(baseUrl, locale);
	}
};

describe('angular.localize', () => {
	let app: RunningApp | undefined;
	beforeAll(async () => {
		await ensureDistBuild();
	}, 600_000);
	afterAll(async () => {
		await app?.stop();
	});

	test('absolute start', async () => {
		app = await startApp('start');
		await check(app.baseUrl, 'start');
		await app.stop();
		app = undefined;
	}, 600_000);

	test('absolute dev', async () => {
		app = await startApp('dev');
		await check(app.baseUrl, 'dev');
		await app.stop();
		app = undefined;
	}, 600_000);
});
