import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

/* `absolute i18n extract --angular`: the messages of an app's Angular
 * pages (`i18n` attributes and `$localize`), with the ids Angular's
 * compiler gives them, written as a translation file, and what each
 * locale in `angular.localize` does not translate yet. Through this
 * checkout's CLI. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'src', 'cli', 'index.ts');
const fromSource = (path: string) =>
	join(repoRoot, 'src', path).replace(/\\/g, '/');

const FILES: Record<string, string> = {
	'absolute.config.ts': `import { defineConfig } from '${fromSource('index.ts')}';

export default defineConfig({
	angular: {
		localize: {
			translations: { de: './locale/de.json', fr: './locale/fr.json' }
		}
	},
	angularDirectory: './angular',
	buildDirectory: './build',
	i18n: { defaultLocale: 'en', locales: ['en', 'fr', 'de'] }
});
`,
	'angular/components/footer.ts': `import { Component } from '@angular/core';

@Component({
	selector: 'site-footer',
	standalone: true,
	template: \`<footer i18n="@@footer">Made with care</footer>\`
})
export class SiteFooter {}
`,
	// Both pages render the footer: its message is written once.
	'angular/pages/about.ts': `import { Component } from '@angular/core';
import { SiteFooter } from '../components/footer';

@Component({
	selector: 'about-page',
	standalone: true,
	imports: [SiteFooter],
	template: \`<h1 i18n="@@about">About us</h1><site-footer />\`
})
export class AboutPageComponent {}
`,
	'angular/pages/home.ts': `/// <reference types="@angular/localize" />
import { Component } from '@angular/core';
import { SiteFooter } from '../components/footer';

const title = $localize\`:@@title:Welcome\`;

@Component({
	selector: 'home-page',
	standalone: true,
	imports: [SiteFooter],
	template: \`
		<h1 i18n="@@greeting">Hello world</h1>
		<p>{{ title }}</p>
		<p i18n="@@items">You have {{ count }} items</p>
		<site-footer />
	\`
})
export class HomePageComponent {
	readonly title = title;
	count = 3;
}
`,
	'locale/de.json': JSON.stringify({
		locale: 'de',
		translations: {
			about: 'Über uns',
			footer: 'Mit Sorgfalt gemacht',
			greeting: 'Hallo Welt',
			items: 'Sie haben {$INTERPOLATION} Artikel',
			title: 'Willkommen'
		}
	}),
	'locale/fr.json': JSON.stringify({
		locale: 'fr',
		translations: { greeting: 'Bonjour le monde', title: 'Bienvenue' }
	}),
	'package.json': JSON.stringify({ name: 'angular-extract', type: 'module' })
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

const run = async (cwd: string, args: string[]) => {
	const proc = Bun.spawn(['bun', CLI_ENTRY, 'i18n', 'extract', ...args], {
		cwd,
		env: { ...process.env, FORCE_COLOR: '0', TELEMETRY_OFF: '1' },
		stderr: 'pipe',
		stdout: 'pipe'
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited
	]);

	return { exitCode, stderr, stdout };
};

let root = '';

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), 'absolute-angular-extract-'));
	await Promise.all(
		Object.entries(FILES).map(async ([path, contents]) => {
			await mkdir(dirname(join(root, path)), { recursive: true });
			await writeFile(join(root, path), contents);
		})
	);
	await linkNodeModules(root);
});

afterAll(async () => {
	await rm(root, { force: true, recursive: true });
});

describe('absolute i18n extract --angular', () => {
	test('writes every message and lists what each locale lacks', async () => {
		const { exitCode, stderr, stdout } = await run(root, [
			'--angular',
			'--json'
		]);
		expect(stderr).not.toContain('error');
		expect(exitCode).toBe(0);
		expect(JSON.parse(stdout)).toEqual({
			// In the config's order.
			locales: [
				{ locale: 'de', missing: [] },
				{ locale: 'fr', missing: ['about', 'footer', 'items'] }
			],
			messages: 5,
			output: join('locale', 'messages.xlf')
		});

		// Beside the translation files, in XLIFF 1.2 by default, with
		// the source locale and no trace of the build it was read from.
		const xliff = await readFile(
			join(root, 'locale', 'messages.xlf'),
			'utf-8'
		);
		expect(xliff).toContain('source-language="en"');
		for (const id of ['about', 'footer', 'greeting', 'items', 'title'])
			expect(xliff.split(`<trans-unit id="${id}"`)).toHaveLength(2);
		expect(xliff).toContain(
			'<source>You have <x id="INTERPOLATION"/> items</source>'
		);
		expect(xliff).not.toContain('.absolutejs');
		expect(xliff).not.toContain('\\uFFFD');
		expect(
			await Bun.file(join(root, '.absolutejs', 'i18n-extract')).exists()
		).toBe(false);
	}, 240_000);

	test('writes the format asked for, where asked', async () => {
		const { exitCode } = await run(root, [
			'--angular',
			'--format',
			'json',
			'--out',
			'locale/source.json'
		]);
		expect(exitCode).toBe(0);
		expect(
			JSON.parse(
				await readFile(join(root, 'locale', 'source.json'), 'utf-8')
			)
		).toEqual({
			locale: 'en',
			translations: {
				about: 'About us',
				footer: 'Made with care',
				greeting: 'Hello world',
				items: 'You have {$INTERPOLATION} items',
				title: 'Welcome'
			}
		});
	}, 240_000);

	test('refuses a format it does not know', async () => {
		const { exitCode, stderr } = await run(root, [
			'--angular',
			'--format',
			'po'
		]);
		expect(exitCode).toBe(1);
		expect(stderr).toContain('Unknown format "po"');
	});
});
