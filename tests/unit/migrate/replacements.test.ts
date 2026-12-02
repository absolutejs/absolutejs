import { describe, expect, test } from 'bun:test';
import { findReplacements } from '../../../src/migrate/replacements';

/* The catalog reads through a reader, so a project here is a map of files. */
const reader = (files: Record<string, string>) => ({
	readText: async (path: string) => files[path] ?? null
});

const find = async (files: Record<string, string>, id: string) =>
	(await findReplacements(reader(files))).find(
		(finding) => finding.id === id
	);

const afterOf = (finding: Awaited<ReturnType<typeof find>>, path: string) =>
	finding?.edits.find((edit) => edit.path === path)?.after;

/* Embroidery Place's config, as it was before it switched by hand. */
const EMBROIDERY_CONFIG = `import { fixupPluginRules } from '@eslint/compat';
import absolutePlugin from 'eslint-plugin-absolute';
import importPlugin from 'eslint-plugin-import';

export default [
	{
		plugins: {
			absolute: fixupPluginRules(absolutePlugin),
			import: fixupPluginRules(importPlugin)
		},
		rules: {
			'absolute/no-chained-type-assertions': 'warn',
			'import/no-cycle': 'error',
			'import/no-default-export': 'error'
		}
	},
	{ files: ['scripts/**'], rules: { 'import/no-cycle': 'off' } }
];
`;
const MANIFEST = `{
	"name": "shop",
	"devDependencies": {
		"eslint-plugin-absolute": "0.14.1"
	}
}
`;

describe('import/no-cycle → absolute/no-cycle', () => {
	test("renames the rule everywhere it's set, and raises the plugin in the manifest's own formatting", async () => {
		const finding = await find(
			{
				'eslint.config.mjs': EMBROIDERY_CONFIG,
				'package.json': MANIFEST
			},
			'eslint-no-cycle'
		);
		expect(finding?.blocked).toBeNull();
		const config = afterOf(finding, 'eslint.config.mjs');
		expect(config).toContain("'absolute/no-cycle': 'error'");
		expect(config).toContain("rules: { 'absolute/no-cycle': 'off' }");
		expect(config).not.toContain('import/no-cycle');
		// Sorted where the project sorts its rules: after the other absolute/ rule.
		expect(config).toContain(
			"'absolute/no-chained-type-assertions': 'warn',\n\t\t\t'absolute/no-cycle': 'error',\n\t\t\t'import/no-default-export': 'error'"
		);
		expect(afterOf(finding, 'package.json')).toBe(
			MANIFEST.replace('"0.14.1"', '"0.16.1"')
		);
		expect(finding?.install).toBe(true);
		expect(finding?.verify?.renamedRules).toEqual({
			'import/no-cycle': 'absolute/no-cycle'
		});
	});

	test('moves past entries written over several lines, keeping comments with their entries', async () => {
		const config = `import absolutePlugin from 'eslint-plugin-absolute';
export default [
	{
		plugins: { absolute: absolutePlugin },
		rules: {
			// Accessibility first.
			'absolute/heading-order': 'error',
			'absolute/min-var-length': [
				'error',
				{ minLength: 3 }
			],
			'absolute/sort-keys-fixable': 'error',
			eqeqeq: 'error',
			'func-style': [
				'error',
				'expression'
			],
			'import/no-cycle': 'error',
			'no-var': 'error'
		}
	}
];
`;
		const finding = await find(
			{ 'eslint.config.mjs': config, 'package.json': MANIFEST },
			'eslint-no-cycle'
		);
		expect(afterOf(finding, 'eslint.config.mjs')).toBe(
			config
				.replace("\t\t\t'import/no-cycle': 'error',\n", '')
				.replace(
					"\t\t\t'absolute/sort-keys-fixable': 'error',",
					"\t\t\t'absolute/no-cycle': 'error',\n\t\t\t'absolute/sort-keys-fixable': 'error',"
				)
		);
	});

	test('a rules block that was never sorted stays in its own order', async () => {
		const unsorted = EMBROIDERY_CONFIG.replace(
			"'import/no-default-export': 'error'",
			"'aaa/first': 'error'"
		);
		const finding = await find(
			{ 'eslint.config.mjs': unsorted, 'package.json': MANIFEST },
			'eslint-no-cycle'
		);
		expect(
			afterOf(finding, 'eslint.config.mjs')?.replaceAll(
				'absolute/no-cycle',
				'import/no-cycle'
			)
		).toBe(unsorted);
	});

	test('keeps the options and the alias the project chose', async () => {
		const finding = await find(
			{
				'eslint.config.js': `import abs from "eslint-plugin-absolute";\nexport default [{ plugins: { lint: abs }, rules: { "import/no-cycle": ["error", { maxDepth: 3, ignoreExternal: true }] } }];\n`,
				'package.json': `{"devDependencies":{"eslint-plugin-absolute":"^0.17.0"}}`
			},
			'eslint-no-cycle'
		);
		expect(afterOf(finding, 'eslint.config.js')).toContain(
			'"lint/no-cycle": ["error", { maxDepth: 3, ignoreExternal: true }]'
		);
		// Already new enough: the manifest isn't touched.
		expect(afterOf(finding, 'package.json')).toBeUndefined();
		expect(finding?.install).toBe(false);
	});

	test('refuses what it cannot do faithfully, and edits nothing', async () => {
		const withoutPlugin = await find(
			{
				'eslint.config.mjs': `export default [{ rules: { 'import/no-cycle': 'error' } }];`,
				'package.json': MANIFEST
			},
			'eslint-no-cycle'
		);
		expect(withoutPlugin?.blocked).toContain(
			"doesn't load eslint-plugin-absolute"
		);
		expect(withoutPlugin?.edits).toEqual([]);

		const commonjs = await find(
			{
				'eslint.config.mjs': EMBROIDERY_CONFIG.replace(
					"'import/no-cycle': 'error'",
					"'import/no-cycle': ['error', { commonjs: true }]"
				),
				'package.json': MANIFEST
			},
			'eslint-no-cycle'
		);
		expect(commonjs?.blocked).toContain('require()');
		expect(commonjs?.edits).toEqual([]);

		const unpinned = await find(
			{
				'eslint.config.mjs': EMBROIDERY_CONFIG,
				'package.json': `{"devDependencies":{"eslint-plugin-absolute":"latest"}}`
			},
			'eslint-no-cycle'
		);
		expect(unpinned?.blocked).toContain('set it to 0.16.1');
	});

	test('a project without the rule has nothing to replace', async () => {
		expect(
			await find(
				{
					'eslint.config.mjs': `export default [];`,
					'package.json': MANIFEST
				},
				'eslint-no-cycle'
			)
		).toBeUndefined();
	});
});

