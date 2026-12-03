import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { compileVue, clearVueHmrCaches } from '../../../src/build/compileVue';

test('shell CSS excludes lazy-only routes but keeps shared static component styles across cached builds', async () => {
	const root = await mkdtemp(join(tmpdir(), 'route-css-boundary-'));
	try {
		const shell = join(root, 'Shell.vue'),
			a = join(root, 'A.vue'),
			b = join(root, 'B.vue');
		await Bun.write(
			shell,
			`<script lang="ts">import {defineRoutes} from '@absolutejs/absolute/vue';export const routes=defineRoutes([{path:'/a',component:()=>import('./A.vue')},{path:'/b',component:()=>import('./B.vue')}]);</script><script setup lang="ts">import A from './A.vue';</script><template><A/><RouterView/></template><style scoped>.shell-only{color:red}</style>`
		);
		await Bun.write(
			a,
			'<template><p>A</p></template><style scoped>.shared-static{color:blue}</style>'
		);
		await Bun.write(
			b,
			'<template><p>B</p></template><style scoped>.lazy-only{color:green}</style>'
		);
		for (let run = 0; run < 2; run++) {
			clearVueHmrCaches();
			const result = await compileVue([shell, a, b], root, false);
			const shellPaths = result.vueCssPathsBySource.get(shell) ?? [];
			const css = (
				await Promise.all(
					shellPaths.map((path) => Bun.file(path).text())
				)
			).join('\n');
			expect(css).toContain('.shell-only');
			expect(css).toContain('.shared-static');
			expect(css).not.toContain('.lazy-only');
			const childPaths = result.vueCssPathsBySource.get(b) ?? [];
			expect(
				(
					await Promise.all(
						childPaths.map((path) => Bun.file(path).text())
					)
				).join('\n')
			).toContain('.lazy-only');
		}
	} finally {
		clearVueHmrCaches();
		await rm(root, { force: true, recursive: true });
	}
}, 60_000);
