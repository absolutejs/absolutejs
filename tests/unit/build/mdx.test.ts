import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseVue, compileScript } from '@vue/compiler-sfc';
import { compile as compileSvelte } from 'svelte/compiler';
import {
	mdxSelector,
	mdxSource,
	withFrontmatterExport
} from '../../../src/build/mdx';
import {
	mdxDeclarations,
	mdxFrameworkOf,
	mdxImportsIn
} from '../../../src/build/mdxModule';
import type { SvgComponentDirectories } from '../../../src/build/svgComponentModule';

const directory = mkdtempSync(join(tmpdir(), 'absolute-mdx-unit-'));
const file = join(directory, 'guide.mdx');
writeFileSync(
	join(directory, 'counter.ts'),
	"import { Component } from '@angular/core';\n@Component({ selector: 'app-counter', standalone: true, template: '<ng-content />' })\nexport class Counter {}\n"
);

const SOURCE = `---
title: Guide
---
import { Counter } from './counter';
export const answer = 2 + 3;

# {frontmatter.title}

Text with {answer}, *emphasis* and \`code {braces} @at\`.

<Counter start={2} label="go">Count **this**</Counter>

<div className="box" data-n={answer}>{props.name}</div>
`;

describe('front matter', () => {
	test('is exported as `frontmatter`, on the lines it held', () => {
		const out = withFrontmatterExport('---\na: 1\nb: [x]\n---\n# Hi\n');
		expect(out).toBe(
			'export const frontmatter = {"a":1,"b":["x"]};\n\n\n\n# Hi\n'
		);
		expect(out.split('\n').length).toBe(6);
	});

	test('a file without it is unchanged', () => {
		expect(withFrontmatterExport('# Hi\n')).toBe('# Hi\n');
	});
});

describe('the Svelte component', () => {
	test('is markup with Svelte expressions and compiles', async () => {
		const out = await mdxSource(file, SOURCE, 'svelte');
		expect(out).toContain('<script module>');
		expect(out).toContain('<h1>{frontmatter.title}</h1>');
		expect(out).toContain('<code>code &#123;braces&#125; @at</code>');
		expect(out).toContain(
			'<Counter start={2} label="go">Count <strong>this</strong></Counter>'
		);
		expect(out).toContain(
			'<div class="box" data-n={answer}>{props.name}</div>'
		);
		expect(() =>
			compileSvelte(out, { filename: 'guide.svelte', generate: 'server' })
		).not.toThrow();
	});
});

describe('the Vue component', () => {
	test('is a template with Vue bindings and compiles', async () => {
		const out = await mdxSource(file, SOURCE, 'vue');
		expect(out).toContain('<h1>{{ frontmatter.title }}</h1>');
		expect(out).toContain(':start="2"');
		expect(out).toContain(':data-n="answer"');
		expect(out).toContain('const props = useAttrs();');
		const { descriptor } = parseVue(out, { filename: 'guide.vue' });
		expect(
			compileScript(descriptor, { id: 'guide', inlineTemplate: true })
				.content
		).toContain('_toDisplayString(frontmatter.title)');
	});
});

describe('the Angular component', () => {
	test('names components by their selector and binds inputs', async () => {
		const out = await mdxSource(file, SOURCE, 'angular');
		expect(out).toContain('imports: [Counter]');
		expect(out).toContain('selector: "guide-mdx"');
		expect(out).toContain(
			'<app-counter [start]=\\"2\\" label=\\"go\\">Count <strong>this</strong></app-counter>'
		);
		expect(out).toContain('[attr.data-n]=\\"answer\\"');
		expect(out).toContain('&#64;at');
		expect(out).toContain('protected readonly answer = answer;');
		expect(out).toContain('export default MDXContent;');
	});

	test('a component with no readable selector and no children uses an outlet', async () => {
		const out = await mdxSource(
			file,
			'import Chart from \'some-chart\';\n\n<Chart kind="bar" />\n',
			'angular'
		);
		expect(out).toContain('NgComponentOutlet');
		expect(out).toContain(
			'*ngComponentOutlet=\\"Chart; inputs: { &quot;kind&quot;: &quot;bar&quot; }\\"'
		);
	});

	test('a spread attribute is refused, naming the file', async () => {
		await expect(
			mdxSource(file, '<div {...rest}>x</div>\n', 'angular')
		).rejects.toThrow(/guide\.mdx: spread attributes/);
	});
});

describe('what only React can express', () => {
	test('JSX inside an expression is refused outside React', async () => {
		await expect(
			mdxSource(file, '{cond && <b>x</b>}\n', 'svelte')
		).rejects.toThrow(/React-only/);
		expect(
			await mdxSource(file, '{cond && <b>x</b>}\n', 'react')
		).toContain('_jsx');
	});

	test('an MDX layout (`export default`) is refused outside React', async () => {
		await expect(
			mdxSource(
				file,
				"import L from './l';\nexport default L;\n\n# x\n",
				'vue'
			)
		).rejects.toThrow(/route layout/);
	});
});

describe('selectors, frameworks and declarations', () => {
	test('a file name becomes a valid custom element name', () => {
		expect(mdxSelector('/a/message.mdx')).toBe('message-mdx');
		expect(mdxSelector('/a/GettingStarted.mdx')).toBe(
			'getting-started-mdx'
		);
		expect(mdxSelector('/a/[slug].mdx')).toBe('slug-mdx');
		expect(mdxSelector('/a/2024.mdx')).toBe('mdx-2024');
	});

	test("an import is compiled for its importer's framework, else its folder's, else React", () => {
		const directories: SvgComponentDirectories = {
			svelte: '/app/svelte',
			vue: '/app/vue'
		};
		expect(
			mdxFrameworkOf(
				'/app/vue/Page.vue',
				'/app/content/a.mdx',
				directories
			)
		).toBe('vue');
		expect(
			mdxFrameworkOf(
				'/app/routes.gen.ts',
				'/app/svelte/routes/a.mdx',
				directories
			)
		).toBe('svelte');
		expect(
			mdxFrameworkOf('/app/server.ts', '/app/content/a.mdx', directories)
		).toBe('react');
	});

	test('declarations name each imported file, typed for the checker', () => {
		expect(
			mdxImportsIn(
				"import A from '../content/a.mdx';\nimport('./b.mdx');"
			)
		).toEqual(['a.mdx', 'b.mdx']);
		const imports = new Map([
			['a.mdx', new Set(['angular', 'vue'] as const)]
		]);
		expect(mdxDeclarations(imports, 'angular')).toContain('"a-mdx"');
		expect(mdxDeclarations(imports, 'vue')).toContain(
			'FunctionalComponent'
		);
		expect(mdxDeclarations(imports, 'plain')).toContain('ɵcmp');
		expect(mdxDeclarations(imports, 'vue')).toContain(
			'export const frontmatter: Record<string, unknown>;'
		);
	});
});
