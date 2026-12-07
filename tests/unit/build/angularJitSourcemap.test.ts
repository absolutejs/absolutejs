import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	angularJitSourcemapsSupported,
	createAngularJitTranspiler,
	finishAngularJitOutput,
	withAngularJitSourcemap
} from '../../../src/build/angularJitSourcemap';
import { splitInlineSourcemap } from '../../../src/build/chainInlineSourcemaps';
import { inlineSourceMapComment } from '../../../src/build/inlineSourceMapComment';
import type { AngularJitOutput } from '../../../types/angular';

const TSCONFIG = JSON.stringify({
	compilerOptions: {
		emitDecoratorMetadata: true,
		experimentalDecorators: true
	}
});
const PRAGMA = '// @bun\n';
const map = (mappings: string) => ({
	mappings,
	names: [],
	sources: ['../src/widget.ts'],
	sourcesContent: [null],
	version: 3 as const
});
const mapped = (code: string, mappings = ';AAAA') =>
	`${PRAGMA}${code}${inlineSourceMapComment(map(mappings))}\n`;
const mappingsOf = (text: string) => splitInlineSourcemap(text).map?.mappings;

const caught = (run: () => unknown) => {
	try {
		return run();
	} catch (error) {
		return error;
	}
};

const directory = mkdtempSync(join(tmpdir(), 'angular-jit-sourcemap-'));
afterAll(() => rmSync(directory, { force: true, recursive: true }));

describe('finishAngularJitOutput', () => {
	test('output without a map is returned as given', () => {
		const aot = `import '@angular/compiler';\nexport class A {}\n`;
		expect(finishAngularJitOutput(aot)).toBe(aot);
		const bundle = `${PRAGMA}export class A {}\n`;
		expect(finishAngularJitOutput(bundle)).toBe(bundle);
	});

	test('already finished output is unchanged, so an unchanged file is not rewritten', () => {
		const finished = mapped('export class A {}');
		expect(finishAngularJitOutput(finished)).toBe(finished);
	});

	test('code appended after the map moves above it', () => {
		const finished = finishAngularJitOutput(
			`${mapped('export class A {}')}\nexport default A;\n`
		);
		expect(finished.startsWith(`${PRAGMA}export class A {}\n`)).toBe(true);
		expect(finished).toContain('export default A;\n//# sourceMappingURL=');
		expect(finished.endsWith('\n')).toBe(true);
		expect(mappingsOf(finished)).toBe(';AAAA');
	});

	test('a line added above the code keeps the pragma first and moves the map down by that line', () => {
		const finished = finishAngularJitOutput(
			`import '@angular/compiler';\n${mapped('export class A {}')}`
		);
		expect(
			finished.startsWith(
				`${PRAGMA}import '@angular/compiler';\nexport class A {}\n`
			)
		).toBe(true);
		expect(mappingsOf(finished)).toBe(';;AAAA');
		expect(finishAngularJitOutput(finished)).toBe(finished);
	});

	test('non-ASCII text added later drops the pragma and the map, since Bun would read the file as Latin-1', () => {
		const finished = finishAngularJitOutput(
			`${mapped('export class A {}')}\nexport const label = "café";\n`
		);
		expect(finished).not.toContain(PRAGMA);
		expect(finished).not.toContain('sourceMappingURL');
		expect(finished).toContain('export const label = "café";');
	});

	test('a map whose pragma is gone is dropped rather than left to mislead', () => {
		const finished = finishAngularJitOutput(
			`export class A {}${inlineSourceMapComment(map('AAAA'))}\n`
		);
		expect(finished).not.toContain('sourceMappingURL');
	});
});