const vueManifest = (scripts: Record<string, string>, extra = {}) =>
	`${JSON.stringify(
		{
			devDependencies: { typescript: '^5.9.0', 'vue-tsc': '^3.1.0' },
			scripts,
			...extra
		},
		null,
		2
	)}\n`;

describe('vue-tsc → vue-check', () => {
	test('a Vue project keeps its flags and gains vue-check', async () => {
		const finding = await find(
			{
				'package.json': vueManifest({
					build: 'vite build',
					typecheck:
						'vue-tsc --noEmit --skipLibCheck -p tsconfig.app.json && echo ok'
				})
			},
			'vue-tsc'
		);
		expect(finding?.blocked).toBeNull();
		expect(finding?.replacement).toBe('vue-check');
		const manifest = JSON.parse(afterOf(finding, 'package.json') ?? '{}');
		expect(manifest.scripts.typecheck).toBe(
			'vue-check --noEmit --skipLibCheck -p tsconfig.app.json && echo ok'
		);
		expect(manifest.scripts.build).toBe('vite build');
		expect(Object.keys(manifest.devDependencies)).toEqual([
			'@absolutejs/vue-check',
			'typescript',
			'vue-tsc'
		]);
		expect(finding?.install).toBe(true);
	});

	test('an AbsoluteJS project with a whole-project check gets absolute typecheck', async () => {
		const finding = await find(
			{
				'absolute.config.ts': 'export default {};',
				'package.json': vueManifest(
					{ typecheck: 'vue-tsc --noEmit' },
					{
						dependencies: {
							'@absolutejs/absolute': '0.20.0-beta.478'
						}
					}
				)
			},
			'vue-tsc'
		);
		expect(finding?.replacement).toBe('absolute typecheck');
		expect(
			JSON.parse(afterOf(finding, 'package.json') ?? '{}').scripts
				.typecheck
		).toBe('absolute typecheck');
		expect(finding?.install).toBe(false);
	});

	test('a build with vue-tsc, or vue-tsc 2, is refused', async () => {
		const build = await find(
			{
				'package.json': vueManifest({
					build: 'vue-tsc -b && vite build'
				})
			},
			'vue-tsc'
		);
		expect(build?.blocked).toContain('only checks');
		expect(build?.edits).toEqual([]);

		const old = await find(
			{
				'package.json': `${JSON.stringify({ devDependencies: { 'vue-tsc': '^2.2.0' }, scripts: { typecheck: 'vue-tsc --noEmit' } })}\n`
			},
			'vue-tsc'
		);
		expect(old?.blocked).toContain('vue-tsc 3');
	});
});
