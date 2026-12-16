import { describe, expect, test } from 'bun:test';
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createNextPackagesPlugin } from '../../../src/build/nextPackagesPlugin';

const write = (root: string, path: string, text: string) => {
	mkdirSync(join(root, path, '..'), { recursive: true });
	writeFileSync(join(root, path), text);
};

/* An app, a Next.js library it uses, Next's own module (as the library's
   peer installs it) and this framework as `@absolutejs/absolute`. */
const project = (appDependencies: Record<string, string>) => {
	const root = mkdtempSync(join(tmpdir(), 'next-packages-'));
	write(
		root,
		'package.json',
		JSON.stringify({ dependencies: appDependencies, name: 'app' })
	);
	write(
		root,
		'node_modules/next/router.js',
		'export const useRouter = () => "the real next/router";\n'
	);
	write(
		root,
		'node_modules/next/package.json',
		JSON.stringify({ name: 'next' })
	);
	write(
		root,
		'node_modules/next-lib/index.js',
		'import { useRouter } from "next/router";\nexport const lib = useRouter;\n'
	);
	write(
		root,
		'node_modules/next-lib/package.json',
		JSON.stringify({ main: 'index.js', name: 'next-lib' })
	);
	mkdirSync(join(root, 'node_modules/@absolutejs'), { recursive: true });
	symlinkSync(
		resolve(import.meta.dir, '../../..'),
		join(root, 'node_modules/@absolutejs/absolute')
	);
	write(root, 'entry.ts', 'export { lib } from "next-lib";\n');

	return root;
};

const bundle = async (root: string) => {
	const result = await Bun.build({
		entrypoints: [join(root, 'entry.ts')],
		external: ['react', 'react-dom', 'react/jsx-runtime'],
		plugins: [createNextPackagesPlugin(root)],
		target: 'bun'
	});

	return (await result.outputs[0]?.text()) ?? '';
};

describe('Next.js libraries in a converted app', () => {
	test("a dependency's next/router is the framework's", async () => {
		const root = project({ 'next-lib': '1.0.0' });
		try {
			expect(await bundle(root)).not.toContain('the real next/router');
		} finally {
			rmSync(root, { force: true, recursive: true });
		}
	});

	test('an app that still depends on next keeps Next', async () => {
		const root = project({ next: '16.0.0', 'next-lib': '1.0.0' });
		try {
			expect(await bundle(root)).toContain('the real next/router');
		} finally {
			rmSync(root, { force: true, recursive: true });
		}
	});
});
