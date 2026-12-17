import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseVue, compileScript } from '@vue/compiler-sfc';
import { compile as compileSvelte } from 'svelte/compiler';
import { parseTemplate } from '@angular/compiler';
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

const packageDirectory = join(directory, 'node_modules', 'mdx-unit-lib');
mkdirSync(packageDirectory, { recursive: true });
writeFileSync(
	join(packageDirectory, 'package.json'),
	'{ "name": "mdx-unit-lib", "type": "module", "main": "index.js" }'
);

/* The generated template parses as an Angular template. */
const expectAngularTemplate = (out: string) => {
	const literal = /template: (".*"),?$/m.exec(out)?.[1] ?? '""';
	const { errors } = parseTemplate(JSON.parse(literal), 'guide.mdx');
	expect(errors ?? []).toEqual([]);
};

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

	test('a spread on an element goes through the attribute directive', async () => {
		const out = await mdxSource(
			file,
			'<div {...rest} id="x">y</div>\n',
			'angular'
		);
		expect(out).toContain('imports: [MdxAttrs]');
		expect(out).toContain(
			'<div id=\\"x\\" [mdxAttrs]=\\"[rest]\\">y</div>'
		);
		expect(out).toContain("selector: '[mdxAttrs]'");
		expectAngularTemplate(out);
	});

	test('a spread on a component goes through outlet inputs', async () => {
		const out = await mdxSource(
			file,
			"import { Counter } from './counter';\n\n<Counter {...props.counter} start={2} />\n",
			'angular'
		);
		expect(out).toContain(
			'ngComponentOutlet=\\"Counter; inputs: __mdxInputs0()\\"'
		);
		expect(out).toContain('return { ...(props.counter), "start": 2 };');
		expectAngularTemplate(out);
	});

	test("a library component's selector is read from its compiled code", async () => {
		writeFileSync(
			join(packageDirectory, 'index.js'),
			'class Badge {}\nBadge.ɵcmp = i0.ɵɵngDeclareComponent({ minVersion: "14.0.0", version: "20.0.0", type: Badge, isStandalone: true, selector: "lib-badge, [libBadge]", ngImport: i0, template: "<ng-content />" });\nclass Button {}\nButton.ɵcmp = i0.ɵɵngDeclareComponent({ type: Button, selector: "button[lib-button]", template: "" });\nexport { Badge, Button };\n'
		);
		const out = await mdxSource(
			file,
			'import { Badge, Button } from \'mdx-unit-lib\';\n\n<Badge tone="ok">New</Badge> <Button>Go</Button>\n',
			'angular'
		);
		expect(out).toContain('imports: [Badge, Button]');
		expect(out).toContain('<lib-badge tone=\\"ok\\">New</lib-badge>');
		expect(out).toContain('<button lib-button>Go</button>');
		expect(out).not.toContain('NgComponentOutlet');
	});
});

