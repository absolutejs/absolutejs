/* BUN-TRANSPILER-SOURCEMAP-LEGACY: server stack traces for Angular in dev.
 *
 * Angular SSR imports `compileAngularFileJIT`'s per-file `.js` directly, and
 * stock Bun's `Bun.Transpiler` cannot return a source map (it accepts
 * `sourcemap` and ignores it: oven-sh/bun#30538, closed as not planned). So a
 * thrown error named a line of the generated file. AbsoluteJS's patched Bun
 * (1.4.5+absolute.1 and later) carries the fix, and this module uses it when
 * the running Bun has it. On any other Bun every function here returns the
 * output unchanged, which is the behavior before this module existed.
 *
 * Bun's runtime only reads an inline source map from an imported `.js` that
 * starts with `// @bun`. That pragma also tells Bun the file is already
 * transpiled: it is handed to JavaScriptCore as written and decoded as
 * Latin-1. So a file gets the pragma and a map only when that changes
 * nothing else about how it runs:
 *   - no non-ASCII character, since Latin-1 decoding would garble it;
 *   - no `require`, which the skipped transform would have provided.
 * A file that fails either test is re-transpiled for `target: 'bun'`, whose
 * output is ASCII-escaped and has `require` wired up, exactly as the runtime
 * transform would have produced. The one case that keeps the old output and
 * gets no map is non-ASCII text next to a tagged template: `target: 'bun'`
 * escapes a template's raw strings on Bun 1.4.5 (oven-sh/bun#8745, fixed
 * upstream for 1.4.6), and the same file is served to the browser.
 *
 * Remove this module, and the calls into it, when the minimum Bun returns a
 * map from `Bun.Transpiler` and reads inline maps without the pragma. */
import { dirname, relative } from 'node:path';
import type {
	AngularJitOutput,
	AngularJitSourceMap,
	AngularJitTranspilerOptions
} from '../../types/angular';
import {
	buildLineRemap,
	remapSourceLines,
	splitInlineSourcemap
} from './chainInlineSourcemaps';
import { inlineSourceMapComment } from './inlineSourceMapComment';

const BUN_PRAGMA = '// @bun\n';
const NON_ASCII = /[\u0080-\uffff]/;
const USES_REQUIRE = /\brequire\b/;
/* A template literal directly after an identifier, `)` or `]` is tagged. */
const TAGGED_TEMPLATE = /[\w$)\]]`/;

let transpilerEmitsSourcemaps: boolean | undefined;

/** Whether this Bun's `Bun.Transpiler` returns a source map. Asked by
 *  behavior: stock Bun accepts the option and returns none. */
export const angularJitSourcemapsSupported = () => {
	if (transpilerEmitsSourcemaps !== undefined)
		return transpilerEmitsSourcemaps;
	const options: AngularJitTranspilerOptions = {
		loader: 'ts',
		sourcemap: 'inline'
	};
	try {
		transpilerEmitsSourcemaps = new Bun.Transpiler(options)
			.transformSync('export const probe = 1;')
			.includes('sourceMappingURL=');
	} catch {
		transpilerEmitsSourcemaps = false;
	}

	return transpilerEmitsSourcemaps;
};

/** The transpile step for one Angular file: JavaScript plus, where this Bun
 *  can produce one and the file can carry it, a map back to the input. */
export const createAngularJitTranspiler = (tsconfig: string) => {
	const plain = new Bun.Transpiler({ loader: 'ts', tsconfig });
	if (!angularJitSourcemapsSupported())
		return (input: string) => {
			const map: AngularJitSourceMap = null;

			return { code: plain.transformSync(input), map };
		};

	const mappedOptions: AngularJitTranspilerOptions = {
		loader: 'ts',
		sourcemap: 'inline',
		tsconfig
	};
	const mapped = new Bun.Transpiler(mappedOptions);
	const mappedForBun = new Bun.Transpiler({
		...mappedOptions,
		target: 'bun'
	});

	return (input: string) => {
		const direct = splitInlineSourcemap(mapped.transformSync(input));
		const hasNonAscii = NON_ASCII.test(direct.body);
		if (!hasNonAscii && !USES_REQUIRE.test(direct.body))
			return { code: direct.body, map: direct.map };
		if (hasNonAscii && TAGGED_TEMPLATE.test(direct.body)) {
			const map: AngularJitSourceMap = null;

			return { code: direct.body, map };
		}
		const forBun = splitInlineSourcemap(mappedForBun.transformSync(input));

		return { code: forBun.body, map: forBun.map };
	};
};

/** `output.code` as it is written: with the pragma and a map naming the
 *  file on disk, or untouched when there is no map to attach. */
export const withAngularJitSourcemap = (output: AngularJitOutput) => {
	const { code, diskSource, map, sourcePath, targetPath, transformInput } =
		output;
	if (!map) return code;
	const mappings =
		transformInput === diskSource
			? map.mappings
			: remapSourceLines(
					map.mappings,
					buildLineRemap(transformInput, diskSource)
				);
	const source = relative(dirname(targetPath), sourcePath).replace(
		/\\/g,
		'/'
	);

	return `${BUN_PRAGMA}${code}${inlineSourceMapComment({
		...map,
		// The pragma is one generated line ahead of the mapped code.
		mappings: `;${mappings}`,
		sources: [source],
		// The source is a real file; Bun needs the key, not the text.
		sourcesContent: [null]
	})}\n`;
};

const withoutPragma = (body: string, pragmaStart: number) =>
	body.slice(0, pragmaStart) + body.slice(pragmaStart + BUN_PRAGMA.length);

/** Put a compiled Angular file back in the shape Bun reads a map from, after
 *  a later pass edited it: the pragma first, the map comment last, and the
 *  map moved down by however many lines were added above the code. A file
 *  that can no longer carry a map loses the pragma with it. Output without a
 *  map (stock Bun, AOT) is returned as given. */
export const finishAngularJitOutput = (content: string) => {
	const { body, map } = splitInlineSourcemap(content);
	if (!map) return content;
	const pragmaStart = body.startsWith(BUN_PRAGMA)
		? 0
		: body.indexOf(`\n${BUN_PRAGMA}`) + 1;
	if (pragmaStart === 0 && !body.startsWith(BUN_PRAGMA)) return body;
	if (NON_ASCII.test(body)) return withoutPragma(body, pragmaStart);
	const addedAbove = body.slice(0, pragmaStart);
	const addedLines = addedAbove.split('\n').length - 1;
	const code = `${BUN_PRAGMA}${withoutPragma(body, pragmaStart)}`;

	return `${code.replace(/\n*$/, '')}${inlineSourceMapComment({
		...map,
		mappings: `${';'.repeat(addedLines)}${map.mappings}`
	})}\n`;
};
