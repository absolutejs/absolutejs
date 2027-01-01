import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test
} from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
	configureAngularLocalize,
	isAngularLocalizeEnabled,
	localizeAngularServerOutputs,
	localizedModulePath,
	resolveLocalizedAngularPage
} from '../../../src/angular/localize';
import {
	localizePayloadScript,
	withLocalizePayload
} from '../../../src/angular/localizePayload';
import type { AngularLocalizePayload } from '../../../types/angularLocalize';
import { registerRequestLocaleGetter } from '../../../src/utils/localeRef';

/* A server module as Angular's compiler leaves `i18n` text: `$localize`
 * calls with the message id in their metadata. The translated copies must
 * import and run with no `$localize` defined at all. */
const MODULE = `// @bun
const [key] = Object.keys({ \\u{275}\\u{275}define: 1 });
export const marker = key === String.fromCharCode(0x275, 0x275) + 'define' ? 'utf-8' : key;
export const greeting = $localize\`:@@greeting:Hello world\`;
export const items = (count) => $localize\`:@@items:You have \${count}:INTERPOLATION: items\`;
export const farewell = $localize\`:@@farewell:Goodbye\`;
export const locale = $localize.locale;
`;

const FRENCH = JSON.stringify({
	locale: 'fr',
	translations: {
		greeting: 'Bonjour le monde',
		items: 'Vous avez {$INTERPOLATION} articles',
		unused: 'Jamais utilisé'
	}
});

const GERMAN = `<?xml version="1.0" encoding="UTF-8" ?>
<xliff version="1.2" xmlns="urn:oasis:names:tc:xliff:document:1.2">
  <file source-language="en-US" target-language="de" datatype="plaintext" original="ng2.template">
    <body>
      <trans-unit id="greeting" datatype="html">
        <source>Hello world</source>
        <target>Hallo Welt</target>
      </trans-unit>
      <trans-unit id="items" datatype="html">
        <source>You have <x id="INTERPOLATION" equiv-text="{{ count }}"/> items</source>
        <target>Sie haben <x id="INTERPOLATION" equiv-text="{{ count }}"/> Artikel</target>
      </trans-unit>
      <trans-unit id="farewell" datatype="html">
        <source>Goodbye</source>
        <target>Auf Wiedersehen</target>
      </trans-unit>
    </body>
  </file>
</xliff>
`;

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
let dir = '';
let modulePath = '';
let requestLocale: string | undefined;
const warnings: string[] = [];
const originalWarn = console.warn;

const configure = (missingTranslation?: 'error' | 'ignore' | 'warning') =>
	configureAngularLocalize(
		{
			missingTranslation,
			translations: {
				de: join(dir, 'de.xlf'),
				fr: join(dir, 'fr.json')
			}
		},
		repoRoot
	);

const itemsOf = (module: Record<string, unknown>, count: number) => {
	const { items } = module;
	if (typeof items !== 'function') throw new Error('no items export');
	const text: unknown = items(count);

	return text;
};

const importCopy = async (locale: string, source = modulePath) => {
	const module: Record<string, unknown> = await import(
		`${localizedModulePath(source, locale)}?t=${Date.now()}`
	);

	return module;
};

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), 'absolute-angular-localize-'));
	modulePath = join(dir, 'page.abc123.js');
	await Promise.all([
		writeFile(modulePath, MODULE),
		writeFile(join(dir, 'other.def456.js'), 'export const plain = 1;\n'),
		writeFile(join(dir, 'fr.json'), FRENCH),
		writeFile(join(dir, 'de.xlf'), GERMAN)
	]);
	registerRequestLocaleGetter(() =>
		requestLocale === undefined
			? undefined
			: { dir: 'ltr', locale: requestLocale }
	);
	console.warn = (message: unknown) => warnings.push(String(message));
});

afterEach(() => {
	warnings.length = 0;
	requestLocale = undefined;
});

afterAll(async () => {
	console.warn = originalWarn;
	configureAngularLocalize(undefined);
	registerRequestLocaleGetter(() => undefined);
	await rm(dir, { force: true, recursive: true });
});

