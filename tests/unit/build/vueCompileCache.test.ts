import type { VueCompileCacheMissReason } from '../../../types/vueCompileCache';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { clearVueHmrCaches, compileVue } from '../../../src/build/compileVue';
import {
	hashContent,
	readVueCompileCacheEntry,
	writeVueCompileCacheEntry,
	type VueCompileCacheEntry,
	vueCompileCacheDir
} from '../../../src/build/vueCompileCache';
import { getFrameworkGeneratedDir } from '../../../src/utils/generatedDir';
import { projectFixtureDir } from '../../helpers/projectFixtureDir';

const FILE_NAME_HASH_LENGTH = 32;
const cacheFileFor = (sourcePath: string) =>
	join(
		vueCompileCacheDir(),
		`${hashContent(sourcePath).slice(0, FILE_NAME_HASH_LENGTH)}.json`
	);

const parentSource = `<script setup lang="ts">
import Child from './components/Child.vue';
import type { Props } from './types';

defineProps<Props>();
</script>

<template><main><h1>{{ title }}</h1><Child /></main></template>`;

const childSource = (label: string) =>
	`<script setup lang="ts">
import type { Props } from '../types';

defineProps<Props>();
</script>

<template><aside>${label}</aside></template>

<style scoped>aside { color: red; }</style>`;

const typesSource = (extra: string) =>
	`export type Props = { title: string${extra} };`;

/* Simulate a fresh process: drop the in-memory caches and the generated
 * intermediates (which `cleanup/generated` removes after every build). */
const resetProcessState = async () => {
	clearVueHmrCaches();
	await rm(getFrameworkGeneratedDir('vue'), { force: true, recursive: true });
};

const readOutputs = (paths: string[]) =>
	paths.map((path) => readFileSync(path, 'utf-8'));

const tamper = (cacheFile: string, marker: string) => {
	const entry = JSON.parse(readFileSync(cacheFile, 'utf-8')) as {
		clientCode: string;
	};
	entry.clientCode += `\n/* ${marker} */`;
	writeFileSync(cacheFile, JSON.stringify(entry));
};

const cleanups: string[] = [];
afterEach(async () => {
	delete process.env.ABSOLUTE_COMPILE_CACHE;
	await resetProcessState();
	for (const path of cleanups.splice(0)) {
		await rm(path, { force: true, recursive: true });
	}
});