describe('JSX inside an expression', () => {
	const SHAPES = [
		'{props.show && <b>shown</b>}',
		'{props.ok ? <i>yes</i> : <span>no {props.name}</span>}',
		'<ul>{props.items.map((item, index) => <li key={item.id}>{index}: {item.name}</li>)}</ul>'
	].join('\n\n');

	test('becomes Svelte control flow', async () => {
		const out = await mdxSource(file, `${SHAPES}\n`, 'svelte');
		expect(out).toContain('{#if props.show}<b>shown</b>{/if}');
		expect(out).toContain(
			'{#if props.ok}<i>yes</i>{:else}<span>no {props.name}</span>{/if}'
		);
		expect(out).toContain(
			'{#each props.items as item, index (item.id)}<li>{index}: {item.name}</li>{/each}'
		);
		expect(() =>
			compileSvelte(out, { filename: 'guide.svelte', generate: 'server' })
		).not.toThrow();
	});

	test('becomes Angular control flow', async () => {
		const out = await mdxSource(file, `${SHAPES}\n`, 'angular');
		expect(out).toContain('@if (props.show) {<b>shown</b>}');
		expect(out).toContain(
			'@if (props.ok) {<i>yes</i>} @else {<span>no {{ props.name }}</span>}'
		);
		expect(out).toContain(
			'@for (item of props.items; track item.id; let index = $index) {<li>{{ index }}: {{ item.name }}</li>}'
		);
		expectAngularTemplate(out);
	});

	test('becomes Vue render calls, any shape', async () => {
		const out = await mdxSource(
			file,
			`${SHAPES}\n\n{[1, 2].filter((n) => n > 1).map((n) => <em class="n">{n}</em>)}\n`,
			'vue'
		);
		expect(out).toContain(
			'const __mdxRender0 = () => props.show && __mdxH("b", {  }, ["shown"]);'
		);
		expect(out).toContain(
			'[1, 2].filter((n) => n > 1).map((n) => __mdxH("em", { "class": "n" }, [n]))'
		);
		expect(out).toContain('<component :is="__mdxRender0" />');
		const { descriptor } = parseVue(out, { filename: 'guide.vue' });
		expect(() =>
			compileScript(descriptor, { id: 'guide', inlineTemplate: true })
		).not.toThrow();
	});

	test('a shape with no template counterpart is refused, naming the file', async () => {
		await expect(
			mdxSource(file, '{(() => <b>x</b>)()}\n', 'svelte')
		).rejects.toThrow(/guide\.mdx: JSX inside/);
		expect(
			await mdxSource(file, '{cond && <b>x</b>}\n', 'react')
		).toContain('_jsx');
	});
});

describe('an MDX layout (`export default`)', () => {
	const LAYOUT =
		"import Layout from './layout';\nexport default Layout;\n\n# Hello\n";

	test('wraps the content in Svelte and Vue', async () => {
		const svelte = await mdxSource(file, LAYOUT, 'svelte');
		expect(svelte).toContain('<Layout {...props}><h1>Hello</h1></Layout>');
		expect(svelte).not.toContain('export default');
		expect(() =>
			compileSvelte(svelte, {
				filename: 'guide.svelte',
				generate: 'server'
			})
		).not.toThrow();
		const vue = await mdxSource(file, LAYOUT, 'vue');
		expect(vue).toContain('<Layout v-bind="props"><h1>Hello</h1></Layout>');
	});

	test('projects the content in Angular', async () => {
		writeFileSync(
			join(directory, 'frame.ts'),
			"@Component({ selector: 'app-frame', template: '<main><ng-content /></main>' })\nexport class Frame {}\n"
		);
		const out = await mdxSource(
			file,
			"export { Frame as default } from './frame';\n\n# Hello\n",
			'angular'
		);
		expect(out).toContain('import { Frame as MDXLayout } from "./frame";');
		expect(out).toContain('<app-frame><h1>Hello</h1></app-frame>');
		expect(out).toContain('imports: [MDXLayout]');
	});

	test('a layout written inside the MDX is refused outside React', async () => {
		await expect(
			mdxSource(
				file,
				'export default function L({ children }) { return children }\n\n# x\n',
				'vue'
			)
		).rejects.toThrow(/its own file/);
	});
});

describe('mdx-components.ts', () => {
	test("maps markdown's elements, per framework directory", async () => {
		const svelteDirectory = join(directory, 'svelte', 'pages');
		mkdirSync(svelteDirectory, { recursive: true });
		writeFileSync(
			join(directory, 'svelte', 'mdx-components.ts'),
			"import Heading from './Heading.svelte';\nimport Shell from './Shell.svelte';\nexport const components = { h1: Heading, wrapper: Shell };\n"
		);
		const out = await mdxSource(
			join(svelteDirectory, 'post.mdx'),
			'# Title {props.n}\n\nText\n',
			'svelte'
		);
		expect(out).toContain('import MDX_h1 from "../Heading.svelte";');
		expect(out).toContain('import MDX_wrapper from "../Shell.svelte";');
		expect(out).toContain(
			'<MDX_wrapper {...props}><MDX_h1>Title {props.n}</MDX_h1>'
		);
		expect(() =>
			compileSvelte(out, { filename: 'post.svelte', generate: 'server' })
		).not.toThrow();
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