describe('withAngularJitSourcemap', () => {
	const base: Pick<AngularJitOutput, 'code' | 'sourcePath' | 'targetPath'> = {
		code: 'export class A {}\n',
		sourcePath: '/app/src/widget.ts',
		targetPath: '/app/.absolutejs/generated/angular/src/widget.js'
	};

	test('without a map the code is written as it was', () => {
		expect(
			withAngularJitSourcemap({
				...base,
				diskSource: 'x',
				map: null,
				transformInput: 'x'
			})
		).toBe(base.code);
	});

	test('the map names the file on disk, relative to the output, one line below the pragma', () => {
		const written = withAngularJitSourcemap({
			...base,
			diskSource: 'export class A {}',
			map: map('AAAA'),
			transformInput: 'export class A {}'
		});
		expect(written.startsWith(PRAGMA)).toBe(true);
		const written_map = splitInlineSourcemap(written).map;
		expect(written_map?.sources).toEqual(['../../../../src/widget.ts']);
		expect(written_map?.sourcesContent).toEqual([null]);
		expect(written_map?.mappings).toBe(';AAAA');
	});

	test('lines the transpiler saw are mapped back to where they are on disk', () => {
		// The transpiler was given a copy with one line inserted at the top
		// (an inlined template, an injected import): its line 1 is line 0
		// on disk.
		const written = withAngularJitSourcemap({
			...base,
			diskSource: 'export class A {}',
			// Generated line 0 maps to input line 1, column 0.
			map: map('AACA'),
			transformInput: 'const injected = 1;\nexport class A {}'
		});
		expect(splitInlineSourcemap(written).map?.mappings).toBe(';AAAA');
	});
});

describe('createAngularJitTranspiler', () => {
	const transpile = createAngularJitTranspiler(TSCONFIG);
	const supported = angularJitSourcemapsSupported();

	test('a Bun without transpiler source maps gets the output it always got', () => {
		const source = 'export const answer: number = 42;\n';
		const { code, map: emitted } = transpile(source);
		expect(code.trim()).toBe(
			new Bun.Transpiler({ loader: 'ts', tsconfig: TSCONFIG })
				.transformSync(source)
				.trim()
		);
		expect(emitted !== null).toBe(supported);
	});

	test('non-ASCII text in a tagged template keeps its output and gets no map', () => {
		const source =
			'const tag = (s: TemplateStringsArray) => s.raw[0];\nexport const label = tag`café`;\n';
		const { code, map: emitted } = transpile(source);
		expect(emitted).toBeNull();
		expect(code).toContain('café');
	});

	test.if(supported)(
		'non-ASCII text outside a template is escaped so the file can carry a map',
		() => {
			const { code, map: emitted } = transpile(
				"export const label = 'café';\n"
			);
			expect(emitted).not.toBeNull();
			expect(/[\u0080-\uffff]/.test(code)).toBe(false);
			expect(
				new Function(`${code.replace('export ', '')}return label;`)()
			).toBe('café');
		}
	);

	test.if(supported)(
		'an error thrown in the transpiled file is reported at its line in the TypeScript source',
		async () => {
			const sourcePath = join(directory, 'widget.ts');
			const targetPath = join(directory, 'out', 'widget.js');
			const diskSource = [
				'const Dec = (): ClassDecorator => () => {};',
				'',
				'@Dec()',
				'export class Widget {',
				'\trender(value: number) {',
				"\t\tif (value > 1) throw new Error('from widget.ts');",
				'\t\treturn value;',
				'\t}',
				'}',
				''
			].join('\n');
			writeFileSync(sourcePath, diskSource);
			const transpiled = transpile(diskSource);
			await Bun.write(
				targetPath,
				finishAngularJitOutput(
					`import 'node:path';\n${withAngularJitSourcemap({
						...transpiled,
						diskSource,
						sourcePath,
						targetPath,
						transformInput: diskSource
					})}`
				)
			);
			const { Widget } = await import(targetPath);
			const thrown = caught(() => new Widget().render(2));
			expect(thrown).toBeInstanceOf(Error);
			const frame = String(Reflect.get(Object(thrown), 'stack'));
			expect(frame).toContain(`${sourcePath}:6:`);
			expect(frame).not.toContain('widget.js');
		}
	);
});