describe('vue compile cache', () => {
	test('survives a restart, invalidates on child and type-dependency edits', async () => {
		const root = await projectFixtureDir('vue-cache-');
		cleanups.push(root);
		const parentPath = join(root, 'Parent.vue');
		const childPath = join(root, 'components', 'Child.vue');
		const typesPath = join(root, 'types.ts');
		cleanups.push(cacheFileFor(parentPath), cacheFileFor(childPath));
		await Bun.write(parentPath, parentSource);
		await Bun.write(childPath, childSource('first'));
		await Bun.write(typesPath, typesSource(''));

		await resetProcessState();
		const fresh = await compileVue([parentPath], root, false);
		const freshOutputs = readOutputs([
			...fresh.vueClientPaths,
			...fresh.vueServerPaths
		]);
		expect(freshOutputs[0]).toContain('./components/Child.js');
		expect(
			readFileSync(
				join(
					fresh.vueClientPaths[0] ?? '',
					'..',
					'components',
					'Child.js'
				),
				'utf-8'
			)
		).toContain('first');
		expect(existsSync(cacheFileFor(parentPath))).toBe(true);
		expect(existsSync(cacheFileFor(childPath))).toBe(true);

		// Restart: identical output, and it really came from the cache.
		tamper(cacheFileFor(parentPath), 'FROM-CACHE');
		await resetProcessState();
		const restarted = await compileVue([parentPath], root, false);
		const restartedOutputs = readOutputs([
			...restarted.vueClientPaths,
			...restarted.vueServerPaths
		]);
		expect(restartedOutputs[0]).toContain('FROM-CACHE');
		expect(restartedOutputs[0]?.replace('\n/* FROM-CACHE */', '')).toBe(
			freshOutputs[0] ?? ''
		);
		expect(restartedOutputs.slice(1)).toEqual(freshOutputs.slice(1));
		expect(restarted.hmrMetadata.get(parentPath)?.hmrId).toBe(
			fresh.hmrMetadata.get(parentPath)?.hmrId
		);

		// Editing the child invalidates the parent too (its key folds in
		// the child's key), so the tampered parent entry is not reused.
		await Bun.write(childPath, childSource('second'));
		await resetProcessState();
		const childEdited = await compileVue([parentPath], root, false);
		const childEditedOutputs = readOutputs([
			...childEdited.vueClientPaths,
			...childEdited.vueServerPaths
		]);
		expect(childEditedOutputs[0]).not.toContain('FROM-CACHE');
		const childClient = readFileSync(
			join(
				childEdited.vueClientPaths[0] ?? '',
				'..',
				'components',
				'Child.js'
			),
			'utf-8'
		);
		expect(childClient).toContain('second');

		// Editing a file `compileScript` read for type resolution
		// invalidates the components that read it.
		tamper(cacheFileFor(childPath), 'STALE-CHILD');
		await Bun.write(typesPath, typesSource('; subtitle?: string'));
		// No manual invalidateTypeCache here on purpose: the compile is what
		// has to drop Vue's stale type scope, because that is all a dev
		// rebuild does. Doing it by hand here hid that for a long time.
		await resetProcessState();
		const typesEdited = await compileVue([parentPath], root, false);
		const typesEditedChild = readFileSync(
			join(
				typesEdited.vueClientPaths[0] ?? '',
				'..',
				'components',
				'Child.js'
			),
			'utf-8'
		);
		expect(typesEditedChild).not.toContain('STALE-CHILD');
		expect(typesEditedChild).toContain('subtitle');
	}, 60_000);

	test('validates nested styles and parents on same-process builds and restarts', async () => {
		const root = await projectFixtureDir('vue-style-cache-');
		cleanups.push(root);
		const page = join(root, 'Page.vue');
		const child = join(root, 'Child.vue');
		const nested = join(root, 'nested.css');
		cleanups.push(cacheFileFor(page), cacheFileFor(child));
		await Bun.write(
			page,
			`<script setup>import Child from './Child.vue';</script><template><Child /></template>`
		);
		await Bun.write(
			child,
			`<template><p>styled</p></template><style scoped>@import './base.css';</style>`
		);
		await Bun.write(
			join(root, 'base.css'),
			`@import './nested.css'; p { margin: 0 }`
		);
		const build = () => compileVue([page], root, false);
		const entry = () =>
			JSON.parse(
				readFileSync(cacheFileFor(page), 'utf8')
			) as VueCompileCacheEntry;
		await build();
		let previousKey = entry().key;
		tamper(cacheFileFor(page), 'STYLE-CACHE-HIT');
		const warm = await build();
		expect(readOutputs(warm.vueClientPaths).join('')).toContain(
			'STYLE-CACHE-HIT'
		);
		for (const color of ['red', 'blue', null, 'green']) {
			if (color) await Bun.write(nested, `p { color: ${color} }`);
			else await rm(nested);
			await build();
			const changed = entry();
			expect(changed.key).not.toBe(previousKey);
			expect(changed.clientCode).not.toContain('STYLE-CACHE-HIT');
			if (color)
				expect(changed.result.cssCodes.join('')).toContain(color);
			previousKey = changed.key;
			await resetProcessState();
			await build();
			expect(entry().key).toBe(previousKey);
			const cachedCss = entry().result.cssCodes;
			process.env.ABSOLUTE_COMPILE_CACHE = '0';
			const uncached = await build();
			delete process.env.ABSOLUTE_COMPILE_CACHE;
			expect(readOutputs(uncached.vueCssPaths).join('')).toBe(
				cachedCss.join('\n')
			);
		}
	}, 60_000);

	test.each(['scss', 'less', 'stylus'])(
		'caches %s output and invalidates imported styles',
		async (lang) => {
			const root = await projectFixtureDir('vue-preprocessor-cache-');
			cleanups.push(root);
			const page = join(root, 'Styled.vue');
			const partial = join(
				root,
				`theme.${lang === 'stylus' ? 'styl' : lang}`
			);
			cleanups.push(cacheFileFor(page));
			const style =
				lang === 'scss' ? "@use './theme';" : "@import './theme';";
			await Bun.write(
				page,
				`<template><p>styled</p></template><style lang="${lang}" scoped>${style}</style>`
			);
			const build = () => compileVue([page], root, false);
			await Bun.write(partial, 'p { color: red; }');
			await build();
			tamper(cacheFileFor(page), 'PREPROCESSOR-HIT');
			expect(
				readOutputs((await build()).vueClientPaths).join('')
			).toContain('PREPROCESSOR-HIT');
			await Bun.write(partial, 'p { color: blue; }');
			const changed = await build();
			expect(readOutputs(changed.vueClientPaths).join('')).not.toContain(
				'PREPROCESSOR-HIT'
			);
			const css = readOutputs(changed.vueCssPaths);
			expect(css.join('')).toContain(lang === 'stylus' ? '#00f' : 'blue');
			process.env.ABSOLUTE_COMPILE_CACHE = '0';
			expect(readOutputs((await build()).vueCssPaths)).toEqual(css);
		},
		60_000
	);

	test('new nearer Sass imports and changed configuration invalidate an unchanged SFC', async () => {
		const root = await projectFixtureDir('vue-style-resolution-');
		cleanups.push(root);
		const page = join(root, 'Styled.vue');
		cleanups.push(cacheFileFor(page));
		await Bun.write(
			page,
			`<template><p>styled</p></template><style lang="scss">@use 'theme'; p { color: theme.$color; margin: $margin; }</style>`
		);
		await Bun.write(join(root, 'shared', '_theme.scss'), '$color: red;');
		const build = (margin: number) =>
			compileVue([page], root, false, {
				scss: {
					additionalData: `$margin: ${margin}px;`,
					loadPaths: [join(root, 'shared')]
				}
			});
		await build(1);
		tamper(cacheFileFor(page), 'OLD-RESOLUTION');
		await Bun.write(join(root, '_theme.scss'), '$color: blue;');
		const nearer = await build(1);
		expect(readOutputs(nearer.vueClientPaths).join('')).not.toContain(
			'OLD-RESOLUTION'
		);
		expect(readOutputs(nearer.vueCssPaths).join('')).toContain('blue');
		const configured = await build(2);
		expect(readOutputs(configured.vueCssPaths).join('')).toContain('2px');
	}, 60_000);

	test('ABSOLUTE_COMPILE_CACHE=0 opts out entirely', async () => {
		const root = await mkdtemp(join(tmpdir(), 'absolutejs-vue-cache-'));
		cleanups.push(root);
		const pagePath = join(root, 'Plain.vue');
		cleanups.push(cacheFileFor(pagePath));
		await Bun.write(pagePath, '<template><p>plain</p></template>');
		process.env.ABSOLUTE_COMPILE_CACHE = '0';

		await resetProcessState();
		await compileVue([pagePath], root, false);
		expect(existsSync(cacheFileFor(pagePath))).toBe(false);
	}, 30_000);
});

