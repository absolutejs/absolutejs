import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { build } from '../../../src/core/build';

/* A page importing a name its package does not export builds, as with
 * webpack: the name is undefined and the build warns (the Next corpus:
 * with-next-seo's `DefaultSeo`, cms-tina's zustand `default`). Bun failed
 * the build. What the stand-in evaluates to is covered in
 * tests/unit/build/missingExports.test.ts. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const fixtureRoot = join(
	repoRoot,
	'.test-builds',
	`missing-exports-${process.pid}`
);

const PAGE = `import { DefaultSeo, NextSeo } from 'seo-lib';

export const SeoPage = () => (
	<html lang="en">
		<head>
			<title>Seo</title>
		</head>
		<body>
			<p id="kinds">{typeof DefaultSeo}:{typeof NextSeo}</p>
		</body>
	</html>
);
`;

let manifest: Record<string, string> = {};
const warnings: string[] = [];
const originalWarn = console.warn;
const originalLog = console.log;

beforeAll(async () => {
	const write = async (path: string, content: string) => {
		await mkdir(join(fixtureRoot, path, '..'), { recursive: true });
		await writeFile(join(fixtureRoot, path), content);
	};
	await write(
		'node_modules/seo-lib/package.json',
		'{ "name": "seo-lib", "type": "module", "exports": "./index.mjs" }'
	);
	// `DefaultSeo` moved away; `NextSeo` is still there.
	await write(
		'node_modules/seo-lib/index.mjs',
		'export const NextSeo = () => null;\n'
	);
	await write('react/pages/SeoPage.tsx', PAGE);
	const capture = (...parts: unknown[]) => {
		warnings.push(parts.map(String).join(' '));
	};
	console.warn = capture;
	console.log = capture;
	try {
		const result = await build({
			buildDirectory: relative(process.cwd(), join(fixtureRoot, 'build')),
			mode: 'production',
			options: { throwOnError: true },
			reactDirectory: relative(process.cwd(), join(fixtureRoot, 'react'))
		});
		manifest = result?.manifest ?? {};
	} finally {
		console.warn = originalWarn;
		console.log = originalLog;
	}
}, 240_000);

afterAll(async () => {
	await rm(fixtureRoot, { force: true, recursive: true });
});

describe('an import of a name its package does not export', () => {
	test('builds, with a warning that names it', () => {
		expect(manifest.SeoPageIndex).toBeDefined();
		expect(
			warnings.some(
				(line) =>
					line.includes('"DefaultSeo" is not exported by') &&
					line.includes('seo-lib')
			)
		).toBe(true);
	});

	test('the browser bundle keeps the rest of the package', async () => {
		const index = manifest.SeoPageIndex ?? '';
		const client = await readFile(
			join(fixtureRoot, 'build', index.replace(/^\//, '')),
			'utf8'
		);
		// The page's module, with the package bundled in: no bare import left.
		expect(client).not.toContain('"seo-lib"');
		expect(client).toContain('typeof');
	});
});
