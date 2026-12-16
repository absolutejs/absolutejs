import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { maskLiterals } from './maskLiterals';

/** A browser `Buffer` for code that reaches for Node's global.
 *
 *  Next's client bundle provides one (webpack's `ProvidePlugin` adds an
 *  import of the `buffer` package to every module that names `Buffer`), so
 *  libraries written for both lean on it: `@hapi/hoek`, Mantine's
 *  dependencies. Bun's browser target polyfills an IMPORT of `node:buffer`
 *  but leaves a bare `Buffer` alone, so the same code threw "Buffer is not
 *  defined" in a converted app.
 *
 *  The same here, after bundling: a client output that names a free
 *  `Buffer` imports this file, which sets `globalThis.Buffer` once, and
 *  the file is built only when some output needs it. The import is
 *  appended rather than prepended. An import declaration is hoisted
 *  wherever it is written, so it still runs before the module's body, and
 *  a minified output (one line) keeps every source-map column. Each output
 *  that names `Buffer` imports it itself, so a shared chunk evaluated
 *  first has it too. */

/** Where the shim is written, under the build directory, and served. */
export const BUFFER_GLOBAL_PATH = 'absolute/buffer.js';
export const BUFFER_GLOBAL_URL = `/${BUFFER_GLOBAL_PATH}`;

/* `Buffer` as an identifier: not a property (`x.Buffer`), not part of a
 * longer name (`ArrayBuffer`, `isBuffer`). Object keys are taken out
 * first. */
const FREE_BUFFER = /(?<![.\w$])Buffer(?![\w$])/;
const OBJECT_KEY = /[{,]\s*Buffer\s*:/g;
/* A module that binds `Buffer` itself (the polyfill bundled into a
 * development build, an explicit import) needs nothing. */
const OWN_BUFFER =
	/\b(?:var|let|const|function|class)\s+Buffer\b|\bimport\s*\{[^}]*\bBuffer\b[^}]*\}|\bas\s+Buffer\b/;
const SOURCE_MAP_COMMENT = /\n\/\/# sourceMappingURL=[^\n]*\s*$/;

/** Whether a bundled module reads the global `Buffer`. */
export const referencesBufferGlobal = (content: string) => {
	if (!content.includes('Buffer')) return false;
	const { masked } = maskLiterals(content, { allStrings: true });
	if (OWN_BUFFER.test(masked)) return false;

	return FREE_BUFFER.test(masked.replace(OBJECT_KEY, ''));
};

/** `content` with an import of the shim, before a trailing source-map
 *  comment if there is one. */
export const withBufferGlobal = (content: string) => {
	const statement = `\nimport "${BUFFER_GLOBAL_URL}";`;
	const comment = SOURCE_MAP_COMMENT.exec(content);
	if (comment === null) return `${content}${statement}\n`;

	return `${content.slice(0, comment.index)}${statement}${content.slice(comment.index)}`;
};

const SHIM_SOURCE = `import { Buffer } from 'node:buffer';

if (typeof globalThis.Buffer === 'undefined') globalThis.Buffer = Buffer;
`;

/** Writes the shim to `<buildPath>/absolute/buffer.js`. */
export const provideBufferGlobalIn = async (
	directory: string,
	buildPath: string,
	minify: boolean
) => {
	const files = [
		...new Bun.Glob('**/*.js').scanSync({ absolute: true, cwd: directory })
	];
	const provided = await Promise.all(
		files.map(async (file) => {
			const content = await Bun.file(file).text();
			if (!referencesBufferGlobal(content)) return false;
			await writeFile(file, withBufferGlobal(content));

			return true;
		})
	);
	if (provided.includes(true)) await writeBufferGlobal(buildPath, minify);
};
export const writeBufferGlobal = async (buildPath: string, minify: boolean) => {
	const outputPath = join(buildPath, BUFFER_GLOBAL_PATH);
	const entry = join(dirname(outputPath), '.buffer-entry.js');
	await mkdir(dirname(outputPath), { recursive: true });
	await writeFile(entry, SHIM_SOURCE);
	try {
		const result = await Bun.build({
			entrypoints: [entry],
			format: 'esm',
			minify,
			target: 'browser'
		});
		const [output] = result.outputs;
		if (!result.success || output === undefined)
			throw new AggregateError(
				result.logs,
				'Building the browser Buffer failed'
			);
		await writeFile(outputPath, await output.text());
	} finally {
		await rm(entry, { force: true });
	}
};
