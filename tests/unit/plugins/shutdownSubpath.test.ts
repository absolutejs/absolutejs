import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { shutdown } from '../../../src/plugins/shutdown';
import { gracefulShutdown } from '../../../src/shutdown';

/* `@absolutejs/absolute/shutdown` exists so a server that only wants the
 * drain does not load the framework for it. That holds only while the entry
 * reaches nothing beyond the drain itself, and one convenient import from
 * `src/index.ts` or `prepare()` would quietly undo it -- so bundle it and
 * look at what came along. */
describe('@absolutejs/absolute/shutdown', () => {
	test('is the drain prepare() mounts', () => {
		expect(gracefulShutdown).toBe(shutdown);
	});

	test('pulls in the drain and nothing of the framework behind it', async () => {
		const result = await Bun.build({
			entrypoints: [join(import.meta.dir, '../../../src/shutdown.ts')],
			external: ['elysia'],
			metafile: true,
			target: 'bun'
		});
		expect(result.success).toBe(true);
		const inputs = Object.keys(result.metafile?.inputs ?? {});

		expect(
			inputs.some((input) => input.endsWith('src/plugins/shutdown.ts'))
		).toBe(true);
		expect(
			inputs.filter(
				(input) =>
					input.endsWith('src/index.ts') ||
					input.includes('src/core/prepare') ||
					input.includes('src/build/')
			)
		).toEqual([]);
		expect(inputs.length).toBeLessThan(10);
	});
});
