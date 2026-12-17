import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { currentI18nRouting } from '../utils/i18nRoutingRef';
import { isTestSourcePath } from '../utils/isTestSourcePath';

/* Which file changes need the dev server process restarted. Files no HMR
 * pipeline handles used to restart it unconditionally, so editing a doc or
 * a test dropped every open page for seconds. Now:
 *   - documents and test files never do: the server doesn't run them;
 *   - code modules do only when this process has loaded them (Bun's
 *     `require.cache` lists static and dynamic imports alike). A module
 *     nothing has imported yet loads fresh on first use anyway;
 *   - directories never do: the server reads files, and every file
 *     change inside a directory arrives as its own event. Watchers also
 *     report a bare directory (an mtime touch, e.g. right after a project
 *     is copied and first booted), which used to restart for nothing;
 *   - a message catalog the config names (`i18n.catalogs`) does only
 *     when this process has loaded it as a module. One a loader reads
 *     when a request needs it is read again by the next request, so
 *     there is nothing to restart for;
 *   - a database file (SQLite and its -wal/-shm/-journal files) never does:
 *     the server reads it live, and is usually the one writing it. A dev
 *     server writing its own SQLite file every few seconds restarted itself
 *     ~3 times a second (status.absolutejs.ai's observer, 2026-12-08);
 *   - `.env` files do, gitignored or not: they are read at startup;
 *   - any other file git ignores doesn't: it is something the app or a
 *     tool produced at run time (a cache, an upload, a report), not
 *     source. git decides, so this follows the project's own .gitignore;
 *   - anything else (`package.json`, `tsconfig.json`, …) still does,
 *     since it is read once at startup. */

const MODULE_FILE = /\.(?:[cm]?[jt]sx?|mts|cts)$/;
const DOCUMENT_FILE = /\.(?:md|markdown|txt|rst|adoc|log|csv)$/i;
/* An `.mdx` file is a page or a component (build/mdx.ts) when something
 * imports it, and a document when nothing does. */
const MDX_FILE = /\.mdx$/i;
const DATABASE_FILE = /\.(?:sqlite3?|db|db3)(?:-(?:wal|shm|journal))?$/i;
const ENV_FILE = /(?:^|\/)\.env(?:\.[^/]*)?$/;

const checkIgnore = (path: string) => {
	try {
		return (
			Bun.spawnSync(['git', 'check-ignore', '-q', '--', path], {
				cwd: process.cwd(),
				stderr: 'ignore',
				stdout: 'ignore'
			}).exitCode === 0
		);
	} catch {
		return false;
	}
};

/* A project whose own root an enclosing repository ignores (an app kept in
 * a monorepo's ignored folder, a hosting platform's checkout of a customer
 * app, a test copy under `.test-shards/`) is not governed by that
 * repository's ignore rules: every file in it would read as ignored, and no
 * edit would restart it. Asked once per project root. */
const ignoredRoots = new Map<string, boolean>();
const projectRootIgnored = () => {
	const root = process.cwd();
	const known = ignoredRoots.get(root);
	if (known !== undefined) return known;
	const ignored = checkIgnore(root);
	ignoredRoots.set(root, ignored);

	return ignored;
};

/* Whether git ignores the path in the project being served. Not a
 * repository, no git, a path outside it, or a project the repository
 * ignores as a whole: not ignored. */
const gitIgnores = (path: string) => !projectRootIgnored() && checkIgnore(path);

const realPath = (path: string) => {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
};

const isDirectory = (path: string) => {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
};

/* An imported `.mdx` is loaded under its framework's module path
 * (`<file>?mdx=react`, build/mdxModule.ts). */
const isLoadedByThisProcess = (path: string) => {
	const real = realPath(path);
	if (path in require.cache || real in require.cache) return true;
	if (!MDX_FILE.test(path)) return false;

	return Object.keys(require.cache).some(
		(key) => key.startsWith(`${path}?`) || key.startsWith(`${real}?`)
	);
};

/* Whether the config's `i18n.catalogs` names this file. */
const isDeclaredCatalog = (path: string) => {
	const real = realPath(path);

	return Object.values(currentI18nRouting()?.catalogs ?? {}).some(
		(catalog) =>
			catalog !== undefined && realPath(resolve(catalog)) === real
	);
};

// Both the CLI's entry-directory watcher and the server's recursive
// watcher see these edits. Compute owns the sibling source, including
// deletion and atomic replacement, once the task runs in a dev pool.
const isComputeRustSource = (path: string) => {
	if (process.env.ABSOLUTE_BACKEND_HMR === '0') return false;
	// Compute tracks nested path crates as well as the root Cargo package.
	// Match by filename even after an editor deleted or replaced the file.
	const cargo = path.match(
		/^(.+)\.rust[\\/](?:.*[\\/])?(?:[^\\/]+\.(?:rs|toml)|Cargo\.lock)$/
	);
	if (!cargo && !path.endsWith('.rs')) return false;
	const task = cargo ? `${cargo[1]}.ts` : path.replace(/\.rs$/, '.ts');
	try {
		if (!lstatSync(task).isFile()) return false;
		const scan = new Bun.Transpiler({ loader: 'ts' }).scan(
			readFileSync(task, 'utf8')
		);

		return (
			scan.exports.includes('default') &&
			scan.imports.some((item) => item.path === '@absolutejs/compute') &&
			scan.imports.some(
				(item) => item.path === '@absolutejs/compute/native'
			)
		);
	} catch {
		return false;
	}
};

export const changeNeedsRestart = (
	path: string,
	isLoaded: (path: string) => boolean = isLoadedByThisProcess,
	isIgnored: (path: string) => boolean = gitIgnores
) => {
	if (DOCUMENT_FILE.test(path) || isTestSourcePath(path)) return false;
	if (MDX_FILE.test(path)) return isLoaded(path);
	if (MODULE_FILE.test(path) || isDeclaredCatalog(path))
		return isLoaded(path);
	if (DATABASE_FILE.test(path) || isComputeRustSource(path)) return false;
	if (ENV_FILE.test(path.replace(/\\/g, '/'))) return true;
	if (isDirectory(path)) return false;

	return !isIgnored(path);
};
