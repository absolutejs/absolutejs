import { expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import packageJson from '../../../package.json';

const SVELTE_SOURCE = join(import.meta.dir, '../../../src/svelte');

const componentsIn = (folder: string) =>
	readdirSync(join(SVELTE_SOURCE, folder))
		.filter((file) => file.endsWith('.svelte'))
		.map((file) => `./dist/svelte/${folder}/${file}`);

// A Svelte component is imported by its own path, so one that ships without
// an entry in `exports` cannot be imported by any app.
test('every Svelte component the package ships can be imported', () => {
	const exported = new Set(
		Object.values(packageJson.exports).flatMap((entry) =>
			typeof entry === 'object' && 'import' in entry ? [entry.import] : []
		)
	);
	const missing = [
		...componentsIn('components'),
		...componentsIn('router')
	].filter((path) => !exported.has(path));

	expect(missing).toEqual([]);
});
