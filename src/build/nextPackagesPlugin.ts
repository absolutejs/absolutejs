import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BunPlugin } from 'bun';
import { normalizePath } from '../utils/normalizePath';

/* A converted Next.js app no longer depends on `next`, but the Next.js
 * libraries it keeps (`@prismicio/next`, `next-seo`, `next-intl`…) import
 * `next/router`, `next/link` and the rest themselves. The converter only
 * rewrites the app's own imports, so those reached Next's real modules
 * (installed as the libraries' peer), whose `useRouter()` is `null` outside
 * Next. This points a dependency's `next/*` imports at the framework's
 * counterparts, which mirror Next's module shapes. An app that still
 * depends on `next` is left alone. */
const COUNTERPARTS: Record<string, string> = {
	next: 'next',
	'next/app': 'next/app',
	'next/cache': 'next/cache',
	'next/document': 'next/document',
	'next/dynamic': 'next/dynamic',
	'next/error': 'next/error',
	'next/head': 'next/head',
	'next/headers': 'next/headers',
	'next/image': 'next/image',
	'next/link': 'next/link',
	'next/navigation': 'next/navigation',
	'next/router': 'next/router',
	'next/script': 'next/script',
	'next/server': 'next/server'
};

const FRAMEWORK = '@absolutejs/absolute';

const dependsOnNext = (projectRoot: string) => {
	const path = join(projectRoot, 'package.json');
	if (!existsSync(path)) return false;
	const pkg: unknown = JSON.parse(readFileSync(path, 'utf8'));
	if (typeof pkg !== 'object' || pkg === null) return false;

	return ['dependencies', 'devDependencies'].some((field) => {
		const deps: unknown = Reflect.get(pkg, field);

		return typeof deps === 'object' && deps !== null && 'next' in deps;
	});
};

/* A dependency, not Next itself and not the framework. */
const isLibraryImporter = (importer: string) => {
	const path = normalizePath(importer);

	return (
		path.includes('/node_modules/') &&
		!/\/node_modules\/next\//.test(path) &&
		!path.includes(`/node_modules/${FRAMEWORK}/`)
	);
};

export const createNextPackagesPlugin = (
	projectRoot = process.cwd()
): BunPlugin => ({
	name: 'absolute-next-packages',
	setup(build) {
		if (dependsOnNext(projectRoot)) return;
		build.onResolve(
			{ filter: /^next(\/[a-z-]+)?$/ },
			({ importer, path }) => {
				const counterpart = COUNTERPARTS[path];
				if (!counterpart || !isLibraryImporter(importer))
					return undefined;
				try {
					return {
						path: Bun.resolveSync(
							`${FRAMEWORK}/${counterpart}`,
							projectRoot
						)
					};
				} catch {
					// The framework is not resolvable here; leave Next's own.
					return undefined;
				}
			}
		);
	}
});
