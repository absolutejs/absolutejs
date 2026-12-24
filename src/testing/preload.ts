/* A `bun test` preload that lets a project's tests import its own
 * components: `.svelte` files and `.svelte.ts` rune modules compile with
 * the project's Svelte, `.vue` files with the project's `@vue/compiler-sfc`,
 * and stylesheet imports become empty modules.
 *
 * `absolute test` passes it to `bun test`. A project that runs `bun test`
 * itself gets the same by naming it in `bunfig.toml`:
 *
 *     [test]
 *     preload = ["@absolutejs/absolute/testing/preload"]
 *
 * Svelte compiles for the server by default, which is what `bun test`
 * resolves `svelte` to: render a component with `render` from
 * `svelte/server`. `ABSOLUTE_TEST_DOM=1` (what `absolute test --dom` sets,
 * together with the `browser` resolve condition) compiles for the browser,
 * for tests that `mount` into a DOM such as happy-dom's. Vue's compiled
 * render functions serve both `renderToString` and `mount`.
 *
 * Angular components are not handled: one with a `templateUrl` needs the
 * build's resource inlining, and nothing short of it would be faithful. */
import { createHash } from 'node:crypto';
import { relative } from 'node:path';
import type { BunPlugin } from 'bun';

const browser = process.env.ABSOLUTE_TEST_DOM === '1';

const missingCompiler = (file: string, packageName: string) =>
	new Error(
		`${relative(process.cwd(), file)} needs ${packageName} to compile in a test. Install it in this project (bun add -d ${packageName}).`
	);

const importFromProject = async <Module>(
	specifier: string,
	file: string,
	packageName: string
) => {
	try {
		const resolved = Bun.resolveSync(specifier, process.cwd());
		const loaded: Module = await import(resolved);

		return loaded;
	} catch {
		throw missingCompiler(file, packageName);
	}
};

type SvelteCompiler = typeof import('svelte/compiler');
type VueCompiler = typeof import('@vue/compiler-sfc');

const svelteOptions = (filename: string) => ({
	dev: true,
	filename,
	generate: browser ? ('client' as const) : ('server' as const)
});

const typescript = new Bun.Transpiler({ loader: 'ts' });

const compileSvelteComponent = async (path: string) => {
	const svelte = await importFromProject<SvelteCompiler>(
		'svelte/compiler',
		path,
		'svelte'
	);
	const source = await Bun.file(path).text();
	const { js: output } = svelte.compile(source, svelteOptions(path));

	return { contents: output.code, loader: 'js' as const };
};

const compileSvelteModule = async (path: string) => {
	const svelte = await importFromProject<SvelteCompiler>(
		'svelte/compiler',
		path,
		'svelte'
	);
	const source = await Bun.file(path).text();
	const code = path.endsWith('.ts')
		? typescript.transformSync(source)
		: source;
	const { js: output } = svelte.compileModule(code, svelteOptions(path));

	return { contents: output.code, loader: 'js' as const };
};

/* The id Vue's scoped styles key on: stable per file, as the build's is. */
const vueId = (path: string) =>
	createHash('sha256')
		.update(relative(process.cwd(), path))
		.digest('hex')
		.slice(0, 8);

const compileVueComponent = async (path: string) => {
	const vue = await importFromProject<VueCompiler>(
		'@vue/compiler-sfc',
		path,
		'@vue/compiler-sfc'
	);
	const source = await Bun.file(path).text();
	const { descriptor, errors } = vue.parse(source, { filename: path });
	const [firstError] = errors;
	if (firstError) throw firstError;

	const id = vueId(path);
	const scoped = descriptor.styles.some((style) => style.scoped);
	const hasScript =
		descriptor.script !== null || descriptor.scriptSetup !== null;
	const script = hasScript
		? vue.compileScript(descriptor, {
				genDefaultAs: '_sfc_main',
				id,
				inlineTemplate: descriptor.scriptSetup !== null
			})
		: undefined;
	const parts = [script ? script.content : 'const _sfc_main = {};'];

	/* `<script setup>` inlines its template above; a component with only
	 * `<script>`, or none, has its template compiled on its own. */
	if (descriptor.template && descriptor.scriptSetup === null) {
		const template = vue.compileTemplate({
			compilerOptions: { bindingMetadata: script?.bindings },
			filename: path,
			id,
			scoped,
			source: descriptor.template.content
		});
		const [templateError] = template.errors;
		if (templateError) throw templateError;
		parts.push(
			template.code.replace('export function render', 'function render'),
			'_sfc_main.render = render;'
		);
	}
	if (scoped) parts.push(`_sfc_main.__scopeId = 'data-v-${id}';`);
	parts.push(`_sfc_main.__file = ${JSON.stringify(path)};`);
	parts.push('export default _sfc_main;');

	const lang = descriptor.scriptSetup?.lang ?? descriptor.script?.lang;

	return {
		contents: parts.join('\n'),
		loader:
			lang === 'ts' || lang === 'tsx' ? ('ts' as const) : ('js' as const)
	};
};

/* A CSS module's class names read back as themselves, so a test can
 * assert `class="button"` for `styles.button`. */
const CSS_MODULE = `const classes = new Proxy({}, { get: (_, key) => typeof key === 'string' ? key : undefined });
export default classes;`;

export const absoluteTestPlugin: BunPlugin = {
	name: 'absolutejs-test',
	setup(build) {
		build.onLoad({ filter: /\.svelte$/ }, ({ path }) =>
			compileSvelteComponent(path)
		);
		build.onLoad({ filter: /\.svelte\.(?:js|ts)$/ }, ({ path }) =>
			compileSvelteModule(path)
		);
		build.onLoad({ filter: /\.vue$/ }, ({ path }) =>
			compileVueComponent(path)
		);
		build.onLoad({ filter: /\.module\.(?:css|scss|sass|less)$/ }, () => ({
			contents: CSS_MODULE,
			loader: 'js'
		}));
		build.onLoad({ filter: /\.(?:css|scss|sass|less)$/ }, () => ({
			contents: 'export default {};',
			loader: 'js'
		}));
	}
};

Bun.plugin(absoluteTestPlugin);
