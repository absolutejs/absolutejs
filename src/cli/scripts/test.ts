import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/* `absolute test` is `bun test` with the framework's preload
 * (`src/testing/preload.ts`), so a project's tests can import its own
 * Svelte and Vue components and modules that import stylesheets. Every
 * argument other than `--dom` goes to `bun test` unchanged, so its flags,
 * file filters and `bunfig.toml` settings all still apply.
 *
 * `--dom` compiles Svelte for the browser and resolves packages with the
 * `browser` condition, for tests that mount components into a DOM. */

/* Source checkout (`src/cli/scripts/`) first, then the published package,
 * whose CLI chunks sit in `dist/cli/` beside `dist/testing/`. */
const PRELOAD_CANDIDATES = [
	'../../testing/preload.ts',
	'../testing/preload.js'
];

export const test = async (args: readonly string[]) => {
	const command = testCommandArgs(args, testPreloadPath());
	const child = Bun.spawn([process.execPath, ...command.args], {
		env: {
			...process.env,
			...(command.dom ? { ABSOLUTE_TEST_DOM: '1' } : {})
		},
		stdio: ['inherit', 'inherit', 'inherit']
	});

	process.exit(await child.exited);
};
export const testCommandArgs = (args: readonly string[], preload: string) => {
	const dom = args.includes('--dom');
	const passed = args.filter((arg) => arg !== '--dom');
	const command = ['test', '--preload', preload];
	if (dom) command.push('--conditions=browser');

	return { args: [...command, ...passed], dom };
};
export const testPreloadPath = () => {
	for (const candidate of PRELOAD_CANDIDATES) {
		const path = resolve(import.meta.dir, candidate);
		if (existsSync(path)) return path;
	}

	return Bun.resolveSync(
		'@absolutejs/absolute/testing/preload',
		process.cwd()
	);
};
