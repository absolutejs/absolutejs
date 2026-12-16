import { isAbsolute, resolve } from 'node:path';
import { isStylePath } from './stylePreprocessor';

/* A relative import of a file that is not code: an image, a font, JSON, a
 * text file, anything Bun loads itself (`import logo from './logo.png'`
 * is the file's URL). The Vue and Angular compilers write their output to
 * `.absolutejs/generated/…`, so such an import is pointed back at the
 * source file, as a stylesheet import is; it is never a module to
 * compile. A query (`./logo.svg?component`) is kept. */

const CODE_EXTENSION = /\.(?:[cm]?[jt]sx?|vue|svelte)$/i;
const EXTENSION = /\.[A-Za-z0-9]+$/;

const pathOf = (specifier: string) => specifier.replace(/[?#].*$/, '');

const isRelative = (specifier: string) =>
	specifier.startsWith('./') || specifier.startsWith('../');

/** A relative specifier naming a file that is neither code nor a
 *  stylesheet. */
export const isAssetImport = (specifier: string) => {
	if (!isRelative(specifier)) return false;
	const path = pathOf(specifier);

	return (
		EXTENSION.test(path) && !CODE_EXTENSION.test(path) && !isStylePath(path)
	);
};

/** The asset's absolute source path, with its query kept. */
export const resolveAssetImport = (specifier: string, sourceDir: string) => {
	const path = pathOf(specifier);
	const absolute = isAbsolute(path) ? path : resolve(sourceDir, path);

	return `${absolute}${specifier.slice(path.length)}`.replace(/\\/g, '/');
};
