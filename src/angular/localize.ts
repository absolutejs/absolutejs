import { stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import type { AngularLocalizePayload } from '../../types/angularLocalize';
import type { AngularLocalizeConfig } from '../../types/build';
import { readRequestLocale } from '../utils/localeRef';
import { isDevelopmentRuntime } from '../utils/runtimeMode';

/* The server half of `angular.localize`.
 *
 * Angular translates a component's text once per process: the compiler
 * puts a component's `$localize` calls in its constants, and the first
 * render caches them on the component's shared template data. So a
 * lookup per request cannot work on a server, where every locale shares
 * one process — the first request's locale would stick.
 *
 * Instead the server renders each locale from its own copy of the page's
 * server module, with the text translated in place by Angular's own
 * post-bundle translator (`@angular/localize/tools`, the step Angular
 * CLI runs after bundling). Each copy is a separate module with separate
 * components, so nothing is shared between locales, and no `$localize`
 * call is left to run. The build writes every copy; in dev one is
 * written the first time a locale asks for it, and again when the page
 * or the locale's translations change.
 *
 * Next to each copy goes the translations of the messages it used, which
 * the page hands the browser (localizePayload.ts): the browser loads one
 * bundle for every locale and translates at runtime, which is safe there
 * because a document has one locale.
 *
 * The state lives on globalThis: the build, the dev runtime and the
 * production server load this module from different bundles. */

type ParsedTranslation = { text: string };
type Translations = Record<string, ParsedTranslation>;
type Diagnostics = {
	messages: { type: 'error' | 'warning'; message: string }[];
	hasErrors: boolean;
};
type ParseAnalysis =
	| { canParse: true; hint: unknown }
	| { canParse: false; diagnostics: Diagnostics };
type TranslationParser = {
	analyze: (filePath: string, contents: string) => ParseAnalysis;
	parse: (
		filePath: string,
		contents: string,
		hint: unknown
	) => {
		diagnostics: Diagnostics;
		locale: string | undefined;
		translations: Translations;
	};
};
type LocalizeTools = {
	Diagnostics: new () => Diagnostics;
	makeEs2015TranslatePlugin: (
		diagnostics: Diagnostics,
		translations: Translations,
		options: { missingTranslation: 'error' | 'ignore' | 'warning' }
	) => unknown;
	makeLocalePlugin: (locale: string) => unknown;
	parsers: TranslationParser[];
	transformSync: (
		source: string,
		options: Record<string, unknown>
	) => { code?: string | null } | null;
};

type LocalizeState = {
	config: AngularLocalizeConfig;
	/* Dev's lookup reads it, and the page handler fills it, from
	 * different bundles: so it is shared state, not a module variable. */
	devTranslations: Map<string, Translations>;
	locales: string[];
	projectRoot: string;
	sourceLocale: string;
};

type LocalizedModule = {
	locale: string;
	localizedPath: string;
	messagesPath: string;
	missing: number;
};

type LoadedTranslations = { mtimeMs: number; translations: Translations };

const STATE_KEY = Symbol.for('absolutejs.angularLocalize');
const DEFAULT_SOURCE_LOCALE = 'en-US';
const LOCALIZE_CALL = '$localize';
const MESSAGES_SUFFIX = '.messages.json';

const readState = () => {
	const value: unknown = Reflect.get(globalThis, STATE_KEY);

	return isLocalizeState(value) ? value : undefined;
};

const isLocalizeState = (value: unknown): value is LocalizeState =>
	typeof value === 'object' &&
	value !== null &&
	'sourceLocale' in value &&
	'locales' in value;

let tools: Promise<LocalizeTools> | undefined;
const loadedTranslations = new Map<string, Promise<LoadedTranslations>>();
const freshCopies = new Map<string, Promise<boolean>>();
const builtCopies = new Map<string, boolean>();
const messageFiles = new Map<string, AngularLocalizePayload['translations']>();

/** Sets whether, and how, Angular pages are translated for the rest of this
 *  process. The build and `prepare()` call it with `angular.localize`. */
export const configureAngularLocalize = (
	config: AngularLocalizeConfig | undefined,
	projectRoot = process.cwd(),
	fallbackSourceLocale?: string
) => {
	loadedTranslations.clear();
	freshCopies.clear();
	builtCopies.clear();
	messageFiles.clear();
	if (!config) {
		Reflect.deleteProperty(globalThis, STATE_KEY);

		return;
	}
	const sourceLocale =
		config.sourceLocale ?? fallbackSourceLocale ?? DEFAULT_SOURCE_LOCALE;
	const state: LocalizeState = {
		config,
		devTranslations: new Map(),
		locales: [
			...new Set([sourceLocale, ...Object.keys(config.translations)])
		],
		projectRoot,
		sourceLocale
	};
	Reflect.set(globalThis, STATE_KEY, state);
};

export const isAngularLocalizeEnabled = () => readState() !== undefined;

const missingPackageError = (cause: unknown) => {
	const error = new Error(
		'`angular.localize` is on, but @angular/localize could not be loaded. ' +
			'Install it in the project: bun add @angular/localize'
	);
	error.cause = cause;

	return error;
};

const resolveFromProject = (specifier: string, projectRoot: string) => {
	try {
		return Bun.resolveSync(specifier, projectRoot);
	} catch (cause) {
		throw missingPackageError(cause);
	}
};

/* Resolved from the project, where the package is installed. Babel comes
 * from `@angular/localize`'s own dependencies, so the project installs
 * nothing else. */
const importTools = async (projectRoot: string) => {
	const toolsPath = resolveFromProject(
		'@angular/localize/tools',
		projectRoot
	);
	const module = await import(toolsPath);
	const babel = createRequire(toolsPath)('@babel/core');
	const loaded: LocalizeTools = {
		Diagnostics: module.Diagnostics,
		makeEs2015TranslatePlugin: module.makeEs2015TranslatePlugin,
		makeLocalePlugin: module.makeLocalePlugin,
		// Angular CLI's order: the first parser that can read a file wins.
		parsers: [
			new module.Xliff2TranslationParser(),
			new module.Xliff1TranslationParser(),
			new module.XtbTranslationParser(),
			new module.SimpleJsonTranslationParser(),
			new module.ArbTranslationParser()
		],
		transformSync: babel.transformSync
	};

	return loaded;
};

const loadTools = (projectRoot: string) => {
	tools ??= importTools(projectRoot);
	tools.catch(() => {
		tools = undefined;
	});

	return tools;
};

type RuntimeTranslate = (
	translations: Translations,
	messageParts: TemplateStringsArray,
	substitutions: readonly unknown[]
) => [TemplateStringsArray, readonly unknown[]];

/* Dev compiles templates when a component first renders (JIT), so their
 * text never reaches the translator as `$localize` calls: the compiled
 * template calls the global `$localize` then. That render is of one
 * locale's copy, in a request for that locale, and the copy's components
 * are its own, so translating by the request's locale caches the right
 * text. Production templates are compiled ahead and translated by the
 * build; it installs no lookup. */
const devTranslate =
	(runtimeTranslate: RuntimeTranslate) =>
	(messageParts: TemplateStringsArray, substitutions: readonly unknown[]) => {
		const state = readState();
		const translations = state?.devTranslations.get(localeOfRequest(state));
		if (!translations) return [messageParts, substitutions];
		try {
			return runtimeTranslate(translations, messageParts, substitutions);
		} catch {
			// Untranslated: the source text, as the build renders it.
			return [messageParts, substitutions];
		}
	};

/** Defines the global `$localize` on the server: untranslated in
 *  production, so a module the build did not translate renders its source
 *  text instead of throwing; translating by the request's locale in dev. */
export const installServerLocalize = async () => {
	const state = readState();
	if (!state) return;
	try {
		if (!Reflect.has(globalThis, LOCALIZE_CALL))
			await import(
				Bun.resolveSync('@angular/localize/init', state.projectRoot)
			);
		if (!isDevelopmentRuntime()) return;
		const runtime = await import(
			Bun.resolveSync('@angular/localize', state.projectRoot)
		);
		Reflect.set(
			Reflect.get(globalThis, LOCALIZE_CALL),
			'translate',
			devTranslate(runtime.ɵtranslate)
		);
	} catch {
		// Production needs none: the built copies call nothing. Dev
		// reports the missing package when it first translates.
	}
};

const parseTranslationFile = (
	parsers: TranslationParser[],
	filePath: string,
	contents: string,
	locale: string
) => {
	const parser = parsers
		.map((candidate) => ({
			analysis: candidate.analyze(filePath, contents),
			candidate
		}))
		.find(({ analysis }) => analysis.canParse);
	if (!parser || !parser.analysis.canParse)
		throw new Error(
			`[angular.localize] ${filePath} is not a translation file Angular can read (XLIFF 1.2 or 2.0, XTB, JSON or ARB).`
		);
	const bundle = parser.candidate.parse(
		filePath,
		contents,
		parser.analysis.hint
	);
	if (bundle.diagnostics.hasErrors)
		throw new Error(
			`[angular.localize] ${filePath}: ${bundle.diagnostics.messages
				.map((entry) => entry.message)
				.join('; ')}`
		);
	if (bundle.locale && bundle.locale !== locale)
		console.warn(
			`[angular.localize] ${filePath} says it is for "${bundle.locale}", but the config lists it for "${locale}"`
		);

	return bundle.translations;
};

const readTranslations = async (state: LocalizeState, locale: string) => {
	const relativePath = state.config.translations[locale];
	if (relativePath === undefined) return { mtimeMs: 0, translations: {} };
	const filePath = resolve(state.projectRoot, relativePath);
	const [{ parsers }, contents, stats] = await Promise.all([
		loadTools(state.projectRoot),
		Bun.file(filePath).text(),
		stat(filePath)
	]);

	return {
		mtimeMs: stats.mtimeMs,
		translations: parseTranslationFile(parsers, filePath, contents, locale)
	};
};

/* Read once; in dev, again when the file changes. */
const translationsFor = async (state: LocalizeState, locale: string) => {
	const cached = loadedTranslations.get(locale);
	const relativePath = state.config.translations[locale];
	if (cached && isDevelopmentRuntime() && relativePath !== undefined) {
		const [current, stats] = await Promise.all([
			cached,
			stat(resolve(state.projectRoot, relativePath))
		]);
		if (stats.mtimeMs === current.mtimeMs) return current;
	} else if (cached) return cached;
	const loading = readTranslations(state, locale);
	loadedTranslations.set(locale, loading);
	loading.catch(() => loadedTranslations.delete(locale));

	return loading;
};

/** The configured locales, source first, and the source locale. */
export const angularLocalizeLocales = () => {
	const state = readState();

	return state
		? { locales: state.locales, sourceLocale: state.sourceLocale }
		: undefined;
};

/** The message ids `locale`'s translation file translates. */
export const angularTranslatedIds = async (locale: string) => {
	const state = readState();
	if (!state) return new Set<string>();
	const { translations } = await translationsFor(state, locale);

	return new Set(Object.keys(translations));
};

/** Where a server module's copy for `locale` goes: beside it, so its
 *  relative imports still resolve. */
export const localizedModulePath = (modulePath: string, locale: string) =>
	modulePath.replace(/\.js$/, `.${locale}.js`);

const messagesPathOf = (localizedPath: string) =>
	localizedPath.replace(/\.js$/, MESSAGES_SUFFIX);

/* Every message the translator found, keyed the way the browser looks
 * them up: the translator asks for a message's id, then for its legacy
 * ids, and whichever the file has is the one the browser will ask for. */
const recordingUse = (
	translations: Translations,
	used: Record<string, string>
) =>
	new Proxy(translations, {
		get(target, key, receiver) {
			const value: unknown = Reflect.get(target, key, receiver);
			if (
				typeof key === 'string' &&
				Object.hasOwn(target, key) &&
				typeof value === 'object' &&
				value !== null &&
				'text' in value &&
				typeof value.text === 'string'
			)
				used[key] = value.text;

			return value;
		}
	});

const missingCount = (diagnostics: Diagnostics) =>
	diagnostics.messages.filter((entry) =>
		entry.message.startsWith('No translation found')
	).length;

/* Bun 1.5 preserves non-ASCII raw strings by lowering a tagged template to
 * $localize(__rawTemplate(raw)`…${0}…`, value). Angular's translation plugin
 * only sees tags. Restore the original raw metadata and substitutions in
 * the same Babel traversal, before Angular visits the replacement. */
const restoreLocalizeTags = ({
	types
}: typeof import('@babel/core')): import('@babel/core').PluginObj => ({
	visitor: {
		CallExpression(path) {
			const { callee, arguments: args } = path.node;
			if (!types.isIdentifier(callee, { name: LOCALIZE_CALL })) return;
			const [template, ...values] = args;
			if (!types.isTaggedTemplateExpression(template)) return;
			const { tag, quasi } = template;
			if (
				!types.isCallExpression(tag) ||
				tag.arguments.length !== 1 ||
				!types.isIdentifier(tag.callee, { name: '__rawTemplate' })
			)
				return;
			const [raw] = tag.arguments;
			if (
				!types.isArrayExpression(raw) ||
				raw.elements.length !== quasi.quasis.length ||
				values.length !== quasi.expressions.length ||
				!values.every((value) => types.isExpression(value)) ||
				!quasi.expressions.every((value) =>
					types.isNumericLiteral(value, { value: 0 })
				)
			)
				return;
			const strings = raw.elements;
			if (!strings.every((value) => types.isStringLiteral(value))) return;
			for (const [index, part] of quasi.quasis.entries()) {
				const original = strings[index];
				if (original) part.value.raw = original.value;
			}
			quasi.expressions = values;
			path.replaceWith(types.taggedTemplateExpression(callee, quasi));
		}
	}
});

/** Writes `modulePath`'s copy for `locale`, and the translations it used.
 *  Returns how many of its messages the locale's file does not translate. */
export const localizeModule = async (modulePath: string, locale: string) => {
	const state = readState();
	if (!state) throw new Error('[angular.localize] is not configured');
	const [loadedTools, { translations }, source] = await Promise.all([
		loadTools(state.projectRoot),
		translationsFor(state, locale),
		Bun.file(modulePath).text()
	]);
	const used: Record<string, string> = {};
	const diagnostics = new loadedTools.Diagnostics();
	const strategy =
		locale === state.sourceLocale
			? 'ignore'
			: (state.config.missingTranslation ?? 'warning');
	const result = loadedTools.transformSync(source, {
		babelrc: false,
		compact: false,
		configFile: false,
		filename: modulePath,
		// The server bundle carries an inline map back to the source;
		// the copy keeps one, so its errors still point there.
		inputSourceMap: true,
		plugins: [
			restoreLocalizeTags,
			loadedTools.makeEs2015TranslatePlugin(
				diagnostics,
				recordingUse(translations, used),
				// Counted below and reported once per locale, not once
				// per message.
				{
					missingTranslation:
						strategy === 'error' ? 'error' : 'warning'
				}
			),
			loadedTools.makeLocalePlugin(locale)
		],
		sourceMaps: 'inline',
		sourceType: 'module'
	});
	const missing = strategy === 'ignore' ? 0 : missingCount(diagnostics);
	if (strategy === 'error' && diagnostics.hasErrors)
		throw new Error(
			`[angular.localize] ${modulePath} has messages "${locale}" does not translate:\n${diagnostics.messages
				.map((entry) => `  ${entry.message}`)
				.join('\n')}`
		);
	const localizedPath = localizedModulePath(modulePath, locale);
	await Promise.all([
		Bun.write(localizedPath, withoutBunPragma(result?.code ?? source)),
		Bun.write(messagesPathOf(localizedPath), JSON.stringify(used))
	]);

	return {
		localizedPath,
		messagesPath: messagesPathOf(localizedPath),
		missing
	};
};

/* Bun reads a file that starts with its `// @bun` pragma as Latin-1, and
 * Babel prints Angular's `ɵ` identifiers as UTF-8 where Bun had escaped
 * them. The copy is no longer Bun's output, so it loses the pragma and is
 * read as the UTF-8 it is. */
const withoutBunPragma = (code: string) =>
	code.replace(/^\/\/ @bun\b[^\n]*\n/, '');

const usesLocalize = async (modulePath: string) =>
	(await Bun.file(modulePath).text()).includes(LOCALIZE_CALL);

/** The build's step: every server module that uses `$localize` gets a
 *  copy per locale. Returns the files written, for the build's output
 *  record. */
export const localizeAngularServerOutputs = async (modulePaths: string[]) => {
	const state = readState();
	if (!state) return [];
	const candidates = (
		await Promise.all(
			modulePaths
				.filter((path) => path.endsWith('.js'))
				.map(async (path) => ((await usesLocalize(path)) ? path : ''))
		)
	).filter(Boolean);
	const jobs = candidates.flatMap((modulePath) =>
		state.locales.map((locale) => ({ locale, modulePath }))
	);
	// One at a time: Babel runs on the main thread either way.
	const results = await jobs.reduce(
		async (previous, { locale, modulePath }) => [
			...(await previous),
			{ locale, ...(await localizeModule(modulePath, locale)) }
		],
		Promise.resolve<LocalizedModule[]>([])
	);
	const missingByLocale = new Map<string, number>();
	for (const { locale, missing } of results)
		missingByLocale.set(
			locale,
			(missingByLocale.get(locale) ?? 0) + missing
		);
	for (const [locale, missing] of missingByLocale)
		if (missing > 0)
			console.warn(
				`[angular.localize] ${missing} message${missing === 1 ? '' : 's'} with no "${locale}" translation; the source text is used`
			);

	return results.flatMap(({ localizedPath, messagesPath }) => [
		localizedPath,
		messagesPath
	]);
};

const mtimeOf = async (path: string) => {
	try {
		return (await stat(path)).mtimeMs;
	} catch {
		return undefined;
	}
};

/* Dev: the copy is written on first use and rewritten when the page's
 * module or the locale's translations are newer. Every page gets one,
 * `$localize` in it or not: its templates are compiled per copy, when it
 * first renders (see devTranslate). False when the module is gone. */
const ensureFreshCopy = async (
	state: LocalizeState,
	modulePath: string,
	locale: string
) => {
	const localizedPath = localizedModulePath(modulePath, locale);
	const relativePath = state.config.translations[locale];
	const [moduleTime, copyTime, translationTime] = await Promise.all([
		mtimeOf(modulePath),
		mtimeOf(localizedPath),
		relativePath === undefined
			? Promise.resolve(0)
			: mtimeOf(resolve(state.projectRoot, relativePath))
	]);
	if (moduleTime === undefined) return false;
	const newest = Math.max(moduleTime, translationTime ?? 0);
	if (copyTime !== undefined && copyTime >= newest) return true;
	await localizeModule(modulePath, locale);

	return true;
};

const freshCopy = (
	state: LocalizeState,
	modulePath: string,
	locale: string
) => {
	const key = `${modulePath}\0${locale}`;
	const pending = freshCopies.get(key);
	if (pending) return pending;
	const checking = ensureFreshCopy(state, modulePath, locale).finally(() =>
		freshCopies.delete(key)
	);
	freshCopies.set(key, checking);

	return checking;
};

/* Production: the build wrote the copies; whether one exists is read once. */
const builtCopyExists = async (localizedPath: string) => {
	const known = builtCopies.get(localizedPath);
	if (known !== undefined) return known;
	const exists = await Bun.file(localizedPath).exists();
	builtCopies.set(localizedPath, exists);

	return exists;
};

const readMessages = async (localizedPath: string) => {
	const messagesPath = messagesPathOf(localizedPath);
	const cached = messageFiles.get(messagesPath);
	if (cached) return cached;
	try {
		const parsed: unknown = JSON.parse(await Bun.file(messagesPath).text());
		const messages =
			typeof parsed === 'object' && parsed !== null
				? Object.fromEntries(
						Object.entries(parsed).filter(
							(entry): entry is [string, string] =>
								typeof entry[1] === 'string'
						)
					)
				: {};
		messageFiles.set(messagesPath, messages);

		return messages;
	} catch {
		return {};
	}
};

/* The request's locale when it is one with translations or the source
 * locale itself; then its language alone (`fr-CA` finds `fr`); else the
 * source locale. */
const localeOfRequest = (state: LocalizeState) => {
	const requested = readRequestLocale()?.locale;
	if (requested === undefined) return state.sourceLocale;
	if (state.locales.includes(requested)) return requested;
	const [language] = requested.split('-');

	return (
		state.locales.find((locale) => locale === language) ??
		state.sourceLocale
	);
};

/* Dev hands the browser the locale's whole file: its templates compile in
 * the browser too, so which messages a page uses is not known ahead. */
const resolveInDev = async (
	state: LocalizeState,
	modulePath: string,
	locale: string
) => {
	const { translations } = await translationsFor(state, locale);
	state.devTranslations.set(locale, translations);
	const hasCopy = await freshCopy(state, modulePath, locale);

	return {
		modulePath: hasCopy
			? localizedModulePath(modulePath, locale)
			: modulePath,
		payload: {
			locale,
			translations: Object.fromEntries(
				Object.entries(translations).map(([id, { text }]) => [id, text])
			)
		}
	};
};

/** The specifiers the browser's Angular vendor must include. */
export const angularLocalizeVendorSpecifiers = () =>
	isAngularLocalizeEnabled()
		? ['@angular/localize', '@angular/localize/init']
		: [];

/** The server module to render the current request with, and the payload
 *  the page hands the browser. Without `angular.localize`, or for a module
 *  that is not a built bundle, the module itself and no payload. */
export const resolveLocalizedAngularPage = async (modulePath: string) => {
	const state = readState();
	if (!state || !modulePath.endsWith('.js'))
		return { modulePath, payload: undefined };
	const locale = localeOfRequest(state);
	const localizedPath = localizedModulePath(modulePath, locale);
	if (isDevelopmentRuntime()) return resolveInDev(state, modulePath, locale);
	if (!(await builtCopyExists(localizedPath)))
		return { modulePath, payload: { locale, translations: {} } };

	return {
		modulePath: localizedPath,
		payload: { locale, translations: await readMessages(localizedPath) }
	};
};
