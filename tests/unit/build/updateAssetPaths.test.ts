import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { updateAssetPaths } from '../../../src/build/updateAssetPaths';

const root = mkdtempSync(join(tmpdir(), 'asset-paths-'));
afterAll(() => rmSync(root, { force: true, recursive: true }));

const MANIFEST: Record<string, string> = {
	Tailwind: '/never.js',
	TypescriptExample: '/html/scripts/typescript-example.4ne66vfm.js'
};

const rewrite = async (html: string) => {
	const file = join(root, 'Page.html');
	writeFileSync(file, html);
	await updateAssetPaths(MANIFEST, root);

	return readFileSync(file, 'utf-8');
};

test('an absolute TypeScript script is the compiled script, so it is rewritten', async () => {
	expect(
		await rewrite(
			'<script type="module" src="/html/scripts/typescript-example.ts"></script>'
		)
	).toBe(
		'<script type="module" src="/html/scripts/typescript-example.4ne66vfm.js"></script>'
	);
});

test('a relative script is rewritten, as before', async () => {
	expect(
		await rewrite(
			'<script type="module" src="../scripts/typescript-example.ts"></script>'
		)
	).toBe(
		'<script type="module" src="/html/scripts/typescript-example.4ne66vfm.js"></script>'
	);
});

test('absolute JavaScript and CSS and full URLs are served as written', async () => {
	const html =
		'<script src="/assets/js/tailwind.js"></script><link rel="stylesheet" href="/assets/css/tailwind.generated.css"><script src="https://cdn.example/typescript-example.ts"></script>';
	expect(await rewrite(html)).toBe(html);
});
