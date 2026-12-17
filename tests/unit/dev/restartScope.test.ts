import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { changeNeedsRestart } from '../../../src/dev/restartScope';
import { setI18nRouting } from '../../../src/utils/i18nRoutingRef';

const loaded = new Set(['/app/src/backend/routes.ts', '/app/src/lib/db.js']);
const isLoaded = (path: string) => loaded.has(path);

describe('changeNeedsRestart', () => {
	test('documents and test files never restart the server', () => {
		expect(changeNeedsRestart('/app/docs/guide.md', isLoaded)).toBe(false);
		expect(changeNeedsRestart('/app/NOTES.txt', isLoaded)).toBe(false);
		expect(changeNeedsRestart('/app/tests/routes.test.ts', isLoaded)).toBe(
			false
		);
		expect(
			changeNeedsRestart('/app/src/__tests__/helper.ts', isLoaded)
		).toBe(false);
	});

	test('an .mdx file restarts the server only when this process imported it', () => {
		/* A page or component when imported (build/mdx.ts); a document
		 * otherwise. */
		const imported = (path: string) =>
			path === '/app/src/react/pages/Guide.mdx';
		expect(
			changeNeedsRestart('/app/src/react/pages/Guide.mdx', imported)
		).toBe(true);
		expect(changeNeedsRestart('/app/docs/notes.mdx', imported)).toBe(false);
	});

	test('code restarts the server only when this process loaded it', () => {
		expect(changeNeedsRestart('/app/src/backend/routes.ts', isLoaded)).toBe(
			true
		);
		expect(changeNeedsRestart('/app/src/lib/db.js', isLoaded)).toBe(true);
		expect(
			changeNeedsRestart('/app/tests/fixtures/schema.ts', isLoaded)
		).toBe(false);
		expect(changeNeedsRestart('/app/scripts/seed.ts', isLoaded)).toBe(
			false
		);
	});

	test('config read at startup still restarts the server', () => {
		expect(changeNeedsRestart('/app/.env', isLoaded)).toBe(true);
		expect(changeNeedsRestart('/app/.env.local', isLoaded)).toBe(true);
		expect(changeNeedsRestart('/app/package.json', isLoaded)).toBe(true);
		expect(changeNeedsRestart('/app/tsconfig.json', isLoaded)).toBe(true);
	});

	test('by default it asks the running process what it loaded', () => {
		// This test imported restartScope.ts, so this process loaded it.
		expect(
			changeNeedsRestart(
				resolve(import.meta.dir, '../../../src/dev/restartScope.ts')
			)
		).toBe(true);
		expect(changeNeedsRestart('/nowhere/never-imported.ts')).toBe(false);
	});

	test('a directory never restarts the server', () => {
		const root = mkdtempSync(join(tmpdir(), 'restart-scope-'));
		try {
			const assets = join(root, 'assets');
			mkdirSync(assets);
			writeFileSync(join(root, '.env'), 'A=1\n');
			expect(changeNeedsRestart(assets, isLoaded)).toBe(false);
			// An extensionless file next to it still does.
			expect(changeNeedsRestart(join(root, '.env'), isLoaded)).toBe(true);
		} finally {
			rmSync(root, { force: true, recursive: true });
		}
	});

	/* A message catalog the config names (`i18n.catalogs`). One a loader
	 * reads when a request needs it is read again by the next request;
	 * one imported as a module is held by this process. */
	test('a declared catalog restarts only when this process loaded it', () => {
		const root = mkdtempSync(join(tmpdir(), 'restart-scope-'));
		const french = join(root, 'fr.json');
		const german = join(root, 'de.json');
		const other = join(root, 'settings.json');
		for (const file of [french, german, other]) writeFileSync(file, '{}');
		setI18nRouting({
			catalogs: { de: german, fr: french },
			defaultLocale: 'en',
			locales: ['en', 'fr', 'de']
		});
		try {
			expect(changeNeedsRestart(french, () => false)).toBe(false);
			expect(changeNeedsRestart(german, (path) => path === german)).toBe(
				true
			);
			// Any other JSON file is still assumed to be read at startup.
			expect(changeNeedsRestart(other, () => false)).toBe(true);
		} finally {
			setI18nRouting(undefined);
			rmSync(root, { force: true, recursive: true });
		}
	});

	test('a database file never restarts the server: it is read live', () => {
		for (const file of [
			'/app/data/status.sqlite',
			'/app/data/status.sqlite-shm',
			'/app/data/status.sqlite-wal',
			'/app/data/app.db',
			'/app/data/app.db-journal',
			'/app/local.sqlite3'
		])
			expect(changeNeedsRestart(file, isLoaded, () => false)).toBe(false);
	});

	test('.env restarts the server even when git ignores it', () => {
		expect(changeNeedsRestart('/app/.env', isLoaded, () => true)).toBe(
			true
		);
		expect(
			changeNeedsRestart('/app/.env.local', isLoaded, () => true)
		).toBe(true);
	});

	test('another file git ignores is run-time output, not a restart', () => {
		expect(
			changeNeedsRestart('/app/cache/report.json', isLoaded, () => true)
		).toBe(false);
		expect(
			changeNeedsRestart('/app/config/app.json', isLoaded, () => false)
		).toBe(true);
	});

	test("the project's own .gitignore decides", () => {
		const project = mkdtempSync(join(tmpdir(), 'restart-scope-git-'));
		const cwd = process.cwd();
		try {
			Bun.spawnSync(['git', 'init', '-q'], { cwd: project });
			writeFileSync(join(project, '.gitignore'), 'uploads/\n');
			mkdirSync(join(project, 'uploads'));
			mkdirSync(join(project, 'config'));
			writeFileSync(join(project, 'uploads', 'avatar.png'), '');
			writeFileSync(join(project, 'config', 'flags.json'), '{}');
			process.chdir(project);

			expect(
				changeNeedsRestart(
					join(project, 'uploads', 'avatar.png'),
					isLoaded
				)
			).toBe(false);
			expect(
				changeNeedsRestart(
					join(project, 'config', 'flags.json'),
					isLoaded
				)
			).toBe(true);
		} finally {
			process.chdir(cwd);
			rmSync(project, { force: true, recursive: true });
		}
	});

	test('a project an enclosing repository ignores keeps its own rules', () => {
		/* An app inside a folder its parent repository ignores (a copy under
		 * `.test-shards/`, a platform's checkout of a customer app): the
		 * parent's rules made every file in it read as ignored. */
		const parent = mkdtempSync(join(tmpdir(), 'restart-scope-parent-'));
		const project = join(parent, 'apps', 'site');
		const cwd = process.cwd();
		try {
			Bun.spawnSync(['git', 'init', '-q'], { cwd: parent });
			writeFileSync(join(parent, '.gitignore'), '/apps/\n');
			mkdirSync(join(project, 'config'), { recursive: true });
			writeFileSync(join(project, 'package.json'), '{}');
			process.chdir(project);

			expect(
				changeNeedsRestart(join(project, 'package.json'), isLoaded)
			).toBe(true);
		} finally {
			process.chdir(cwd);
			rmSync(parent, { force: true, recursive: true });
		}
	});
});