describe('angular.localize on the server', () => {
	test('is off until configured', () => {
		configureAngularLocalize(undefined);
		expect(isAngularLocalizeEnabled()).toBe(false);
		configure();
		expect(isAngularLocalizeEnabled()).toBe(true);
	});

	test('translates Bun 1.5 raw templates and keeps the real interpolation', async () => {
		configure();
		const rawPath = join(dir, 'raw.js');
		await writeFile(
			rawPath,
			[
				'const __rawTemplate = raw => strings => Object.assign([...strings], {raw});',
				'export const greeting = $localize(__rawTemplate([":@@greeting␟legacy:Hello world"])`:@@greeting\\u241Flegacy:Hello world`);',
				'export const items = count => $localize(__rawTemplate([":@@items␟legacy:You have ", ":INTERPOLATION: items"])`:@@items\\u241Flegacy:You have ${0}:INTERPOLATION: items`, count);'
			].join('\n')
		);
		await localizeAngularServerOutputs([rawPath]);
		const french = await importCopy('fr', rawPath);
		expect(french.greeting).toBe('Bonjour le monde');
		expect(itemsOf(french, 7)).toBe('Vous avez 7 articles');
	});

	test('writes a translated copy per locale of each module that uses $localize', async () => {
		configure();
		const written = await localizeAngularServerOutputs([
			modulePath,
			join(dir, 'other.def456.js')
		]);
		expect(
			written.map((path) => path.slice(dir.length + 1)).sort()
		).toEqual([
			'page.abc123.de.js',
			'page.abc123.de.messages.json',
			'page.abc123.en-US.js',
			'page.abc123.en-US.messages.json',
			'page.abc123.fr.js',
			'page.abc123.fr.messages.json'
		]);

		const french = await importCopy('fr');
		// Bun's pragma is gone, so the copy's \u0275 identifiers read as
		// the UTF-8 Babel printed.
		expect(french.marker).toBe('utf-8');
		expect(french.greeting).toBe('Bonjour le monde');
		expect(itemsOf(french, 3)).toBe('Vous avez 3 articles');
		// Untranslated: the source text, and one warning for the locale.
		expect(french.farewell).toBe('Goodbye');
		expect(french.locale).toBe('fr');
		expect(warnings).toEqual([
			'[angular.localize] 1 message with no "fr" translation; the source text is used'
		]);

		const german = await importCopy('de');
		expect(german.greeting).toBe('Hallo Welt');
		expect(itemsOf(german, 2)).toBe('Sie haben 2 Artikel');
		expect(german.farewell).toBe('Auf Wiedersehen');

		const source = await importCopy('en-US');
		expect(source.greeting).toBe('Hello world');
		expect(source.farewell).toBe('Goodbye');
		expect(source.locale).toBe('en-US');
	});

	test('records only the translations the module used', async () => {
		const messages: unknown = JSON.parse(
			await readFile(join(dir, 'page.abc123.fr.messages.json'), 'utf-8')
		);
		expect(messages).toEqual({
			greeting: 'Bonjour le monde',
			items: 'Vous avez {$INTERPOLATION} articles'
		});
	});

	test("resolves the request locale's copy and payload", async () => {
		configure();
		requestLocale = 'fr';
		expect(await resolveLocalizedAngularPage(modulePath)).toEqual({
			modulePath: localizedModulePath(modulePath, 'fr'),
			payload: {
				locale: 'fr',
				translations: {
					greeting: 'Bonjour le monde',
					items: 'Vous avez {$INTERPOLATION} articles'
				}
			}
		});
	});

	test('falls back to the language, then to the source locale', async () => {
		configure();
		requestLocale = 'de-AT';
		expect((await resolveLocalizedAngularPage(modulePath)).modulePath).toBe(
			localizedModulePath(modulePath, 'de')
		);
		requestLocale = 'ja';
		const japanese = await resolveLocalizedAngularPage(modulePath);
		expect(japanese.modulePath).toBe(
			localizedModulePath(modulePath, 'en-US')
		);
		expect(japanese.payload).toEqual({ locale: 'en-US', translations: {} });
		requestLocale = undefined;
		expect((await resolveLocalizedAngularPage(modulePath)).modulePath).toBe(
			localizedModulePath(modulePath, 'en-US')
		);
	});

	test('leaves a module with no copy, or no config, as it is', async () => {
		configure();
		requestLocale = 'fr';
		const plain = join(dir, 'other.def456.js');
		expect(await resolveLocalizedAngularPage(plain)).toEqual({
			modulePath: plain,
			payload: { locale: 'fr', translations: {} }
		});
		configureAngularLocalize(undefined);
		expect(await resolveLocalizedAngularPage(modulePath)).toEqual({
			modulePath,
			payload: undefined
		});
	});

	test("missingTranslation 'error' fails the build", async () => {
		configure('error');
		await expect(
			localizeAngularServerOutputs([modulePath])
		).rejects.toThrow(/does not translate/);
	});

	test("missingTranslation 'ignore' says nothing", async () => {
		configure('ignore');
		await localizeAngularServerOutputs([modulePath]);
		expect(warnings).toEqual([]);
	});
});

describe('the page payload', () => {
	test('goes before </head> as JSON no translation can break out of', () => {
		const payload: AngularLocalizePayload = {
			locale: 'fr',
			translations: { evil: '</script><script>alert(1)</script>' }
		};
		const head = withLocalizePayload(
			'<head><title>x</title></head>',
			payload
		);
		expect(head).toBe(
			`<head><title>x</title>${localizePayloadScript(payload)}</head>`
		);
		expect(head).not.toContain('</script><script>');
		expect(withLocalizePayload('<head></head>', undefined)).toBe(
			'<head></head>'
		);
	});
});
