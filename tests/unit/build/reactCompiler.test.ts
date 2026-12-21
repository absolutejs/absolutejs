import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
	compileReactSource,
	configureReactCompiler,
	createReactCompilerPlugin,
	isReactCompilerEnabled
} from '../../../src/build/reactCompiler';

const repoRoot = resolve(import.meta.dir, '..', '..', '..');

const COUNTER = `import { useState } from 'react';

type Props = { label: string; items: number[] };

export const Counter = ({ label, items }: Props) => {
	const [count, setCount] = useState(0);
	const total = items.reduce((sum, item) => sum + item, 0);

	return (
		<button onClick={() => setCount(count + 1)}>
			{label} {count} {total}
		</button>
	);
};
`;

afterEach(() => {
	configureReactCompiler(undefined, repoRoot);
});

describe('compileReactSource', () => {
	test('leaves source alone while the compiler is off', () => {
		configureReactCompiler(undefined, repoRoot);

		expect(isReactCompilerEnabled()).toBe(false);
		expect(compileReactSource(COUNTER, join(repoRoot, 'Counter.tsx'))).toBe(
			COUNTER
		);
	});

	test('memoizes a component through react/compiler-runtime', () => {
		configureReactCompiler(true, repoRoot);
		const output = compileReactSource(
			COUNTER,
			join(repoRoot, 'src', 'Counter.tsx')
		);

		expect(output).toContain('react/compiler-runtime');
		expect(output).toMatch(/\b_c\(\d+\)/);
	});

	test('keeps TypeScript and JSX for Bun to transpile', () => {
		configureReactCompiler(true, repoRoot);
		const output = compileReactSource(
			COUNTER,
			join(repoRoot, 'src', 'Counter.tsx')
		);

		expect(output).toContain('type Props');
		expect(output).toContain('<button');
	});

	test('skips files inside node_modules', () => {
		configureReactCompiler(true, repoRoot);
		const path = join(repoRoot, 'node_modules', 'lib', 'Counter.tsx');

		expect(compileReactSource(COUNTER, path)).toBe(COUNTER);
	});

	test('passes options through: annotation mode compiles only opted-in components', () => {
		configureReactCompiler({ compilationMode: 'annotation' }, repoRoot);
		const path = join(repoRoot, 'src', 'Counter.tsx');

		expect(compileReactSource(COUNTER, path)).not.toContain(
			'react/compiler-runtime'
		);
		const optedIn = COUNTER.replace(
			'const [count, setCount]',
			"'use memo';\n\tconst [count, setCount]"
		);
		expect(compileReactSource(optedIn, path)).toContain(
			'react/compiler-runtime'
		);
	});

	test('names the packages to install when they are missing', async () => {
		const bare = await mkdtemp(join(tmpdir(), 'react-compiler-missing-'));
		try {
			configureReactCompiler(true, bare);

			expect(() =>
				compileReactSource(COUNTER, join(bare, 'Counter.tsx'))
			).toThrow(/bun add -d babel-plugin-react-compiler @babel\/core/);
		} finally {
			await rm(bare, { force: true, recursive: true });
		}
	});
});

describe('createReactCompilerPlugin', () => {
	test('compiles a project component in a Bun browser build', async () => {
		const dir = await mkdtemp(join(repoRoot, '.react-compiler-test-'));
		try {
			await writeFile(join(dir, 'Counter.tsx'), COUNTER);
			configureReactCompiler(true, repoRoot);
			const result = await Bun.build({
				entrypoints: [join(dir, 'Counter.tsx')],
				external: ['react', 'react/*'],
				plugins: [createReactCompilerPlugin()],
				target: 'browser'
			});
			const [output] = result.outputs;
			const code = output ? await output.text() : '';

			expect(result.success).toBe(true);
			expect(code).toContain('react/compiler-runtime');
		} finally {
			await rm(dir, { force: true, recursive: true });
		}
	});
});
