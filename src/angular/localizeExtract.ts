import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/* Message extraction for `angular.localize`: the messages Angular's
 * compiler turned `i18n` attributes and `$localize` into, written as a
 * translation file. Angular's own extractor and serializers do the work
 * (`@angular/localize/tools`, what `ng extract-i18n` runs), over compiled
 * code: a message's id is computed by the compiler, so reading templates
 * any other way would get ids that do not match the ones it renders. */

export const ANGULAR_EXTRACT_FORMATS = [
	'xlf',
	'xlf2',
	'xmb',
	'json',
	'arb'
] as const;

export type AngularExtractFormat = (typeof ANGULAR_EXTRACT_FORMATS)[number];

export const ANGULAR_EXTRACT_EXTENSION: Record<AngularExtractFormat, string> = {
	arb: 'arb',
	json: 'json',
	xlf: 'xlf',
	xlf2: 'xlf',
	xmb: 'xmb'
};

export const isAngularExtractFormat = (
	value: string
): value is AngularExtractFormat =>
	ANGULAR_EXTRACT_FORMATS.some((format) => format === value);

type ExtractedMessage = {
	id: string;
	legacyIds?: string[];
	location?: { file: string };
	messagePartLocations?: unknown;
	substitutionLocations?: unknown;
	text: string;
};

type Diagnostics = {
	formatDiagnostics: (message: string) => string;
	hasErrors: boolean;
	messages: unknown[];
};

type Serializer = { serialize: (messages: ExtractedMessage[]) => string };
type SerializerConstructor = new (...args: unknown[]) => Serializer;
type SerializerTools = {
	ArbTranslationSerializer: SerializerConstructor;
	SimpleJsonTranslationSerializer: SerializerConstructor;
	Xliff1TranslationSerializer: SerializerConstructor;
	Xliff2TranslationSerializer: SerializerConstructor;
	XmbTranslationSerializer: SerializerConstructor;
};
type MessageExtractor = {
	extractMessages: (file: string) => ExtractedMessage[];
};

export type AngularExtractOptions = {
	/** The compiled modules to read. */
	files: string[];
	/** Folders of generated code: a location inside one is dropped. */
	generatedRoots: string[];
	format: AngularExtractFormat;
	outputPath: string;
	projectRoot: string;
	sourceLocale: string;
};

const resolveFrom = (specifier: string, from: string) => {
	try {
		return Bun.resolveSync(specifier, from);
	} catch (cause) {
		const error = new Error(
			'Extracting Angular messages needs @angular/localize installed in the project: bun add @angular/localize'
		);
		error.cause = cause;
		throw error;
	}
};

const serializerFor = (
	tools: SerializerTools,
	{ format, outputPath, sourceLocale }: AngularExtractOptions,
	fileSystem: unknown
) => {
	const root = dirname(outputPath);
	if (format === 'xlf')
		return new tools.Xliff1TranslationSerializer(
			sourceLocale,
			root,
			false,
			{},
			fileSystem
		);
	if (format === 'xlf2')
		return new tools.Xliff2TranslationSerializer(
			sourceLocale,
			root,
			false,
			{},
			fileSystem
		);
	if (format === 'xmb')
		return new tools.XmbTranslationSerializer(root, false, fileSystem);
	if (format === 'json')
		return new tools.SimpleJsonTranslationSerializer(sourceLocale);

	return new tools.ArbTranslationSerializer(sourceLocale, root, fileSystem);
};

/* A location is a translator's hint: the file and line a message is in,
 * and the source text of each placeholder (`equiv-text`). Angular's
 * compile step writes no source map, so the build's maps stop at the
 * compiled module, and a location there would name a file that is
 * deleted after the extraction and show a placeholder as `"\uFFFD0\uFFFD"`.
 * Such a message is written without them. */
const withoutGeneratedLocations = (
	message: ExtractedMessage,
	{ generatedRoots }: AngularExtractOptions
) => {
	const file = message.location?.file;
	if (
		file === undefined ||
		!generatedRoots.some((root) => file.startsWith(root))
	)
		return message;
	const {
		location: _location,
		messagePartLocations: _parts,
		substitutionLocations: _substitutions,
		...rest
	} = message;

	return rest;
};

/** Reads every message in `files`, writes them to `outputPath` in
 *  `format`, and returns them. The same message found in several files
 *  (a component two pages share) is written once. Two different messages
 *  under one custom id fail. */
export const extractAngularMessages = async (
	options: AngularExtractOptions
) => {
	const toolsPath = resolveFrom(
		'@angular/localize/tools',
		options.projectRoot
	);
	const tools = await import(toolsPath);
	const compilerCli = await import(
		resolveFrom(
			'@angular/compiler-cli/private/localize',
			dirname(toolsPath)
		)
	);
	const fileSystem = new compilerCli.NodeJSFileSystem();
	compilerCli.setFileSystem(fileSystem);
	const logger = new compilerCli.ConsoleLogger(compilerCli.LogLevel.warn);
	const extractor: MessageExtractor = new tools.MessageExtractor(
		fileSystem,
		logger,
		{
			basePath: options.projectRoot,
			// The server bundles map back to the project's source files, so
			// each message's location names the component it came from.
			useSourceMaps: true
		}
	);
	const messages: ExtractedMessage[] = options.files
		.flatMap((file) => extractor.extractMessages(file))
		.map((message) => withoutGeneratedLocations(message, options));
	const diagnostics: Diagnostics = tools.checkDuplicateMessages(
		fileSystem,
		messages,
		'warning',
		options.projectRoot
	);
	if (diagnostics.hasErrors)
		throw new Error(
			diagnostics.formatDiagnostics('Failed to extract messages')
		);
	if (diagnostics.messages.length > 0)
		console.warn(
			diagnostics.formatDiagnostics('Messages extracted with warnings')
		);
	const serialized = serializerFor(tools, options, fileSystem).serialize(
		messages
	);
	await mkdir(dirname(options.outputPath), { recursive: true });
	await writeFile(options.outputPath, serialized);

	const unique = new Map(messages.map((message) => [message.id, message]));

	return [...unique.values()];
};
