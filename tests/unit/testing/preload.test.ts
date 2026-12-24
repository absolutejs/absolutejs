import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import {
	testCommandArgs,
	testPreloadPath
} from '../../../src/cli/scripts/test';

const ROOT = resolve(import.meta.dir, '../../..');
const CLI = resolve(ROOT, 'src/cli/index.ts');
const FIXTURES = 'tests/fixtures/testing-preload';

/* Runs `absolute test` from source on the fixture project's tests, which
 * import `.svelte`, `.svelte.ts`, `.vue` and stylesheet files. */
const runAbsoluteTest = async (args: string[]) => {
	const child = Bun.spawn([process.execPath, CLI, 'test', ...args], {
		cwd: ROOT,
		env: { ...process.env, ABSOLUTE_TEST_DOM: undefined },
		stderr: 'pipe',
		stdout: 'pipe'
	});
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text()
	]);

	return { code, output: stdout + stderr };
};

describe('absolute test', () => {
	test('passes the preload, then every argument but --dom, to bun test', () => {
		expect(testCommandArgs(['--bail', 'src'], '/p.ts')).toEqual({
			args: ['test', '--preload', '/p.ts', '--bail', 'src'],
			dom: false
		});
		expect(testCommandArgs(['src', '--dom'], '/p.ts')).toEqual({
			args: ['test', '--preload', '/p.ts', '--conditions=browser', 'src'],
			dom: true
		});
	});

	test('finds the preload in a source checkout', () => {
		expect(testPreloadPath()).toBe(resolve(ROOT, 'src/testing/preload.ts'));
	});

	test('server-renders Svelte and Vue components a test imports', async () => {
		const { code, output } = await runAbsoluteTest([
			`./${FIXTURES}/server.test.ts`
		]);
		expect(output).toContain('4 pass');
		expect(code).toBe(0);
	}, 30_000);

	test('with --dom, mounts them into a DOM', async () => {
		const { code, output } = await runAbsoluteTest([
			`./${FIXTURES}/dom.test.ts`,
			'--dom'
		]);
		expect(output).toContain('2 pass');
		expect(code).toBe(0);
	}, 30_000);

	test("exits with bun test's code when a test fails", async () => {
		const { code } = await runAbsoluteTest([
			`./${FIXTURES}/server.test.ts`,
			'--test-name-pattern',
			'no test has this name'
		]);
		expect(code).not.toBe(0);
	}, 30_000);
});
