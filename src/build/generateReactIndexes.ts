import { existsSync, mkdirSync } from 'fs';
import { readdir, rm, writeFile } from 'fs/promises';
import { basename, join, relative, resolve, sep } from 'path';
import { Glob } from 'bun';
import { toPascal } from '../utils/stringModifiers';
import { REACT_PAGE_ROOT_EVENT } from '../core/islandManifest';
import { withNavigationAutoEnable } from './navigationAutoEnable';

const indexContentCache = new Map<string, string>();

const resolveDevClientDir = () => {
	const projectRoot = process.cwd();
	const fromPackage = resolve(import.meta.dir, '../dev/client');

	// Source checkouts and published packages both colocate the client one
	// directory above this module (`src/build` -> `src/dev`, and `dist/build`
	// -> `dist/dev`). Do not constrain this path to process.cwd(): package
	// managers may hoist or link AbsoluteJS outside the consumer project.
	if (existsSync(fromPackage)) {
		return fromPackage;
	}

	// When running from a published npm package, use the installed copy
	const fromNodeModules = resolve(
		projectRoot,
		'node_modules/@absolutejs/absolute/dist/dev/client'
	);
	if (existsSync(fromNodeModules)) return fromNodeModules;

	return resolve(import.meta.dir, './dev/client');
};

const devClientDir = resolveDevClientDir();

const errorOverlayPath = join(devClientDir, 'errorOverlay.ts').replace(
	/\\/g,
	'/'
);

const hmrClientPath = join(devClientDir, 'hmrClient.ts').replace(/\\/g, '/');

const refreshSetupPath = join(devClientDir, 'reactRefreshSetup.ts').replace(
	/\\/g,
	'/'
);

// Absolute path to the vendored react-refresh runtime (shipped inside this
// package's dev client). Bun's reactFastRefresh injects a bare
// `react-refresh/runtime` import into every component during the bundled
// build; the React client build resolves that specifier to this file so
// consumers never need react-refresh in their own node_modules. Matches the
// path reactRefreshSetup's relative `./vendor/reactRefreshRuntime.js` import
// resolves to, so Bun dedupes both into a single runtime instance.
export const reactRefreshRuntimePath = join(
	devClientDir,
	'vendor',
	'reactRefreshRuntime.js'
).replace(/\\/g, '/');

/** A page that lives outside `pages/` under a name of its own: a file
 *  route (src/build/fileRoutes.ts). */
export type ExtraReactPage = {
	/** `layout.tsx` sources wrapping this page, outermost first. */
	layouts?: readonly string[];
	name: string;
	source: string;
};

type ReactIndexPage = {
	componentName: string;
	/** Import specifier, relative to the indexes directory. */
	importPath: string;
	source: string;
	/** Import specifiers for the page's layouts, outermost first. */
	layoutPaths?: readonly string[];
};

const toImportPath = (fromDir: string, source: string) => {
	// An `.mdx` page keeps its extension: the MDX plugin loads it by it.
	const withoutExtension = source.replace(/\.[jt]sx$/, '');
	const path = relative(resolve(fromDir), withoutExtension)
		.split(sep)
		.join('/');

	return path.startsWith('.') ? path : `./${path}`;
};