test('only Rust siblings of native Compute tasks bypass the restart fallback', () => {
	const root = mkdtempSync(join(tmpdir(), 'rust-restart-'));
	const task = join(root, 'sum.ts');
	const rust = join(root, 'sum.rs');
	const restart = () => changeNeedsRestart(rust, isLoaded, () => false);
	try {
		expect(restart()).toBe(true);
		writeFileSync(task, "export default '@absolutejs/compute/native';");
		expect(restart()).toBe(true);
		writeFileSync(
			task,
			`import {defineTask} from '@absolutejs/compute';
import {nativeLibrary} from '@absolutejs/compute/native';
export default defineTask(import.meta.url, () => nativeLibrary(import.meta.dir, 'sum'));`
		);
		expect(restart()).toBe(false);
		for (const file of [
			'src/lib.rs',
			'helper/src/mod.rs',
			'Cargo.lock',
			'Cargo.toml',
			'build.rs'
		]) {
			expect(
				changeNeedsRestart(
					join(root, 'sum.rust', file),
					isLoaded,
					() => false
				)
			).toBe(false);
			expect(
				changeNeedsRestart(
					join(root, 'other.rust', file),
					isLoaded,
					() => false
				)
			).toBe(true);
		}
		expect(
			changeNeedsRestart(
				join(root, 'sum.rust', '.env'),
				isLoaded,
				() => false
			)
		).toBe(true);
		writeFileSync(rust, 'broken save');
		expect(restart()).toBe(false);
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
});