test('cache diagnostics distinguish missing, changed, invalid and disabled entries', async () => {
	const root = await mkdtemp(join(tmpdir(), 'vue-cache-reasons-'));
	cleanups.push(root);
	const source = join(root, 'Example.vue');
	const reasons: VueCompileCacheMissReason[] = [];
	const report = (reason: VueCompileCacheMissReason) => {
		reasons.push(reason);
	};
	expect(
		readVueCompileCacheEntry(source, 'valid', root, undefined, report)
	).toBeNull();
	expect(reasons.pop()).toBe('entry-missing');
	const entry: VueCompileCacheEntry = {
		clientCode: 'export default {}',
		key: 'valid',
		result: {
			clientPath: 'client.js',
			cssCodes: [],
			cssPaths: [],
			hmrId: 'fixture',
			serverPath: 'server.js',
			tsHelperPaths: []
		},
		serverCode: 'export default {}',
		typeDeps: {}
	};
	await writeVueCompileCacheEntry(source, entry, root);
	expect(
		readVueCompileCacheEntry(source, 'changed', root, undefined, report)
	).toBeNull();
	expect(reasons.pop()).toBe('key-changed');
	const dependency = join(root, 'types.ts');
	await Bun.write(dependency, 'before');
	entry.typeDeps[dependency] = hashContent('before');
	await writeVueCompileCacheEntry(source, entry, root);
	await Bun.write(dependency, 'after');
	const stale: string[] = [];
	expect(
		readVueCompileCacheEntry(
			source,
			'valid',
			root,
			(path) => {
				stale.push(path);
			},
			report
		)
	).toBeNull();
	expect(stale).toEqual([dependency]);
	expect(reasons.pop()).toBe('type-dependency-changed');
	const cache = join(
		vueCompileCacheDir(root),
		`${hashContent(source).slice(0, FILE_NAME_HASH_LENGTH)}.json`
	);
	await Bun.write(cache, '{invalid json');
	expect(
		readVueCompileCacheEntry(source, 'valid', root, undefined, report)
	).toBeNull();
	expect(reasons.pop()).toBe('entry-invalid');
	process.env.ABSOLUTE_COMPILE_CACHE = '0';
	expect(
		readVueCompileCacheEntry(source, 'valid', root, undefined, report)
	).toBeNull();
	expect(reasons.pop()).toBe('cache-disabled');
});

test('cache write failures remain nonfatal but report their filesystem code', async () => {
	const root = await mkdtemp(join(tmpdir(), 'vue-cache-write-error-'));
	cleanups.push(root);
	const blocked = join(root, 'not-a-directory');
	await Bun.write(blocked, 'file');
	const failures: string[] = [];
	const entry: VueCompileCacheEntry = {
		clientCode: '',
		key: 'fixture',
		result: {
			clientPath: '',
			cssCodes: [],
			cssPaths: [],
			hmrId: '',
			serverPath: '',
			tsHelperPaths: []
		},
		serverCode: '',
		typeDeps: {}
	};
	await expect(
		writeVueCompileCacheEntry(
			join(root, 'Example.vue'),
			entry,
			blocked,
			(code) => {
				failures.push(code);
			}
		)
	).resolves.toBeUndefined();
	expect(failures).toHaveLength(1);
	expect(failures[0]).not.toBe('UNKNOWN');
});