export const generateReactIndexFiles = async (
	reactPagesDirectory: string,
	reactIndexesDirectory: string,
	isDev = false,
	extraPages: readonly ExtraReactPage[] = []
) => {
	if (!existsSync(reactIndexesDirectory)) {
		mkdirSync(reactIndexesDirectory, { recursive: true });
	}

	const CONVENTION_RE = /^(?:(.+)\.)?(error|loading|not-found)\.[^.]+$/;
	const pagesGlob = new Glob('*.{jsx,tsx,mdx}');
	const files: string[] = [];
	// A file-routes app may have no pages/ folder at all.
	const pageFiles = existsSync(reactPagesDirectory)
		? pagesGlob.scan({ cwd: reactPagesDirectory })
		: [];
	for await (const file of pageFiles) {
		if (CONVENTION_RE.test(file)) continue;
		files.push(file);
	}

	// Remove stale indexes whose source pages no longer exist
	const currentPageNames = new Set([
		...files.map((file) => basename(file).split('.')[0]),
		...extraPages.map((page) => page.name)
	]);

	const emptyStringArray: string[] = [];

	const existingIndexes = await readdir(reactIndexesDirectory).catch(
		() => emptyStringArray
	);

	const staleIndexes = existingIndexes.filter((indexFile) => {
		const indexName = indexFile.replace(/\.tsx$/, '');

		return indexName !== '_refresh' && !currentPageNames.has(indexName);
	});

	if (staleIndexes.length > 0) {
		await Promise.all(
			staleIndexes.map((indexFile) => {
				indexContentCache.delete(
					join(reactIndexesDirectory, indexFile)
				);

				return rm(join(reactIndexesDirectory, indexFile), {
					force: true
				});
			})
		);
	}

	// Compute relative path from indexes dir to pages dir for imports
	const pagesRelPath = relative(
		resolve(reactIndexesDirectory),
		resolve(reactPagesDirectory)
	)
		.split(sep)
		.join('/');

	const pages: ReactIndexPage[] = [
		...files.map((file) => {
			const componentName = basename(file).split('.')[0] ?? '';
			const mdx = file.endsWith('.mdx') ? '.mdx' : '';

			return {
				componentName,
				importPath: `${pagesRelPath}/${componentName}${mdx}`,
				source: resolve(
					reactPagesDirectory,
					`${componentName}${mdx || '.tsx'}`
				)
			};
		}),
		...extraPages.map((page) => ({
			componentName: page.name,
			importPath: toImportPath(reactIndexesDirectory, page.source),
			layoutPaths: (page.layouts ?? []).map((layout) =>
				toImportPath(reactIndexesDirectory, layout)
			),
			source: resolve(page.source)
		}))
	];

	const promises = pages.map(async (page) => {
		const { componentName, importPath, layoutPaths = [] } = page;
		const pascalComponentName = toPascal(componentName);

		const hmrPreamble = isDev
			? [
					`window.__HMR_FRAMEWORK__ = "react";`,
					`window.__REACT_COMPONENT_KEY__ = "${componentName}Index";`,
					`import '${refreshSetupPath}';`,
					`import '${hmrClientPath}';`,
					`import { showErrorOverlay, hideErrorOverlay } from '${errorOverlayPath}';\n`
				]
			: [];

		const reactImports = isDev
			? [
					`import { hydrateRoot, createRoot } from 'react-dom/client';`,
					`import { flushSync } from 'react-dom';`,
					`import { createElement, Component } from 'react';`,
					`import { prepareBrowserTranslationHydration } from '@absolutejs/absolute/client';`
				]
			: [
					`import { hydrateRoot, createRoot } from 'react-dom/client';`,
					`import { flushSync } from 'react-dom';`,
					`import { createElement, Component } from 'react';`,
					`import { prepareBrowserTranslationHydration } from '@absolutejs/absolute/client';`
				];

		/* The boundary used to be development-only, and a production page
		 * with a render error was left EMPTY: the error reaches the root,
		 * React unmounts it, and the visitor's page becomes a blank
		 * document with the error in the console. Measured — the heading
		 * the visitor was reading, and every other element, gone.
		 *
		 * Development keeps its behaviour exactly (the overlay, and `null`
		 * so the overlay is all there is). Production renders a plain
		 * fallback in place of the page: it says what happened and offers a
		 * reload, which is the minimum a visitor can act on. An app's own
		 * `error` convention is not wired into this yet — that needs the
		 * convention compiled into the client bundle, and is the follow-up
		 * recorded in the parity plan. */
		const errorBoundaryDef = isDev
			? [
					`\n// Dev-only Error Boundary to catch React render errors`,
					`class ErrorBoundary extends Component {`,
					`\tconstructor(props) {`,
					`\t\tsuper(props);`,
					`\t\tthis.state = { hasError: false };`,
					`\t\twindow.__ERROR_BOUNDARY__ = this;`,
					`\t}`,
					`\tstatic getDerivedStateFromError() {`,
					`\t\treturn { hasError: true };`,
					`\t}`,
					`\tcomponentDidCatch(error) {`,
					`\t\tshowErrorOverlay({`,
					`\t\t\tframework: 'react',`,
					`\t\t\tkind: 'runtime',`,
					`\t\t\tmessage: error && error.stack ? error.stack : String(error)`,
					`\t\t});`,
					`\t}`,
					`\tcomponentDidUpdate(prevProps, prevState) {`,
					`\t\tif (prevState.hasError && !this.state.hasError) {`,
					`\t\t\thideErrorOverlay();`,
					`\t\t}`,
					`\t}`,
					`\treset() {`,
					`\t\tthis.setState({ hasError: false });`,
					`\t}`,
					`\trender() {`,
					`\t\tif (this.state.hasError) return null;`,
					``,
					`\t\treturn this.props.children;`,
					`\t}`,
					`}\n`
				]
			: [
					`\n// Error Boundary: a render error must not empty the page.`,
					`class ErrorBoundary extends Component {`,
					`	constructor(props) {`,
					`		super(props);`,
					`		this.state = { hasError: false };`,
					`		window.__ERROR_BOUNDARY__ = this;`,
					`	}`,
					`	static getDerivedStateFromError() {`,
					`		return { hasError: true };`,
					`	}`,
					`	componentDidCatch(error) {`,
					`		console.error('[absolute] a render error replaced this page:', error);`,
					`	}`,
					`	reset() {`,
					`		this.setState({ hasError: false });`,
					`	}`,
					`	render() {`,
					`		if (!this.state.hasError) return this.props.children;`,
					``,
					`		return createElement(`,
					`			'div',`,
					`			{ 'data-absolute-error': 'react', role: 'alert' },`,
					`			createElement('h1', null, 'Something went wrong'),`,
					`			createElement(`,
					`				'p',`,
					`				null,`,
					`				'This page stopped working. Reloading may fix it.'`,
					`			),`,
					`			createElement(`,
					`				'button',`,
					`				{ onClick: () => window.location.reload(), type: 'button' },`,
					`				'Reload'`,
					`			)`,
					`		);`,
					`	}`,
					`}\n`
				];

		const indexSource = [
			...hmrPreamble,
			...reactImports,
			`import * as PageModule from '${importPath}';\n`,
			...errorBoundaryDef,
			`// Hydration with error handling and fallback`,
			`const isDev = ${isDev};`,
			`const componentPath = '${importPath}';\n`,
			`function resolvePageComponent(module, candidateNames) {`,
			`\tfor (const name of candidateNames) {`,
			`\t\tconst value = module[name];`,
			`\t\tif (typeof value === 'function' || (value && typeof value === 'object')) return value;`,
			`\t}`,
			`\tfor (const [name, value] of Object.entries(module)) {`,
			`\t\tif (!/^[A-Z]/.test(name)) continue;`,
			`\t\tif (typeof value === 'function' || (value && typeof value === 'object')) return value;`,
			`\t}`,
			`\tthrow new Error('React page module ' + componentPath + ' does not export a component. Expected default, ${pascalComponentName}, ${componentName}, or any PascalCase export.');`,
			`}`,
			`const PageComponent = resolvePageComponent(PageModule, ['default', '${pascalComponentName}', '${componentName}']);\n`,
			/* A file route's layouts, composed here exactly as the server
			 * composed them (`react/fileRoute.ts`): outermost first,
			 * folded from the right so the first one ends up outermost.
			 * If the two orders ever disagree the client rebuilds a
			 * different tree than the server sent, which React answers by
			 * discarding the server markup and rendering the whole root
			 * again — correct on screen, and the server render wasted. */
			...layoutPaths.map(
				(layoutPath, index) =>
					`import * as LayoutModule${index} from '${layoutPath}';`
			),
			...(layoutPaths.length > 0
				? [
						`const PageLayouts = [${layoutPaths
							.map(
								(_, index) =>
									`resolvePageComponent(LayoutModule${index}, ['default'])`
							)
							.join(', ')}];`,
						// A function rather than one composed component, so
						// the hot-update path can re-wrap the module it just
						// re-imported.
						`const PageLayoutsOrPage = (Component) => (props) => PageLayouts.reduceRight((node, Layout) => createElement(Layout, null, node), createElement(Component, props));`,
						`let RenderedPage = PageLayoutsOrPage(PageComponent);\n`
					]
				: [
						`const PageLayoutsOrPage = (Component) => Component;`,
						`let RenderedPage = PageComponent;\n`
					]),
			`function isHydrationError(error) {`,
			`\tif (!error) return false;`,
			`\tconst errorMessage = error instanceof Error ? error.message : String(error);`,
			`\tconst errorString = String(error);`,
			`\tconst fullMessage = errorMessage + ' ' + errorString;`,
			`\tconst hydrationKeywords = ['hydration', 'Hydration', 'mismatch', 'Mismatch', 'did not match', 'server rendered HTML', 'server HTML', 'client HTML', 'Hydration failed'];`,
			`\tconst isHydration = hydrationKeywords.some(keyword => fullMessage.includes(keyword));`,
			`\t`,
			`\t// Ignore whitespace-only mismatches in <head> - these are harmless formatting differences`,
			`\t// The error often shows: + <link...> vs - {"\\n            "} which is just formatting`,
			`\tif (isHydration) {`,
			`\t\t// Check if this is a head/link/stylesheet related mismatch`,
			`\t\tconst isHeadRelated = fullMessage.includes('<head') || fullMessage.includes('</head>') || fullMessage.includes('head>') || fullMessage.includes('<link') || fullMessage.includes('link>') || fullMessage.includes('stylesheet') || fullMessage.includes('fonts.googleapis') || fullMessage.includes('rel="stylesheet"');`,
			`\t\t`,
			`\t\t// Check if the mismatch involves only whitespace/newlines`,
			`\t\t// Pattern: looks for {"\\n"} or {"\\n            "} or similar whitespace-only content`,
			`\t\t// Also check for patterns like: - {"\\n            "} or + <link...>`,
			`\t\tconst hasWhitespacePattern = /\\{\\s*["']\\\\n[^"']*["']\\s*\\}/.test(fullMessage) || /\\{\\s*["'][\\\\n\\\\r\\\\s]+["']\\s*\\}/.test(fullMessage) || /-\\s*\\{\\s*["'][\\\\n\\\\r\\\\s]+["']\\s*\\}/.test(fullMessage);`,
			`\t\tconst isWhitespaceOnly = /^[\\s\\n\\r]*$/.test(errorString) || /^[\\s\\n\\r]*$/.test(errorMessage);`,
			`\t\tconst hasNewlinePattern = fullMessage.includes('\\\\n') || fullMessage.includes('\\\\r') || fullMessage.includes('\\n') || fullMessage.includes('\\r');`,
			`\t\t`,
			`\t\t// If it's head-related and involves whitespace/newlines, ignore it`,
			`\t\tif (isHeadRelated && (hasWhitespacePattern || isWhitespaceOnly || hasNewlinePattern)) {`,
			`\t\t\treturn false; // Don't treat whitespace-only head mismatches as errors`,
			`\t\t}`,
			`\t}`,
			`\treturn isHydration;`,
			`}\n`,
			`function logHydrationError(error, componentName) {`,
			// The hydration-error beacon references the HMR WebSocket. Emit it
			// only for development builds — in production the `if (!isDev)`
			// guard makes it dead code, but the `__HMR_WS__` string still ships
			// and trips the release audit's "no dev HMR client" check.
			...(isDev
				? [
						`\tif (!isDev) return;`,
						`\tif (window.__HMR_WS__ && window.__HMR_WS__.readyState === WebSocket.OPEN) {`,
						`\t\ttry {`,
						`\t\t\twindow.__HMR_WS__.send(JSON.stringify({`,
						`\t\t\t\ttype: 'hydration-error',`,
						`\t\t\t\tdata: {`,
						`\t\t\t\t\tcomponentName: '${componentName}',`,
						`\t\t\t\t\tcomponentPath: componentPath,`,
						`\t\t\t\t\terror: error instanceof Error ? error.message : String(error),`,
						`\t\t\t\t\ttimestamp: Date.now()`,
						`\t\t\t\t}`,
						`\t\t\t}));`,
						`\t\t} catch (err) {}`,
						`\t}`
					]
				: []),
			`}\n`,
			`// Track if we've already switched to client-only mode`,
			`let hasSwitchedToClientOnly = false;`,
			`let hydrationErrorDetected = false;\n`,
			`function handleHydrationFallback(error) {`,
			`\tif (hasSwitchedToClientOnly) return; // Already handled`,
			`\thasSwitchedToClientOnly = true;`,
			`\thydrationErrorDetected = true;\n`,
			`\tlogHydrationError(error, '${componentName}');\n`,
			`\t// Fallback: client-only render (no hydration)`,
			`\ttry {`,
			`\t\t// Unmount existing root if it exists`,
			`\t\tif (window.__REACT_ROOT__ && typeof window.__REACT_ROOT__.unmount === 'function') {`,
			`\t\t\ttry {`,
			`\t\t\twindow.__REACT_ROOT__.unmount();`,
			`\t\t\t} catch (e) {`,
			`\t\t\t\t// Ignore unmount errors`,
			`\t\t\t}`,
			`\t\t}\n`,
			`\t\t// Render into the same root container when falling back to client-only`,
			`\t\tconst root = createRoot(container);`,
			`\t\troot.render(createElement(ErrorBoundary, null, createElement(RenderedPage, mergedProps)));`,
			`\t\twindow.__REACT_ROOT__ = root;`,
			`\t\twindow.__HMR_CLIENT_ONLY_MODE__ = true;`,
			`\t} catch (fallbackError) {`,
			`\t\twindow.location.reload();`,
			`\t}`,
			`}\n`,
			`// HMR State Preservation: Check for preserved state and merge with initial props`,
			`// This allows state to be preserved across HMR updates without modifying component files`,
			`let preservedState = (typeof window !== 'undefined' && window.__HMR_PRESERVED_STATE__) ? window.__HMR_PRESERVED_STATE__ : {};\n`,
			`// Also check sessionStorage for state that survived a page reload (for React HMR)`,
			`if (typeof window !== 'undefined' && typeof sessionStorage !== 'undefined') {`,
			`\tconst hmrStateJson = sessionStorage.getItem('__REACT_HMR_STATE__');`,
			`\tif (hmrStateJson) {`,
			`\t\ttry {`,
			`\t\t\tconst hmrState = JSON.parse(hmrStateJson);`,
			`\t\t\tpreservedState = { ...preservedState, ...hmrState };`,
			`\t\t\tsessionStorage.removeItem('__REACT_HMR_STATE__');`,
			`\t\t} catch (e) {}`,
			`\t}`,
			`}\n`,
			`let mergedProps = { ...(window.__INITIAL_PROPS__ || {}), ...preservedState };`,
			`// Clear preserved state after using it (so it doesn't persist across multiple updates)`,
			`if (typeof window !== 'undefined') {`,
			`\twindow.__HMR_PRESERVED_STATE__ = undefined;`,
			`}\n`,
			`// Attempt hydration with error handling`,
			`const shouldClientRender = window.__ABSOLUTE_PAGE_RENDER_MODE__ === 'client';`,
			`// AbsoluteJS routes are document components. Mobile data-envelope renders`,
			`// must therefore use document too: mounting <html><head><body> inside #root`,
			`// makes React's document singletons corrupt the persistent native shell.`,
			`const container = typeof document !== 'undefined' ? document : null;`,
			`if (!container) {`,
			`\tthrow new Error('React root container not found: document is null');`,
			`}\n`,
			...(isDev
				? [
						`// Stock Bun cannot emit Fast Refresh registrations yet. Give the dev client`,
						`// a deterministic remount path that still imports only the changed module.`,
						`window.__ABS_REACT_REMOUNT__ = (nextModule) => {`,
						`\tconst NextPageComponent = resolvePageComponent(nextModule, ['default', '${pascalComponentName}', '${componentName}']);`,
						// Re-wrap after a hot update, or an edited page would
						// re-render without the layouts around it.
						`\tRenderedPage = PageLayoutsOrPage(NextPageComponent);`,
						`\tconst element = createElement(ErrorBoundary, null, createElement(RenderedPage, mergedProps));`,
						`\tif (window.__REACT_ROOT__) {`,
						`\t\twindow.__REACT_ROOT__.render(element);`,
						`\t\treturn;`,
						`\t}`,
						`\tconst nextRoot = createRoot(container);`,
						`\tnextRoot.render(element);`,
						`\twindow.__REACT_ROOT__ = nextRoot;`,
						`};\n`
					]
				: []),
			`// Guard: only hydrate on first load. During HMR re-imports, skip hydration`,
			`// so React Fast Refresh can swap components in-place and preserve state.`,
			`if (!window.__REACT_ROOT__) {`,
			`\tlet root;`,
			`\t// Mobile data envelopes and dirty HMR pages have no matching SSR markup.`,
			`\tif (window.__SSR_DIRTY__ || shouldClientRender) {`,
			`\t\troot = createRoot(container);`,
			`\t\troot.render(createElement(ErrorBoundary, null, createElement(RenderedPage, mergedProps)));`,
			`\t\twindow.__REACT_ROOT__ = root;`,
			`\t} else {`,
			`\tconst restoreTranslation = prepareBrowserTranslationHydration(container);`,
			`\ttry {`,
			`\t\t// Use onRecoverableError to catch hydration errors (React 19)`,
			`\t\tconst startHydration = () => {`,
			`\t\troot = hydrateRoot(`,
			`\t\t\tcontainer,`,
			`\t\t\tcreateElement(ErrorBoundary, null, createElement(RenderedPage, mergedProps)),`,
			`\t\t\t{`,
			`\t\t\t\t// A form posted without JavaScript: useActionState keeps its result (utils/reactFormState.ts).`,
			`\t\t\t\tformState: globalThis.__ABSOLUTE_REACT_FORM_STATE__ ?? null,`,
			`\t\t\t\tonRecoverableError: (error) => {`,
			`\t\t\t\t\t// Check if this is a hydration error (isHydrationError filters out whitespace-only head mismatches)`,
			`\t\t\t\t\tif (isDev && isHydrationError(error)) {`,
			`\t\t\t\t\t\t// Real hydration error - handle it`,
			`\t\t\t\t\t\thandleHydrationFallback(error);`,
			`\t\t\t\t\t} else {`,
			`\t\t\t\t\t\t// Not a hydration error, or it's a whitespace-only mismatch that was filtered out`,
			`\t\t\t\t\t\t// Check if it's a whitespace-only head mismatch using the same logic as isHydrationError`,
			`\t\t\t\t\t\tconst errorMessage = error instanceof Error ? error.message : String(error);`,
			`\t\t\t\t\t\tconst errorString = String(error);`,
			`\t\t\t\t\t\tconst fullMessage = errorMessage + ' ' + errorString;`,
			`\t\t\t\t\t\tconst hydrationKeywords = ['hydration', 'Hydration', 'mismatch', 'Mismatch', 'did not match', 'server rendered HTML', 'server HTML', 'client HTML', 'Hydration failed'];`,
			`\t\t\t\t\t\tconst isHydration = hydrationKeywords.some(keyword => fullMessage.includes(keyword));`,
			`\t\t\t\t\t\tif (isHydration) {`,
			`\t\t\t\t\t\t\t// Check if this is a head/link/stylesheet related mismatch`,
			`\t\t\t\t\t\t\tconst isHeadRelated = fullMessage.includes('<head') || fullMessage.includes('</head>') || fullMessage.includes('head>') || fullMessage.includes('<link') || fullMessage.includes('link>') || fullMessage.includes('stylesheet') || fullMessage.includes('fonts.googleapis') || fullMessage.includes('rel="stylesheet"');`,
			`\t\t\t\t\t\t\t// Check if the mismatch involves only whitespace/newlines`,
			`\t\t\t\t\t\t\tconst hasWhitespacePattern = /\\{\\s*["']\\\\n[^"']*["']\\s*\\}/.test(fullMessage) || /\\{\\s*["'][\\\\n\\\\r\\\\s]+["']\\s*\\}/.test(fullMessage) || /-\\s*\\{\\s*["'][\\\\n\\\\r\\\\s]+["']\\s*\\}/.test(fullMessage);`,
			`\t\t\t\t\t\t\tconst isWhitespaceOnly = /^[\\s\\n\\r]*$/.test(errorString) || /^[\\s\\n\\r]*$/.test(errorMessage);`,
			`\t\t\t\t\t\t\tconst hasNewlinePattern = fullMessage.includes('\\\\n') || fullMessage.includes('\\\\r') || fullMessage.includes('\\n') || fullMessage.includes('\\r');`,
			`\t\t\t\t\t\t\t// If it's head-related and involves whitespace/newlines, silently ignore it`,
			`\t\t\t\t\t\t\tif (isHeadRelated && (hasWhitespacePattern || isWhitespaceOnly || hasNewlinePattern)) {`,
			`\t\t\t\t\t\t\t\t// Already logged by isHydrationError, just return silently`,
			`\t\t\t\t\t\t\t\treturn;`,
			`\t\t\t\t\t\t\t}`,
			`\t\t\t\t\t\t}`,
			`\t\t\t\t\t\t// Log other recoverable errors`,
			`\t\t\t\t\t\tconsole.error('React recoverable error:', error);`,
			`\t\t\t\t\t}`,
			`\t\t\t\t}`,
			`\t\t\t}`,
			`\t\t);`,
			`\t\t};`,
			`\t\tif (restoreTranslation.hasTranslation) flushSync(startHydration);`,
			`\t\telse startHydration();`,
			`\t\trestoreTranslation();`,
			`\t\twindow.__REACT_ROOT__ = root;`,
			`\t} catch (error) {`,
			`\t\trestoreTranslation();`,
			`\t\t// Catch synchronous errors (shouldn't happen with hydrateRoot, but safety net)`,
			`\t\tif (isDev && isHydrationError(error)) {`,
			`\t\t\thandleHydrationFallback(error);`,
			`\t\t} else {`,
			`\t\t\tthrow error;`,
			`\t\t}`,
			`\t}`,
			`\t} // end else (normal hydration path)\n`,
			`\t// Also listen for hydration errors via console.error (React logs them there)`,
			`\tif (isDev) {`,
			`\t\tconst originalError = console.error;`,
			`\t\tconsole.error = function(...args) {`,
			`\t\t\tconst errorMessage = args.map(arg => {`,
			`\t\t\t\tif (arg instanceof Error) return arg.message;`,
			`\t\t\t\treturn String(arg);`,
			`\t\t\t}).join(' ');`,
			`\t\t\t`,
			`\t\t\t// Check if this is a hydration error`,
			`\t\t\tif (isHydrationError({ message: errorMessage }) && !hydrationErrorDetected) {`,
			`\t\t\t\thydrationErrorDetected = true;`,
			`\t\t\t\t// Create a synthetic error for fallback`,
			`\t\t\t\tconst syntheticError = new Error(errorMessage);`,
			`\t\t\t\t// Use setTimeout to ensure this happens after React's error handling`,
			`\t\t\t\tsetTimeout(() => {`,
			`\t\t\t\t\thandleHydrationFallback(syntheticError);`,
			`\t\t\t\t}, 0);`,
			`\t\t\t}`,
			`\t\t\t`,
			`\t\t\t// Call original console.error`,
			`\t\t\toriginalError.apply(console, args);`,
			`\t\t};`,
			`\t}`,
			`}`,
			`// Islands on this page wait for the page's root (client/islandRuntime.ts):`,
			`// a React root created on an island first claims the document's event`,
			`// listening marker, and the page root created after it gets no events.`,
			`if (window.__REACT_ROOT__) window.dispatchEvent(new Event('${REACT_PAGE_ROOT_EVENT}'));`,
			`if (typeof window !== 'undefined') {`,
			`\twindow.__ABSOLUTE_PAGE_READY__ = Promise.resolve();`,
			`\twindow.__ABSOLUTE_PAGE_DISPOSE__ = function() {`,
			`\t\tif (window.__REACT_ROOT__ && typeof window.__REACT_ROOT__.unmount === 'function') {`,
			`\t\t\twindow.__REACT_ROOT__.unmount();`,
			`\t\t}`,
			`\t\twindow.__REACT_ROOT__ = null;`,
			`\t\twindow.__ABSOLUTE_PAGE_UPDATE__ = undefined;`,
			`\t};`,
			// New props for the page that is already mounted
			// (client/refreshInPlace.ts). The same root and the same
			// component, so React keeps every piece of state the page
			// holds and only what the props changed is re-rendered.
			`\twindow.__ABSOLUTE_PAGE_UPDATE__ = function(nextProps) {`,
			`\t\tif (!window.__REACT_ROOT__) return false;`,
			`\t\tmergedProps = nextProps;`,
			`\t\twindow.__INITIAL_PROPS__ = nextProps;`,
			`\t\twindow.__REACT_ROOT__.render(createElement(ErrorBoundary, null, createElement(RenderedPage, nextProps)));`,
			`\t\treturn true;`,
			`\t};`,
			// Which page this is, for a refresh to check the data is for it.
			`\twindow.__ABSOLUTE_PAGE_UPDATE__.index = import.meta.url;`,
			`}`,
			...(isDev
				? [
						`\n// Pre-warm: import the page module from the module server`,
						`// immediately so the browser caches all /@src/ URLs.`,
						`import('/@src/${relative(process.cwd(), page.source).replace(/\\/g, '/')}').catch(() => {});`
					]
				: [])
		].join('\n');
		/* `navigation: true` installs the cross-framework layer from here
		 * rather than from every page component. Appended last so the
		 * import hoists and the call runs after this index registered its
		 * teardown hook — see build/navigationAutoEnable.ts. */
		const content = withNavigationAutoEnable(indexSource);

		const indexPath = join(reactIndexesDirectory, `${componentName}.tsx`);
		const hasher = new Bun.CryptoHasher('md5');
		hasher.update(content);
		const contentHash = hasher.digest('hex');

		if (
			indexContentCache.get(indexPath) === contentHash &&
			existsSync(indexPath)
		) {
			return;
		}

		indexContentCache.set(indexPath, contentHash);
		await writeFile(indexPath, content);
	});
	await Promise.all(promises);

	// Generate a dummy entry that imports React so code splitting extracts
	// React into a shared chunk. This lets HMR re-import component entries
	// without creating a duplicate React instance.
	// IMPORTANT: reactRefreshSetup MUST be imported BEFORE react so that
	// injectIntoGlobalHook patches window.__REACT_DEVTOOLS_GLOBAL_HOOK__
	// before React initializes and checks it. Without this, the Refresh
	// Runtime can't reach React's reconciler and performReactRefresh()
	// silently does nothing.
	if (!isDev) {
		return;
	}

	const refreshPath = join(reactIndexesDirectory, '_refresh.tsx');

	if (!existsSync(refreshPath)) {
		await writeFile(
			refreshPath,
			`import '${refreshSetupPath}';\nimport 'react';\nimport 'react-dom/client';\n`
		);
	}
};
