import type { BuildMetafile } from 'bun';
import { manifestKeyForOutput } from './generateManifest';

/* With code splitting, Bun writes a stylesheet several entries import once,
 * named after the first of them, and only that entry's name matches the
 * file, so the manifest keyed by file name gave the others no
 * `<Page>BundledCSS` and they rendered unstyled. (Pages converted from Next
 * all import `_app`, which imports the global CSS.) Bun's metafile records
 * each entry's stylesheet as `cssBundle`; this keys it under every entry
 * that uses it. Paths in the metafile are relative to the build's outdir. */
export const sharedEntryStyles = (metafile: BuildMetafile | undefined) => {
	const keys: Record<string, string> = {};
	if (!metafile) return keys;
	const relative = (path: string) => path.replace(/^\.\//, '');
	for (const [path, output] of Object.entries(metafile.outputs)) {
		const { cssBundle } = output;
		if (!output.entryPoint || !cssBundle || !path.endsWith('.js')) continue;
		// `<dir>/<Name>.<hash>.js` is keyed as its own stylesheet would be.
		const entry = manifestKeyForOutput(
			relative(path).replace(/\.[a-z0-9]+\.js$/, '.css')
		);
		if (entry) keys[entry.key] = `/${relative(cssBundle)}`;
	}

	return keys;
};
