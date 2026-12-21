import { readFile, rm } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import {
	angularLocalizeLocales,
	angularTranslatedIds,
	configureAngularLocalize
} from '../../angular/localize';
import {
	ANGULAR_EXTRACT_EXTENSION,
	ANGULAR_EXTRACT_FORMATS,
	extractAngularMessages,
	isAngularExtractFormat
} from '../../angular/localizeExtract';
import { SERVER_OUTPUTS_FILE } from '../../core/serverOnlyStaticFiles';
import { loadConfig } from '../../utils/loadConfig';

/* `absolute i18n extract --angular [--format xlf|xlf2|xmb|json|arb]
 *  [--out <file>] [--json] [--config <path>]`
 *
 * Writes the messages of the project's Angular pages (`i18n` attributes
 * and `$localize`) as a translation file, then lists what each locale in
 * `angular.localize.translations` does not translate yet. A message's id
 * is the one Angular's compiler gives it, so the pages are compiled
 * first: a production build into a folder of its own, which is removed
 * afterwards. Like the catalog extract, the list is a translator's to-do
 * list, not a gate: it exits 0. */

const USAGE = `Usage: absolute i18n extract --angular [--format ${ANGULAR_EXTRACT_FORMATS.join('|')}] [--out <file>] [--json] [--config <path>]`;
const BUILD_DIRECTORY = join('.absolutejs', 'i18n-extract');
const LOCALIZE_CALL = '$localize';

type LocaleReport = { locale: string; missing: string[] };
type CompiledMessage = { id: string; legacyIds?: string[] };

const namedArg = (args: string[], name: string) => {
	const index = args.indexOf(name);

	return index < 0 ? undefined : args[index + 1];
};

const fail = (message: string) => {
	console.error(message);
	console.error(USAGE);
	process.exit(1);
};

/* Beside the translation files the config already names, else at the
 * project's root, as Angular CLI writes it. */
const defaultOutput = (
	translations: Record<string, string> | undefined,
	extension: string
) => {
	const [first] = Object.values(translations ?? {});

	return join(first ? dirname(first) : '.', `messages.${extension}`);
};

const runBuild = async (configPath: string | undefined) => {
	const [, cli] = process.argv;
	if (!cli) throw new Error('Cannot find the absolute CLI to build with');
	const proc = Bun.spawn(
		[
			process.execPath,
			cli,
			'build',
			'--outdir',
			BUILD_DIRECTORY,
			...(configPath ? ['--config', configPath] : [])
		],
		{
			env: { ...process.env, NODE_ENV: 'production' },
			stderr: 'pipe',
			stdout: 'pipe'
		}
	);
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited
	]);
	if (code === 0) return;
	process.stderr.write(stdout);
	process.stderr.write(stderr);
	throw new Error('The build the extraction reads from failed');
};

/* The Angular server modules that still call `$localize`: a page's own
 * bundle holds its components, so together they hold every message. The
 * translated copies the build writes beside them call nothing. */
const compiledModules = async (buildDirectory: string) => {
	const listed: unknown = JSON.parse(
		await readFile(join(buildDirectory, SERVER_OUTPUTS_FILE), 'utf-8')
	);
	const paths = Array.isArray(listed)
		? listed.filter(
				(entry): entry is string =>
					typeof entry === 'string' && entry.endsWith('.js')
			)
		: [];
	const modules = await Promise.all(
		paths.map(async (path) => {
			const absolute = join(buildDirectory, path);
			const source = await readFile(absolute, 'utf-8');

			return source.includes(LOCALIZE_CALL) ? absolute : '';
		})
	);

	return modules.filter(Boolean);
};

const reportLocales = async (messages: CompiledMessage[]) => {
	const configured = angularLocalizeLocales();
	if (!configured) return [];
	const locales = configured.locales.filter(
		(locale) => locale !== configured.sourceLocale
	);

	return Promise.all(
		locales.map(async (locale) => {
			const translated = await angularTranslatedIds(locale);
			const missing = messages
				.filter(
					({ id, legacyIds = [] }) =>
						!translated.has(id) &&
						!legacyIds.some((legacy) => translated.has(legacy))
				)
				.map(({ id }) => id)
				// The build's file order is not stable; the list is.
				.sort();
			const report: LocaleReport = { locale, missing };

			return report;
		})
	);
};

const printHuman = (
	outputPath: string,
	count: number,
	reports: LocaleReport[]
) => {
	console.log(
		`${count} message${count === 1 ? '' : 's'} written to ${outputPath}`
	);
	reports.forEach(({ locale, missing }) => {
		if (missing.length === 0) {
			console.log(`✓ ${locale}`);

			return;
		}
		console.log(`\n${locale}  ${missing.length} untranslated`);
		missing.forEach((id) => console.log(`  + ${id}`));
	});
};

export const i18nExtractAngular = async (args: string[]) => {
	const format = namedArg(args, '--format') ?? 'xlf';
	if (!isAngularExtractFormat(format))
		return fail(`Unknown format "${format}"`);
	const configPath = namedArg(args, '--config');
	const config = await loadConfig(configPath);
	const projectRoot = process.cwd();
	const localize = config.angular?.localize;
	configureAngularLocalize(localize, projectRoot, config.i18n?.defaultLocale);
	const sourceLocale =
		localize?.sourceLocale ?? config.i18n?.defaultLocale ?? 'en-US';
	const outputPath = resolve(
		projectRoot,
		namedArg(args, '--out') ??
			defaultOutput(
				localize?.translations,
				ANGULAR_EXTRACT_EXTENSION[format]
			)
	);
	const buildDirectory = resolve(projectRoot, BUILD_DIRECTORY);

	try {
		await runBuild(configPath);
		const messages = await extractAngularMessages({
			files: await compiledModules(buildDirectory),
			format,
			generatedRoots: [
				buildDirectory,
				resolve(projectRoot, '.absolutejs')
			],
			outputPath,
			projectRoot,
			sourceLocale
		});
		const reports = await reportLocales(messages);
		const shownPath = relative(projectRoot, outputPath);
		if (args.includes('--json'))
			console.log(
				JSON.stringify(
					{
						locales: reports,
						messages: messages.length,
						output: shownPath
					},
					null,
					2
				)
			);
		else printHuman(shownPath, messages.length, reports);
	} finally {
		await rm(buildDirectory, { force: true, recursive: true });
	}

	return undefined;
};
