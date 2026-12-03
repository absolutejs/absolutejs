import { readFile, writeFile } from 'node:fs/promises';
import postcss from 'postcss';
import { basename, dirname, relative, resolve } from 'node:path';
import { canCombineSpaCss, compactSpaCss } from './compactSpaCss';
import type { ParsedVueSpaRoute } from './parseVueSpaRoutes';

/** Write `<Page>.spa.json` next to each SPA page's SSR bundle — the child
 *  routes' compiled-CSS paths the Vue page handler inlines at request time
 *  (see `utils/spaRouteCss.ts`).
 *
 *  Shared by the initial build (`core/build.ts`) and the dev bundle rebuild
 *  (`dev/rebuildTrigger.ts`). The dev path used to skip this entirely: a
 *  rebuilt page's SSR bundle landed under a fresh hash with no side manifest
 *  beside it, so SSR either inlined the boot-time CSS (old bundle still
 *  live) or nothing at all, until the server restarted.
 *
 *  `resolveServerJsPath` maps a page's Pascal name to its CURRENT SSR
 *  bundle path — the initial build passes its artifact map, the dev rebuild
 *  passes a manifest lookup so children outside the rebuilt batch still
 *  resolve. Returns the side manifest and compact CSS artifact entries so both
 * development cleanup and compiled binaries retain every required file. */
export const writeSpaSideManifests = async (
	spaRoutesBySource: Map<string, ParsedVueSpaRoute[]>,
	resolveServerJsPath: (pascalName: string) => string | undefined
) => {
	const manifestEntries: Record<string, string> = {};
	await Promise.all(
		[...spaRoutesBySource.entries()].map(async ([source, routes]) => {
			const parentName = basename(source, '.vue');
			const parentJsPath = resolveServerJsPath(parentName);
			if (!parentJsPath) return;
			const sourceDir = dirname(source);
			const entries = routes.flatMap(({ path, importPath, nested }) => {
				const childSourcePath = resolve(sourceDir, importPath);
				const childName = basename(childSourcePath, '.vue');
				const childJsPath = resolveServerJsPath(childName);
				if (!childJsPath) return [];
				const absoluteCssPath = childJsPath.replace(/\.js$/, '.css');
				const cssPath = relative(
					dirname(parentJsPath),
					absoluteCssPath
				);

				return [{ cssPath, ...(nested ? { nested } : {}), path }];
			});
			if (entries.length === 0) return;
			// Include all routes as before, but compact their overlapping rules with
			// the shell at build time. No parser or CSS work runs on SSR requests.
			const readCss = async (path: string) => {
				try {
					return await readFile(path, 'utf-8');
				} catch (error) {
					if (
						error instanceof Error &&
						'code' in error &&
						error.code === 'ENOENT'
					)
						return '';
					throw error;
				}
			};
			const shellCss = await readCss(
				parentJsPath.replace(/\.js$/, '.css')
			);
			const cssPaths = [
				...new Set(entries.map((entry) => entry.cssPath))
			];
			const cssByPath = new Map(
				await Promise.all(
					cssPaths.map(
						async (path) =>
							[
								path,
								await readCss(
									resolve(dirname(parentJsPath), path)
								)
							] as const
					)
				)
			);
			const sideManifestPath = parentJsPath.replace(/\.js$/, '.spa.json');
			if (!canCombineSpaCss([shellCss, ...cssByPath.values()])) {
				await writeFile(sideManifestPath, JSON.stringify(entries));
				manifestEntries[`${parentName}SpaManifest`] = sideManifestPath;

				return;
			}
			// Intern exact top-level CSS blocks once. The browser keeps unvisited
			// routes as inert JSON, not thousands of live CSSOM rules. Text comes
			// from the same final sidecars as SSR (including asset URL rewriting).
			const blocks: string[] = [];
			const blockIds = new Map<string, number>();
			const intern = (css: string) =>
				postcss.parse(css).nodes.map((node) => {
					const text = node.toString();
					let id = blockIds.get(text);
					if (id === undefined) {
						id = blocks.length;
						blocks.push(text);
						blockIds.set(text, id);
					}

					return id;
				});
			const runtimeRoutes = entries.map((entry) => ({
				blocks: intern(cssByPath.get(entry.cssPath) ?? ''),
				path: entry.path
			}));
			const runtimeCssPath = parentJsPath.replace(
				/\.js$/,
				'.spa-css.json'
			);
			await writeFile(
				runtimeCssPath,
				JSON.stringify({ blocks, routes: runtimeRoutes, version: 1 })
			);
			manifestEntries[`${parentName}SpaRuntimeCss`] = runtimeCssPath;
			const combinedPaths = new Map<string, string>();
			const initialPaths = new Map<string, string>();
			await Promise.all(
				cssPaths.map(async (activePath, index) => {
					const ordered = [
						activePath,
						...cssPaths.filter((path) => path !== activePath)
					];
					const css = compactSpaCss(
						[
							shellCss,
							...ordered.map((path) => cssByPath.get(path) ?? '')
						]
							.filter(Boolean)
							.join('\n')
					);
					const combinedPath = parentJsPath.replace(
						/\.js$/,
						`.spa-${index}.css`
					);
					await writeFile(combinedPath, css);
					const initialPath = parentJsPath.replace(
						/\.js$/,
						`.spa-initial-${index}.css`
					);
					await writeFile(
						initialPath,
						compactSpaCss(
							[shellCss, cssByPath.get(activePath) ?? ''].join(
								'\n'
							)
						)
					);
					initialPaths.set(
						activePath,
						relative(dirname(parentJsPath), initialPath)
					);
					manifestEntries[`${parentName}SpaInitialCss${index}`] =
						initialPath;

					combinedPaths.set(
						activePath,
						relative(dirname(parentJsPath), combinedPath)
					);
					manifestEntries[`${parentName}SpaCss${index}`] =
						combinedPath;
				})
			);
			const compactEntries = entries.map((entry) => ({
				...entry,
				cssPath: combinedPaths.get(entry.cssPath) ?? entry.cssPath,
				includesShellCss: true,
				originalCssPath: entry.cssPath,
				runtimeCssPath: relative(dirname(parentJsPath), runtimeCssPath),
				runtimeInitialCssPath: initialPaths.get(entry.cssPath)
			}));
			await writeFile(sideManifestPath, JSON.stringify(compactEntries));
			manifestEntries[`${parentName}SpaManifest`] = sideManifestPath;
		})
	);

	return manifestEntries;
};
