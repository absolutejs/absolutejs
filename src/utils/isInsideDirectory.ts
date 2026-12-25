import nodePath from 'node:path';

type PlatformPath = typeof nodePath;

/* Whether a path is a directory or inside it, on any platform.
 *
 * The check this replaces, `path.startsWith(`${root}/`)`, only works where
 * the separator is `/`. On Windows `resolve()` returns `D:\project\src`, so
 * every path inside the project failed it; and the variant that tested
 * `relative()` against `../` let `..\outside` through, since that never
 * starts with `../`. `relative()` also answers with an absolute path when
 * the two are on different drives, which is outside too. `pathApi` is only
 * for tests, which pass `path.win32` to check the Windows rules anywhere. */

const relativeTo = (directory: string, path: string, pathApi: PlatformPath) =>
	pathApi.relative(pathApi.resolve(directory), pathApi.resolve(path));

const escapes = (relativePath: string, pathApi: PlatformPath) =>
	relativePath === '..' ||
	relativePath.startsWith(`..${pathApi.sep}`) ||
	relativePath.startsWith('../') ||
	pathApi.isAbsolute(relativePath);

/** `path` is `directory` itself or somewhere under it. */
export const isInsideDirectory = (
	directory: string,
	path: string,
	pathApi: PlatformPath = nodePath
) => !escapes(relativeTo(directory, path, pathApi), pathApi);

/** `path` is under `directory`, and not `directory` itself. */
export const isStrictlyInsideDirectory = (
	directory: string,
	path: string,
	pathApi: PlatformPath = nodePath
) => {
	const relativePath = relativeTo(directory, path, pathApi);

	return relativePath !== '' && !escapes(relativePath, pathApi);
};
