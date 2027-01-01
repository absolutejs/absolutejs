import { resolveBrowserBuildMode } from '../build/resolveBuildMode';
import { clientModuleUpdates } from './clientModuleHmr';
import { changeNeedsRestart } from './restartScope';
import { readCodeFrame } from './codeFrame';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve as resolvePath,
	sep
} from 'node:path';
import {
	getFrameworkGeneratedDir,
	type GeneratedFramework
} from '../utils/generatedDir';
import { build } from '../core/build';
import type { BuildConfig, DevPageEntry } from '../../types/build';
import { forgetBuildErrorsFor } from './buildErrorMemory';
import { isTestFile } from './testFiles';
import { updateLazyPageRegistry } from './lazyPages';
import { scanEntryPoints } from '../build/scanEntryPoints';
import {
	loadIslandRegistryBuildInfo,
	resolveIslandSourceFile
} from '../build/islandEntries';
import {
	getCurrentPageIslandMetadata,
	loadPageIslandMetadata,
	setCurrentPageIslandMetadata
} from '../islands/pageMetadata';
import {
	getIslandManifestKey,
	getIslandStyleManifestKey
} from '../core/islandManifest';
import { bumpIslandServerGeneration } from '../core/islandServerGeneration';
import {
	logCssUpdate,
	logHmrUpdate,
	logInfo,
	logScriptUpdate,
	logWarn
} from '../utils/logger';
import { incrementSourceFileVersions, type HMRState } from './clientManager';
import { getAffectedFiles } from './dependencyGraph';
import { DEFAULT_DEBOUNCE_MS, REBUILD_BATCH_DELAY_MS } from '../constants';
import {
	computeFileHash,
	hasFileChanged,
	predatesProcess
} from './fileHashTracker';
import { isScriptModule, reimportableFiles } from './reimportable';
import {
	directImporters,
	findNearestComponent,
	getTransformed,
	invalidate as invalidateTransformCache
} from './transformCache';

// Eagerly resolve the moduleServer import at load time so the first
// HMR update doesn't pay the dynamic-import cost. By the time this
// module is imported, prepare.ts has already loaded moduleServer, so
// this resolves from Bun's module cache instantly.
const moduleServerPromise = import('../dev/moduleServer');
const getModuleServer = () => moduleServerPromise;

/* Drop every SSR-side CSS memo (per-page sibling CSS + SPA side manifests +
 * SPA child CSS). Called after any rebuild that rewrites page bundles —
 * these caches are correct in prod (immutable hashed artifacts) but pin
 * boot-time or mid-rebuild content in dev. Used by the vue/svelte/angular
 * bundle paths and the full rebuild. */
const clearDevSsrCssCaches = () => {
	clearSpaRouteCssCaches();
	clearSiblingCssCache();
};
import {
	createModuleUpdates,
	groupModuleUpdatesByFramework,
	type ModuleUpdate
} from './moduleMapper';
import {
	incrementModuleVersions,
	serializeModuleVersions
} from './moduleVersionTracker';
import { sendTelemetryEvent } from '../cli/telemetryEvent';
import { cleanStaleAssets, populateAssetStore } from './assetStore';
import { writeSpaSideManifests } from '../build/spaSideManifests';
import { clearSpaRouteCssCaches } from '../utils/spaRouteCss';
import { clearSiblingCssCache } from '../utils/inlinePageCss';
import { detectFramework } from './pathUtils';
import { readSpaRouteChanges, type SpaRouteChange } from './spaRouteRefresh';
import { resolveOwningComponents as resolveOwningComponentsSync } from './angular/resolveOwningComponents';
import { toKebab, toPascal } from '../utils/stringModifiers';
import { normalizePath } from '../utils/normalizePath';
import type { ResolvedBuildPaths } from './configResolver';
import { broadcastToClients } from './webSocket';
import {
	createStyleTransformConfig,
	createStylePreprocessorPlugin,
	findStyleEntriesImporting,
	getStyleBaseName,
	isStylePath
} from '../build/stylePreprocessor';
import { isTailwindCandidate } from '../build/compileTailwind';
import { incrementalTailwindBuild } from '../build/tailwindCompiler';

const runSequentially = <Item>(
	items: Item[],
	action: (item: Item) => Promise<void>
) =>
	items.reduce(
		(chain, item) => chain.then(() => action(item)),
		Promise.resolve()
	);

const getStyleTransformConfig = (config: BuildConfig) =>
	createStyleTransformConfig(config.stylePreprocessors, config.postcss, {
		autoprefixer: config.autoprefixer,
		browsers: config.browsers
	});

/* When a fast path handles a file change, the full build doesn't run, so
   Tailwind never gets a chance to rescan source files. If the changed file
   is something Tailwind would scan (.tsx/.svelte/.vue/.html/etc.), we rerun
   Tailwind here and broadcast a CSS reload so newly-referenced utility
   classes actually appear in the emitted CSS. Without this the markup ends
   up referencing classes that have no rules behind them until the next
   full restart.

   Uses the persistent in-memory Tailwind compiler — instantiated once and
   reused — so HMR ticks pay only the candidate-scan + serialize cost, not
   the bundler-init + compiler-init cost of a fresh `bun.build`. The result
   is content-hashed so we suppress the CSS-reload broadcast when the
   emitted output didn't actually change (an edit that doesn't add or
   remove any utility classes shouldn't refetch every stylesheet). */
const recompileTailwindForFastPath = async (
	state: HMRState,
	config: BuildConfig,
	files: string[]
) => {
	if (!config.tailwind) return;
	if (!files.some(isTailwindCandidate)) return;

	const startedAt = performance.now();
	try {
		const { computeFrameworkTailwindSources } =
			await import('../build/compileTailwind');
		const { cssChanged } = await incrementalTailwindBuild(
			config.tailwind,
			state.resolvedPaths.buildDir,
			files,
			getStyleTransformConfig(config),
			computeFrameworkTailwindSources(config)
		);
		if (!cssChanged) return;

		// `incrementalTailwindBuild` wrote the new CSS to disk, but the
		// dev server's in-memory `assetStore` still has the OLD bytes
		// keyed by the tailwind output URL. Without refreshing it, the
		// browser's `<link>` reload (triggered by the `style-update`
		// broadcast below) refetches the same URL and gets the stale
		// bytes from the asset store — and the new utility classes
		// silently never apply.
		try {
			const outputPath = resolvePath(
				state.resolvedPaths.buildDir,
				config.tailwind.output
			);
			const bytes = await Bun.file(outputPath).bytes();
			const webPath = `/${config.tailwind.output.replace(/^\/+/, '')}`;
			state.assetStore.set(webPath, bytes);
		} catch {
			// Best-effort. If the disk read fails the next full
			// rebuild will repopulate via `populateAssetStore`.
		}

		broadcastToClients(state, {
			data: {
				cause: files.filter(isTailwindCandidate),
				framework: 'tailwind',
				manifest: state.manifest,
				serverDuration: Math.round(performance.now() - startedAt)
			},
			message: 'Tailwind utilities recompiled',
			type: 'style-update'
		});
	} catch (err) {
		console.error(
			'[hmr] tailwind live update failed:',
			err instanceof Error ? err.message : err
		);
		sendTelemetryEvent('hmr:error', {
			framework: 'tailwind',
			message: err instanceof Error ? err.message : String(err)
		});
	}
};

type BuildLog = {
	level?: string;
	message: string | { text: string };
	position?: {
		file?: string;
		line?: number;
		column?: number;
		lineText?: string;
	};
};

const parseErrorLocationFromMessage = (msg: string) => {
	const pathLineCol = msg.match(/^([^\s:]+):(\d+)(?::(\d+))?/);
	if (pathLineCol) {
		const [, file, lineStr, colStr] = pathLineCol;

		return {
			column: colStr ? parseInt(colStr, 10) : undefined,
			file,
			line: lineStr ? parseInt(lineStr, 10) : undefined
		};
	}
	const atMatch = msg.match(
		/(?:at|in)\s+([^(:\s]+)(?:\s*\([^)]*line\s*(\d+)[^)]*col(?:umn)?\s*(\d+)[^)]*\)|:(\d+):(\d+)?)/i
	);
	if (atMatch) {
		const [, file, line1, col1, line2, col2] = atMatch;

		let parsedCol: number | undefined;
		if (col1) parsedCol = parseInt(col1, 10);
		else if (col2) parsedCol = parseInt(col2, 10);

		let parsedLine: number | undefined;
		if (line1) parsedLine = parseInt(line1, 10);
		else if (line2) parsedLine = parseInt(line2, 10);

		return {
			column: parsedCol,
			file: file?.trim(),
			line: parsedLine
		};
	}
	const parenMatch = msg.match(
		/([^\s(]+)\s*\([^)]*line\s*(\d+)[^)]*col(?:umn)?\s*(\d+)/i
	);
	if (parenMatch) {
		const [, file, lineStr, colStr] = parenMatch;

		return {
			column: colStr ? parseInt(colStr, 10) : undefined,
			file: file ?? undefined,
			line: lineStr ? parseInt(lineStr, 10) : undefined
		};
	}

	return {};
};

const extractBuildErrorDetails = (
	error: unknown,
	affectedFrameworks: string[],
	resolvedPaths?: ResolvedBuildPaths
) => {
	const errorObj = error && typeof error === 'object' ? error : undefined;
	const rawLogs =
		errorObj && 'logs' in errorObj && Array.isArray(errorObj.logs)
			? errorObj.logs
			: undefined;
	const logs: BuildLog[] | undefined =
		rawLogs ??
		(error instanceof AggregateError && error.errors?.length
			? error.errors
			: undefined);
	if (logs && Array.isArray(logs) && logs.length > 0) {
		const errLog = logs.find((l) => l.level === 'error') ?? logs[0];
		const pos = errLog?.position;
		const file = pos?.file;
		const line = pos?.line;
		const column = pos?.column;
		const lineText = pos?.lineText;
		const framework =
			file && resolvedPaths
				? detectFramework(file, resolvedPaths)
				: (affectedFrameworks[0] ?? 'unknown');

		return {
			column,
			file,
			framework:
				framework !== 'ignored' ? framework : affectedFrameworks[0],
			line,
			lineText
		};
	}
	const msg = error instanceof Error ? error.message : String(error);
	const parsed = parseErrorLocationFromMessage(msg);
	let [detectedFw] = affectedFrameworks;
	if (parsed.file && resolvedPaths) {
		const detected = detectFramework(parsed.file, resolvedPaths);
		detectedFw = detected !== 'ignored' ? detected : affectedFrameworks[0];
	}

	return { ...parsed, framework: detectedFw };
};

/* Every path that reports a build failure to the browser goes through
 * here, so the code frame is read in one place rather than at each of the
 * four broadcast sites.
 *
 * It has to happen on this side: the overlay cannot read the filesystem,
 * and Bun's `BuildMessage.position` carries only the single offending
 * line — which is often the least informative line in the file, with no
 * number to count from. */
const broadcastRebuildError = (
	state: HMRState,
	message: { data: Record<string, unknown>; type: string } & Record<
		string,
		unknown
	>
) => {
	const { column, file, line } = message.data;
	const frame =
		typeof file === 'string' && typeof line === 'number'
			? readCodeFrame(file, {
					column: typeof column === 'number' ? column : undefined,
					line
				})
			: null;
	broadcastToClients(
		state,
		frame === null
			? message
			: { ...message, data: { ...message.data, codeFrame: frame } }
	);
};

const isValidDeletedAffectedFile = (
	affectedFile: string,
	deletedPathResolved: string,
	processedFiles: Set<string>
) =>
	affectedFile !== deletedPathResolved &&
	!processedFiles.has(affectedFile) &&
	existsSync(affectedFile);

// Map a deleted framework source file to its compiled output under
// `.absolutejs/generated/<framework>/` and remove the artifacts. Without
// this, deleting an angular component (or react/vue/svelte source)
// leaves an orphan compiled file forever — harmless at runtime but it
// accumulates and can re-surface confusing behavior if a same-named
// file is later created (the compiler may use the stale output before
// the new compile finishes).
const FRAMEWORK_DIR_KEYS_FOR_CLEANUP: Array<{
	configKey: keyof Pick<
		BuildConfig,
		| 'reactDirectory'
		| 'svelteDirectory'
		| 'vueDirectory'
		| 'emberDirectory'
		| 'angularDirectory'
	>;
	framework: GeneratedFramework;
}> = [
	{ configKey: 'reactDirectory', framework: 'react' },
	{ configKey: 'svelteDirectory', framework: 'svelte' },
	{ configKey: 'vueDirectory', framework: 'vue' },
	{ configKey: 'emberDirectory', framework: 'ember' },
	{ configKey: 'angularDirectory', framework: 'angular' }
];

const removeStaleGenerated = (state: HMRState, deletedFile: string) => {
	const { config } = state;
	const cwd = process.cwd();
	const absDeleted = resolvePath(deletedFile).replace(/\\/g, '/');
	for (const { configKey, framework } of FRAMEWORK_DIR_KEYS_FOR_CLEANUP) {
		const dir = config[configKey];
		if (!dir) continue;
		const absDir = resolvePath(cwd, dir).replace(/\\/g, '/');
		if (!absDeleted.startsWith(`${absDir}/`)) continue;
		const rel = absDeleted.slice(absDir.length + 1);
		// Source extensions get rewritten to `.js` in the generated dir.
		// Cover the common ones; non-source files (templates, css) we
		// leave alone — those aren't compiled to a generated twin.
		const ext = rel.match(/\.(ts|tsx|jsx|svelte|vue|mjs|cjs)$/);
		if (!ext) return;
		const relJs = `${rel.slice(0, -ext[0].length)}.js`;
		const generatedDir = getFrameworkGeneratedDir(framework, cwd);
		for (const candidate of [
			join(generatedDir, relJs),
			`${join(generatedDir, relJs)}.map`
		]) {
			try {
				rmSync(candidate, { force: true });
			} catch {
				/* best effort */
			}
		}

		return;
	}
};

const collectDeletedFileAffected = (
	state: HMRState,
	filePathInSet: string,
	processedFiles: Set<string>,
	validFiles: string[]
) => {
	state.fileHashes.delete(filePathInSet);
	removeStaleGenerated(state, filePathInSet);
	try {
		const affectedFiles = getAffectedFiles(
			state.dependencyGraph,
			filePathInSet
		);
		const deletedPathResolved = resolvePath(filePathInSet);
		affectedFiles.forEach((affectedFile) => {
			if (
				isValidDeletedAffectedFile(
					affectedFile,
					deletedPathResolved,
					processedFiles
				)
			) {
				validFiles.push(affectedFile);
				processedFiles.add(affectedFile);
			}
		});
	} catch {
		/* ignored */
	}
};

const incrementDependentVersions = (
	state: HMRState,
	normalizedFilePath: string
) => {
	try {
		const dependents =
			state.dependencyGraph.dependents.get(normalizedFilePath);
		if (!dependents || dependents.size === 0) {
			return;
		}
		const dependentFiles = Array.from(dependents).filter((file) =>
			existsSync(file)
		);
		if (dependentFiles.length === 0) {
			return;
		}
		incrementSourceFileVersions(state, dependentFiles);
	} catch {
		/* ignored */
	}
};

const addUnprocessedFile = (
	normalizedFilePath: string,
	processedFiles: Set<string>,
	validFiles: string[]
) => {
	if (processedFiles.has(normalizedFilePath)) {
		return;
	}

	validFiles.push(normalizedFilePath);
	processedFiles.add(normalizedFilePath);
};

const collectChangedFileAffected = (
	state: HMRState,
	normalizedFilePath: string,
	processedFiles: Set<string>,
	validFiles: string[]
) => {
	try {
		const affectedFiles = getAffectedFiles(
			state.dependencyGraph,
			normalizedFilePath
		);
		affectedFiles.forEach((affectedFile) => {
			if (
				!processedFiles.has(affectedFile) &&
				affectedFile !== normalizedFilePath &&
				existsSync(affectedFile)
			) {
				validFiles.push(affectedFile);
				processedFiles.add(affectedFile);
			}
		});
	} catch {
		addUnprocessedFile(normalizedFilePath, processedFiles, validFiles);
	}
};

const processChangedFile = (
	state: HMRState,
	filePathInSet: string,
	processedFiles: Set<string>,
	validFiles: string[]
) => {
	const fileHash = computeFileHash(filePathInSet);
	const storedHash = state.fileHashes.get(filePathInSet);

	if (storedHash !== undefined && storedHash === fileHash) {
		return;
	}

	const normalizedFilePath = resolvePath(filePathInSet);

	if (!processedFiles.has(normalizedFilePath)) {
		validFiles.push(normalizedFilePath);
		processedFiles.add(normalizedFilePath);
	}

	state.fileHashes.set(normalizedFilePath, fileHash);
	incrementSourceFileVersions(state, [normalizedFilePath]);
	incrementDependentVersions(state, normalizedFilePath);
	collectChangedFileAffected(
		state,
		normalizedFilePath,
		processedFiles,
		validFiles
	);
};

const processFilePathSet = (
	state: HMRState,
	filePathSet: Set<string>,
	processedFiles: Set<string>,
	validFiles: string[]
) => {
	filePathSet.forEach((filePathInSet) => {
		if (!existsSync(filePathInSet)) {
			collectDeletedFileAffected(
				state,
				filePathInSet,
				processedFiles,
				validFiles
			);

			return;
		}
		processChangedFile(state, filePathInSet, processedFiles, validFiles);
	});
};

const detectFrameworkForValidFiles = (
	validFiles: string[],
	state: HMRState
) => {
	const [firstFile] = validFiles;
	if (!firstFile) {
		return undefined;
	}

	return detectFramework(firstFile, state.resolvedPaths);
};

const buildFilesToProcess = (state: HMRState) => {
	const filesToProcess: Map<string, string[]> = new Map();

	const uniqueFilesByFramework = new Map<string, Set<string>>();
	state.fileChangeQueue.forEach((filePaths, fwKey) => {
		uniqueFilesByFramework.set(fwKey, new Set(filePaths));
	});

	uniqueFilesByFramework.forEach((filePathSet, queuedFramework) => {
		const validFiles: string[] = [];
		const processedFiles = new Set<string>();

		processFilePathSet(state, filePathSet, processedFiles, validFiles);

		if (validFiles.length === 0) {
			return;
		}

		const detectedFramework = detectFrameworkForValidFiles(
			validFiles,
			state
		);
		// A file queued under a framework its path does not show (an
		// Angular island's `.ts` outside every framework directory) keeps
		// that framework: a rebuild reported as `unknown` reloads the page.
		const framework =
			detectedFramework === 'unknown' && queuedFramework !== 'unknown'
				? queuedFramework
				: detectedFramework;
		if (framework) {
			filesToProcess.set(framework, validFiles);
		}
	});

	return filesToProcess;
};

const STABILITY_CHECK_ROUNDS = 5;
const STABILITY_CHECK_DELAY_MS = 10;

const isFileStable = async (file: string) => {
	const hash1 = computeFileHash(file);
	await Bun.sleep(STABILITY_CHECK_DELAY_MS);
	const hash2 = computeFileHash(file);

	return hash1 === hash2;
};

const collectAllQueuedFiles = (fileChangeQueue: Map<string, string[]>) => {
	const allFiles: string[] = [];
	for (const files of fileChangeQueue.values()) {
		allFiles.push(...files);
	}

	return allFiles;
};

const areAllQueuedFilesStable = async (
	fileChangeQueue: Map<string, string[]>
) => {
	const allFiles = collectAllQueuedFiles(fileChangeQueue);
	const checkFile = async (files: string[]) => {
		const [file, ...remaining] = files;
		if (!file) {
			return true;
		}

		const stable = await isFileStable(file);
		if (!stable) {
			return false;
		}

		return checkFile(remaining);
	};

	return checkFile(allFiles);
};

const waitForStableWrites = async (state: HMRState) => {
	const waitRound = async (round: number) => {
		if (round >= STABILITY_CHECK_ROUNDS) {
			return;
		}

		const stable = await areAllQueuedFilesStable(state.fileChangeQueue);
		if (stable) {
			return;
		}

		await waitRound(round + 1);
	};

	await waitRound(0);
};

const enqueueImporter = (state: HMRState, importer: string) => {
	const importerFramework = detectFramework(importer, state.resolvedPaths);
	if (importerFramework === 'ignored') return;
	if (!state.fileChangeQueue.has(importerFramework)) {
		state.fileChangeQueue.set(importerFramework, []);
	}
	const importerQueue = state.fileChangeQueue.get(importerFramework);
	if (importerQueue && !importerQueue.includes(importer)) {
		importerQueue.push(importer);
	}
};

const enqueueStyleImporters = (state: HMRState, changedStylePath: string) => {
	for (const importer of findStyleEntriesImporting(changedStylePath)) {
		enqueueImporter(state, importer);
	}
	// Walk the style-dependency chain to find every Angular
	// component .ts whose `styleUrl` resource transitively `@use`s
	// the changed partial. For each such component, also queue the
	// owning `.component.ts` file so the angular dispatcher's
	// `tryFastHmr` path picks it up and re-emits the inlined
	// `ɵcmp.styles[]` content. Without this, a shared
	// `_tokens.scss` / `_variables.scss` edit propagates the
	// re-compiled CSS for the styles framework's `<link>` tag swap,
	// but Angular component-scoped styles (rendered as inline
	// `<style>` tags via encapsulation) keep the old SCSS-resolved
	// values until full reload.
	enqueueAngularOwningComponentForStyle(state, changedStylePath);
};

const enqueueAngularOwningComponentForStyle = (
	state: HMRState,
	changedStylePath: string
) => {
	const { angularDir } = state.resolvedPaths;
	if (!angularDir) return;
	const visited = new Set<string>();
	const stack = [
		changedStylePath,
		...findStyleEntriesImporting(changedStylePath)
	];
	while (stack.length > 0) {
		const stylePath = stack.pop();
		if (!stylePath || visited.has(stylePath)) continue;
		visited.add(stylePath);
		// Add transitive importers — `_a.scss` → `_b.scss` →
		// `c.component.scss` → `c.component.ts`.
		for (const upstream of findStyleEntriesImporting(stylePath)) {
			if (!visited.has(upstream)) stack.push(upstream);
		}
		// For each visited style file, see if it's a styleUrl of an
		// Angular component — if so, queue the owning component .ts
		// under the angular framework so handleAngularFastPath sees
		// it.
		try {
			const owners = resolveOwningComponentsSync({
				changedFilePath: stylePath,
				userAngularRoot: angularDir
			});
			for (const owner of owners) {
				enqueueImporter(state, owner.componentFilePath);
			}
		} catch {
			// Best-effort; fall through to the regular styles path.
		}
	}
};

/* Drain the accumulated `fileChangeQueue` into a rebuild: wait for writes to
 * stabilize, record content hashes + bump module versions + expand to
 * transitively-affected files (`buildFilesToProcess`), then trigger the
 * rebuild. Shared by the watcher debounce AND the post-rebuild drain so both
 * paths do identical bookkeeping — the post-rebuild drain used to bypass it,
 * which silently lost edits made while a rebuild was in flight: no hash was
 * recorded and no dependency expansion ran, so a changed component that isn't
 * itself a page entry rebuilt nothing and the dev server kept serving the
 * stale bundle until the next edit of that file or a restart. */
const drainQueueAndRebuild = async (
	state: HMRState,
	config: BuildConfig,
	onRebuildComplete: (result: {
		manifest: Record<string, string>;
		hmrState: HMRState;
	}) => void
) => {
	// Wait for file writes to stabilize. Editors using atomic writes
	// (write .tmp → rename) can trigger the watcher before the rename
	// completes. Read the file twice with a gap — if hashes match,
	// the write is stable.
	await waitForStableWrites(state);

	// A rebuild may have started while we debounced/stabilized. Leave the
	// queue UNTOUCHED and bail: consuming it here would stamp fresh content
	// hashes and then `triggerRebuild` would drop the whole batch (its
	// isRebuilding guard), losing the edits permanently — later watcher
	// events for the same content are filtered out by the unchanged-hash
	// check. The running rebuild's `finally` re-schedules this drain.
	if (state.isRebuilding) {
		return;
	}

	// Capture the user's actual edits — the file paths in
	// `fileChangeQueue` BEFORE the dependency graph expands them with
	// transitive dependents. The Angular HMR classifier needs the
	// pristine set so it can pick the right fast path (a CSS edit
	// shouldn't classify as a class-component reboot just because
	// the graph also flagged the sibling .component.ts as affected).
	const userEditedFiles = new Set<string>();
	state.fileChangeQueue.forEach((filePaths) => {
		for (const filePath of filePaths) {
			userEditedFiles.add(resolvePath(filePath));
		}
	});
	state.lastUserEditedFiles = userEditedFiles;

	const filesToProcess = buildFilesToProcess(state);
	state.fileChangeQueue.clear();

	if (filesToProcess.size === 0) {
		return;
	}

	const affectedFrameworks = Array.from(filesToProcess.keys());

	affectedFrameworks.forEach((frameworkKey) => {
		state.rebuildQueue.add(frameworkKey);
	});

	const filesToRebuild: string[] = [];
	filesToProcess.forEach((filePaths) => {
		filesToRebuild.push(...filePaths);
	});

	void triggerRebuild(state, config, onRebuildComplete, filesToRebuild);
};

export const queueFileChange = async (
	state: HMRState,
	filePath: string,
	config: BuildConfig,
	onRebuildComplete: (result: {
		manifest: Record<string, string>;
		hmrState: HMRState;
	}) => void
) => {
	// The dedicated serverEntryWatcher owns Bun.main and swaps the live
	// Bun.serve handler in place. Sending the same edit through the generic
	// framework queue concurrently emits a restart marker and can race Bun's
	// entry import with bundle work.
	const serverEntry = process.env.ABSOLUTE_SERVER_ENTRY ?? Bun.main;
	if (serverEntry && resolvePath(filePath) === resolvePath(serverEntry))
		return;

	const framework = detectFramework(filePath, state.resolvedPaths);

	if (framework === 'ignored') {
		return;
	}

	// Test files (`*.spec.ts`, `*.test.ts`, `*.spec.tsx`,
	// `*.test.tsx`, etc.) aren't part of the running app and
	// shouldn't trigger HMR. Without this guard, editing a spec
	// fires a full Tier 1b rebootstrap (caveat-K's non-decorated-
	// angular-file path matches `.ts` under `angularDir`),
	// destroying the running app's state for no reason. Skip
	// outright — `bun test` watches these separately.
	if (isTestFile(filePath)) {
		return;
	}

	const currentHash = computeFileHash(filePath);
	if (predatesProcess(filePath, state.fileHashes)) {
		state.fileHashes.set(normalizePath(filePath), currentHash);

		return;
	}

	// React pages and components are imported by the server for SSR, not
	// through a build. Update the server's copy in place while the client
	// gets its React update, so the next request renders the edit. This runs
	// before the hash check: the debounced client rebuild records the hash
	// of whatever is on disk when it runs, so a second save landing before
	// that rebuild reads as already seen here, and the server kept the first
	// save's version until the next edit. The hot runtime skips a source it
	// already applied, so the repeated events of one save cost a file read.
	// A React `.mdx` page or component the server has imported: its
	// importers re-run, importing the new content (the MDX plugin names it
	// in the module's path), and the browser reloads once they have. With
	// an importer the hot runtime does not manage, the server restarts.
	if (
		framework === 'react' &&
		filePath.endsWith('.mdx') &&
		hasFileChanged(filePath, currentHash, state.fileHashes) &&
		changeNeedsRestart(resolvePath(filePath))
	) {
		const mdxFile = resolvePath(filePath);
		// One save arrives as several watcher events: one swap per content.
		const known = swappedMdx.get(mdxFile);
		const swap =
			known?.hash === currentHash
				? known.swap
				: applyImportedEdit(mdxFile);
		swappedMdx.set(mdxFile, { hash: currentHash, swap });
		pendingMdxSwaps.set(mdxFile, swap);
		const outcome = await swap;
		if (outcome !== 'applied' && outcome !== 'failed') {
			state.fileHashes.set(normalizePath(filePath), currentHash);
			console.log(`[abs:restart] ${mdxFile}`);

			return;
		}
	}

	if (framework === 'react' && globalThis.__absoluteBackendHmr === true)
		void applyBackendEdit(resolvePath(filePath)).catch((error: unknown) =>
			console.error('[hmr] server update for a React file failed:', error)
		);

	if (!hasFileChanged(filePath, currentHash, state.fileHashes)) {
		return;
	}
	// One save usually arrives as several watcher events. Files outside every
	// framework are handled right here (no debounced rebuild records their
	// hash), so claim this content before the first await: otherwise each
	// event passes the check above and logs "hmr update" for the same save.
	if (framework === 'unknown')
		state.fileHashes.set(normalizePath(filePath), currentHash);

	// `public/` and `assets/` directory edits: copy the file into
	// `buildDir`, refresh the asset store with the new bytes, and
	// broadcast a `style-update` so any `<link>` / `<img>` referencing
	// it gets a `?t=now` URL bust. Without this, the watcher logged
	// the edit but the dev server kept serving the stale copy from
	// the asset store (populated only at startup) — same shape as
	// the tailwind-asset-store caveat. These assets aren't bundled
	// or transformed, so we just mirror the file 1:1 to `buildDir`.
	//
	// `public/` mirrors to the build root (`build/<file>`).
	// `assets/` mirrors to `build/assets/<file>` so URLs like
	// `/assets/icons/foo.svg` keep resolving.
	const { publicDir } = state.resolvedPaths;
	const { assetsDir } = state.resolvedPaths;
	const handleStaticMirror = async (sourceDir: string, urlPrefix: string) => {
		const startedAt = performance.now();
		const absSource = resolvePath(filePath);
		const normalizedSource = absSource.replace(/\\/g, '/');
		const normalizedDir = sourceDir.replace(/\\/g, '/');
		if (!normalizedSource.startsWith(`${normalizedDir}/`)) return false;
		try {
			const relFromDir = normalizedSource.slice(normalizedDir.length + 1);
			const { buildDir } = state.resolvedPaths;
			const destPath = resolvePath(
				buildDir,
				urlPrefix ? `${urlPrefix}/${relFromDir}` : relFromDir
			);
			const { mkdir, copyFile, readFile } =
				await import('node:fs/promises');
			await mkdir(dirname(destPath), { recursive: true });
			await copyFile(absSource, destPath);
			const bytes = await readFile(destPath);
			const webPath = urlPrefix
				? `/${urlPrefix}/${relFromDir}`
				: `/${relFromDir}`;
			state.assetStore.set(webPath, new Uint8Array(bytes));
			state.fileHashes.set(absSource, currentHash);
			logHmrUpdate(relative(process.cwd(), filePath));
			broadcastToClients(state, {
				data: {
					assetUrl: webPath,
					framework: urlPrefix || 'public',
					manifest: state.manifest,
					serverDuration: Math.round(performance.now() - startedAt),
					sourceFile: absSource
				},
				message: `${urlPrefix || 'Public'} asset updated`,
				type: 'style-update'
			});
		} catch {
			// Best-effort. If the copy fails the user can hit
			// the URL again or restart.
		}

		return true;
	};
	if (publicDir && (await handleStaticMirror(publicDir, ''))) return;
	if (assetsDir && (await handleStaticMirror(assetsDir, 'assets'))) return;
	/* An island's own component file outside every framework directory: an
	 * Angular island's `.ts`, since the other frameworks' extensions already
	 * name theirs. It is not server code: it takes the queue below under its
	 * island's framework, like a framework file, so the rebuild remakes its
	 * bundle and the islands path updates it in place
	 * (handleIslandSourceReload). The content claimed
	 * above is released, or the drain would see it unchanged and drop it.
	 * A registry that cannot be read here counts as no island, so it never
	 * stops backend HMR for server files. */
	const [editedIsland] =
		framework === 'unknown'
			? await collectChangedIslands(config, [filePath]).catch(() => [])
			: [];
	if (editedIsland) state.fileHashes.delete(normalizePath(filePath));
	// Shared files (workers, utils, etc.) that don't belong to any
	// framework just need their transform cache invalidated — no
	// per-framework rebuild for the file itself. BUT we still need
	// to propagate the change to any Angular component that
	// imports it transitively, since the consuming component's
	// compiled output references the helper's resolved value at
	// module-evaluation time and existing instances hold the OLD
	// value. Without this, a `src/utils/format.ts` edit silently
	// keeps the pre-edit return value until full reload.
	//
	// `getAffectedFiles` walks the dependency graph from the edit
	// outward to every dependent. We filter to angular files and
	// queue each one under the angular framework so the angular
	// fast path picks them up. If at least one angular dependent
	// exists, fall through to the regular rebuild scheduling
	// path; otherwise stop after invalidating the cache.
	if (framework === 'unknown' && !editedIsland) {
		invalidateTransformCache(resolvePath(filePath));
		const relPath = relative(process.cwd(), filePath);
		logHmrUpdate(relPath);

		// If any Angular component imports the helper transitively,
		// we need a Tier 1b rebootstrap. Tier 0 surgical updates
		// destructure helper symbols from `Class.__abs_deps`, which
		// is registered by `hmrInjectionPlugin` against the bundle's
		// import bindings — those bindings still point at the OLD
		// helper closure even after the file edit, so a Tier 0 cycle
		// would silently re-run with the pre-edit value. Only a full
		// bundle rebuild gets fresh module references into
		// `__abs_deps`.
		// Frontend components of any framework that import the file get the
		// same treatment: queue them so their framework's HMR re-imports the
		// changed helper. Without this, a shared helper outside every
		// framework directory only reached Angular components.
		let hasFrontendDependent = false;
		let hasAngularDependent = false;
		if (state.dependencyGraph) {
			try {
				const { addFileToGraph } = await import('./dependencyGraph');
				addFileToGraph(state.dependencyGraph, resolvePath(filePath));

				const affected = getAffectedFiles(
					state.dependencyGraph,
					resolvePath(filePath)
				);
				for (const dependent of affected) {
					if (dependent === resolvePath(filePath)) continue;
					const dependentFramework = detectFramework(
						dependent,
						state.resolvedPaths
					);
					if (
						dependentFramework === 'unknown' ||
						dependentFramework === 'ignored'
					)
						continue;
					hasFrontendDependent = true;
					if (dependentFramework === 'angular')
						hasAngularDependent = true;
					if (!state.fileChangeQueue.has(dependentFramework)) {
						state.fileChangeQueue.set(dependentFramework, []);
					}
					const frameworkQueue =
						state.fileChangeQueue.get(dependentFramework);
					if (frameworkQueue && !frameworkQueue.includes(dependent)) {
						frameworkQueue.push(dependent);
					}
				}
			} catch {
				// Best-effort.
			}
		}

		// The AbsoluteJS config belongs to the server entry watcher, which
		// compares it with what this process started with and applies or
		// restarts for it.
		if (isAbsoluteConfig(resolvePath(filePath))) {
			state.fileHashes.set(resolvePath(filePath), currentHash);

			return;
		}

		// Server code: apply the edit to the running server in place (backend
		// HMR). Only a file the hot runtime does not manage falls back to a
		// restart, and only when the running server depends on it.
		const backend = await applyBackendEdit(resolvePath(filePath));
		state.fileHashes.set(resolvePath(filePath), currentHash);
		if (
			backend === 'unmanaged' &&
			changeNeedsRestart(resolvePath(filePath))
		) {
			console.log(`[abs:restart] ${resolvePath(filePath)}`);

			return;
		}

		if (!hasFrontendDependent) return;
		// Queued components fall through to the regular rebuild scheduling
		// path below. Angular also needs its generated twins invalidated.
		if (hasAngularDependent) {
			// Drop the dev module server's cached transform for the
			// helper's generated-angular twin. `compileAngularFileJIT`
			// emits a per-page copy under
			// `.absolutejs/generated/angular/<absPathOfHelper>.js` so
			// SSR + CSR can serve the helper from a single rooted URL.
			// `invalidateTransformCache(resolvePath(filePath))` drops the
			// source-side cache, but the dev module server keys its
			// transform cache by the URL form
			// (`/@src/.absolutejs/generated/angular/<absPathOfHelper>.js`),
			// which is a different cache entry. Without this, the next
			// `bootstrapApplication` re-imports the helper from the
			// stale URL and gets the pre-edit body — defeating the
			// rebootstrap.
			try {
				const { getFrameworkGeneratedDir } =
					await import('../utils/generatedDir');
				const { invalidateModule: invalidateModuleServer } =
					await import('./moduleServer');
				const generatedAngularRoot =
					getFrameworkGeneratedDir('angular');
				const sourceAbs = resolvePath(filePath).replace(/\\/g, '/');
				const generatedTwin = `${generatedAngularRoot.replace(/\\/g, '/')}${sourceAbs.replace(/\.ts$/, '.js')}`;
				invalidateModuleServer(generatedTwin);
			} catch {
				// Best-effort.
			}

			// Mark the unknown helper file under the 'unknown' framework
			// queue too, so `state.lastUserEditedFiles` includes it and
			// the dispatcher's `decideAngularTier` path can recognize a
			// non-decorated edit and force Tier 1b. Falls through to
			// rebuild scheduling.
			if (!state.fileChangeQueue.has('unknown')) {
				state.fileChangeQueue.set('unknown', []);
			}
			const unknownQueue = state.fileChangeQueue.get('unknown');
			if (unknownQueue && !unknownQueue.includes(filePath)) {
				unknownQueue.push(filePath);
			}
		}
	}

	const queuedFramework = editedIsland?.framework ?? framework;
	if (!state.fileChangeQueue.has(queuedFramework)) {
		state.fileChangeQueue.set(queuedFramework, []);
	}

	const queue = state.fileChangeQueue.get(queuedFramework);
	if (queue && !queue.includes(filePath)) {
		queue.push(filePath);
	}

	// If a stylesheet partial (e.g. _tokens.scss) changed, also enqueue
	// every entry stylesheet that imported it during its last compile.
	// Without this the importer would silently keep the stale CSS until
	// the next full restart.
	if (isStylePath(filePath)) {
		enqueueStyleImporters(state, filePath);
	}

	// A rebuild is in flight — the change stays queued and the rebuild's
	// `finally` block schedules the drain once it completes.
	if (state.isRebuilding) {
		return;
	}

	if (state.rebuildTimeout) {
		clearTimeout(state.rebuildTimeout);
	}

	const DEBOUNCE_MS = config.options?.hmr?.debounceMs ?? DEFAULT_DEBOUNCE_MS;
	state.rebuildTimeout = setTimeout(() => {
		state.rebuildTimeout = null;
		void drainQueueAndRebuild(state, config, onRebuildComplete);
	}, DEBOUNCE_MS);
};

const resolveComponentLookupFile = (
	componentFile: string,
	graph?: HMRState['dependencyGraph']
) => {
	if (!componentFile.endsWith('.html')) {
		return componentFile;
	}
	// Try same-name .ts counterpart (co-located template)
	const tsCounterpart = componentFile.replace(/\.html$/, '.ts');
	if (existsSync(tsCounterpart)) {
		return tsCounterpart;
	}
	// For external templates (templateUrl in a different dir),
	// use the dependency graph to find the .ts that references this .html
	if (!graph) return componentFile;

	const dependents = graph.dependents.get(resolvePath(componentFile));
	if (!dependents) return componentFile;

	for (const dep of dependents) {
		if (dep.endsWith('.ts')) return dep;
	}

	return componentFile;
};

const resolveAngularPageEntries = (
	state: HMRState,
	angularFiles: string[],
	angularPagesPath: string
) => {
	const pageEntries = angularFiles.filter(
		(file) =>
			file.endsWith('.ts') &&
			resolvePath(file).startsWith(angularPagesPath)
	);

	if (pageEntries.length > 0 || !state.dependencyGraph) {
		return pageEntries;
	}

	const resolvedPages = new Set<string>();
	angularFiles.forEach((componentFile) => {
		const lookupFile = resolveComponentLookupFile(
			componentFile,
			state.dependencyGraph
		);
		const affected = getAffectedFiles(state.dependencyGraph, lookupFile);
		affected.forEach((file) => {
			if (
				file.endsWith('.ts') &&
				resolvePath(file).startsWith(angularPagesPath)
			) {
				resolvedPages.add(file);
			}
		});
	});

	return Array.from(resolvedPages);
};

const computeClientRoot = async (resolvedPaths: ResolvedBuildPaths) => {
	// Mirror core/build.ts client-root math: framework compilers now emit
	// to <projectRoot>/.absolutejs/generated/<framework>/, so the Bun.build
	// root is the cache's `generated/` parent. HTML/HTMX entries live in
	// the user's source dirs and merge into the common ancestor.
	const { getGeneratedRoot } = await import('../utils/generatedDir');
	const projectRoot = process.cwd();
	const clientRoots = [resolvedPaths.htmlDir, resolvedPaths.htmxDir].filter(
		(dir): dir is string => Boolean(dir)
	);
	const usesGenerated =
		Boolean(resolvedPaths.reactDir) ||
		Boolean(resolvedPaths.svelteDir) ||
		Boolean(resolvedPaths.vueDir) ||
		Boolean(resolvedPaths.angularDir);
	if (usesGenerated) clientRoots.push(getGeneratedRoot(projectRoot));

	const { commonAncestor } = await import('../utils/commonAncestor');

	return clientRoots.length === 1
		? (clientRoots[0] ?? projectRoot)
		: commonAncestor(clientRoots, projectRoot);
};

/* Mirror core/build.ts (serverDirMap logic). The initial build uses
 * commonAncestor of all framework generated dirs as `serverRoot` and
 * the bare `buildDir` as `serverOutDir` when more than one framework
 * is configured — yielding e.g. `build/vue/server/pages/Foo.HASH.js`.
 * Single-FW mode collapses to `<generated>/vue/server` as the root
 * and `build/vue` as the outdir, yielding `build/vue/pages/Foo.HASH.js`.
 *
 * Without this, the per-framework rebuild scheduler in multi-FW mode
 * writes to the wrong place and the manifest never picks up the new
 * bundle. (Subtler: the manifest *does* update because `serverResult`
 * outputs are stored by path, but the new path is inside a directory
 * tree the initial build never used, so it cohabits with stale entries
 * rather than overwriting them.) */
const computeServerOutPaths = async (
	resolvedPaths: ResolvedBuildPaths,
	framework: 'svelte' | 'vue'
) => {
	const { getFrameworkGeneratedDir } = await import('../utils/generatedDir');
	const { commonAncestor } = await import('../utils/commonAncestor');
	const projectRoot = process.cwd();
	const serverDirs: { dir: string; subdir: string }[] = [];
	if (resolvedPaths.svelteDir)
		serverDirs.push({
			dir: getFrameworkGeneratedDir('svelte', projectRoot),
			subdir: 'server'
		});
	if (resolvedPaths.vueDir)
		serverDirs.push({
			dir: getFrameworkGeneratedDir('vue', projectRoot),
			subdir: 'server'
		});
	if (resolvedPaths.angularDir)
		serverDirs.push({
			dir: getFrameworkGeneratedDir('angular', projectRoot),
			subdir: ''
		});

	if (serverDirs.length <= 1) {
		const dir = getFrameworkGeneratedDir(framework, projectRoot);

		return {
			serverOutDir: resolvePath(resolvedPaths.buildDir, basename(dir)),
			serverRoot: resolvePath(dir, 'server')
		};
	}

	return {
		serverOutDir: resolvedPaths.buildDir,
		serverRoot: commonAncestor(
			serverDirs.map((entry) => entry.dir),
			projectRoot
		)
	};
};

const updateServerManifestEntry = (
	state: HMRState,
	artifact: { path: string; hash: string | null }
) => {
	const fileWithHash = basename(artifact.path);
	const [baseName] = fileWithHash.split(`.${artifact.hash}.`);
	if (!baseName) {
		return;
	}
	state.manifest[toPascal(baseName)] = artifact.path;
};

/* After writing `Page.NEWHASH.js` (or `.css`), remove `Page.OLDHASH.*`
 * siblings in the same directory. Two reasons:
 * 1. SSR resolvers (e.g. `resolveCurrentGeneratedVueModulePath`) do a
 *    directory scan and pick the first matching prefix — stale
 *    siblings can shadow the freshly built bundle.
 * 2. Build dirs grow unboundedly during long dev sessions otherwise
 *    (a page-CSS bundle is rewritten under a fresh hash on every
 *    scoped-style edit; the in-memory asset store evicts the old
 *    entry but the old file used to stay on disk until restart).
 * Operates only on `.js`/`.css` files with the exact `Name.hash.ext`
 * shape so it can't touch unrelated files. */
const pruneStaleHashedSiblings = async (
	freshOutputs: { path: string; hash: string | null }[] | undefined
) => {
	if (!freshOutputs?.length) return;
	const { readdir, unlink } = await import('node:fs/promises');
	const keepByDir = new Map<string, Set<string>>();
	const keepStemsByDir = new Map<string, Set<string>>();
	const prefixByDir = new Map<string, Set<string>>();
	for (const artifact of freshOutputs) {
		const dir = dirname(artifact.path);
		const name = basename(artifact.path);
		const [prefix] = name.split('.');
		if (!prefix) continue;
		const keep = keepByDir.get(dir) ?? new Set<string>();
		const keepStems = keepStemsByDir.get(dir) ?? new Set<string>();
		const prefixes = prefixByDir.get(dir) ?? new Set<string>();
		keepByDir.set(dir, keep);
		keepStemsByDir.set(dir, keepStems);
		prefixByDir.set(dir, prefixes);
		keep.add(name);
		// `Name.hash` without the extension — the FS-sibling convention pairs
		// `Page.<hash>.css` with `Page.<hash>.js` (same hash), so a kept JS
		// artifact must also protect its sibling CSS from the prune.
		keepStems.add(name.replace(/\.[^.]+$/, ''));
		prefixes.add(prefix);
	}
	await Promise.all(
		Array.from(keepByDir.entries()).map(async ([dir, keep]) => {
			const prefixes = prefixByDir.get(dir);
			const keepStems = keepStemsByDir.get(dir);
			if (!prefixes || !keepStems) return;
			const entries = await readdir(dir).catch(() => []);
			await Promise.all(
				entries.map(async (entryName) => {
					if (keep.has(entryName)) return;
					if (
						!entryName.endsWith('.js') &&
						!entryName.endsWith('.css')
					) {
						return;
					}
					if (keepStems.has(entryName.replace(/\.[^.]+$/, ''))) {
						return;
					}
					const parts = entryName.split('.');
					if (parts.length !== 3) return;
					const [base] = parts;
					if (!base || !prefixes.has(base)) return;
					try {
						await unlink(`${dir}/${entryName}`);
					} catch {
						/* concurrent rebuild already unlinked — ignore */
					}
				})
			);
		})
	);
};

/* Plugins for the dev Angular client rebuild. The page index imports
 * `@absolutejs/absolute/client`, whose island hydrators reference every
 * framework runtime, so the runtimes of frameworks the project doesn't
 * install resolve to throwing stubs, same as the initial build. */
export const getAngularClientBundlePlugins = async (
	config: BuildConfig,
	userAngularRoot: string
) => {
	const { createAngularHmrInjectionPlugin } =
		await import('./angular/hmrInjectionPlugin');

	return [
		createStylePreprocessorPlugin(getStyleTransformConfig(config)),
		createAngularHmrInjectionPlugin({
			generatedAngularRoot: getFrameworkGeneratedDir('angular'),
			projectRoot: process.cwd(),
			userAngularRoot
		}),
		...(await getMissingClientFrameworkPlugins(config))
	];
};

const bundleAngularClient = async (
	state: HMRState,
	clientPaths: string[],
	buildDir: string,
	userAngularRoot: string
) => {
	const { build: bunBuild } = await import('bun');
	const { generateManifest } = await import('../build/generateManifest');
	const { getAngularVendorPaths } = await import('../core/devVendorPaths');
	const clientRoot = await computeClientRoot(state.resolvedPaths);
	const depVendorPaths = globalThis.__depVendorPaths ?? {};

	let angVendorPaths = getAngularVendorPaths();
	if (!angVendorPaths) {
		const { computeAngularVendorPaths } =
			await import('../build/buildAngularVendor');
		const { setAngularVendorPaths } =
			await import('../core/devVendorPaths');
		angVendorPaths = computeAngularVendorPaths(
			globalThis.__angularVendorSpecifiers
		);
		setAngularVendorPaths(angVendorPaths);
	}

	const clientResult = await bunBuild({
		entrypoints: clientPaths,
		...(Object.keys({
			...(angVendorPaths ?? {}),
			...depVendorPaths
		}).length > 0
			? {
					external: Object.keys({
						...(angVendorPaths ?? {}),
						...depVendorPaths
					})
				}
			: {}),
		format: 'esm',
		naming: '[dir]/[name].[hash].[ext]',
		outdir: buildDir,
		plugins: await getAngularClientBundlePlugins(
			state.config,
			userAngularRoot
		),
		root: clientRoot,
		sourcemap: 'inline',
		...resolveBrowserBuildMode(true),
		target: 'browser',
		throw: false
	});

	logBundleFailure('angular client', clientResult);
	if (!clientResult.success) {
		return;
	}

	if (angVendorPaths || Object.keys(depVendorPaths).length > 0) {
		const { rewriteImports } = await import('../build/rewriteImports');
		await rewriteImports(
			clientResult.outputs.map((artifact) => artifact.path),
			{
				...(angVendorPaths ?? {}),
				...depVendorPaths
			}
		);
	}

	// Compose compileAngular's per-intermediate inline map with
	// Bun.build's output map post-build (docs/BUN_SOURCEMAP_CHAIN_BUG.md).
	const { chainBundleInlineSourcemap } =
		await import('../build/chainInlineSourcemaps');
	for (const out of clientResult.outputs) {
		if (out.path.endsWith('.js')) chainBundleInlineSourcemap(out.path);
	}

	const clientManifest = generateManifest(clientResult.outputs, buildDir);
	Object.assign(state.manifest, clientManifest);
	await populateAssetStore(state.assetStore, clientManifest, buildDir);
	await pruneStaleHashedSiblings(clientResult.outputs);
	clearDevSsrCssCaches();
};

/* Tiered Angular HMR dispatch.
 *
 *   Tier 0 — surgical (`ɵɵreplaceMetadata`). User-visible state
 *            preserved. Broadcasts `angular:component-update` per
 *            affected component; the `__ng_hmr_load` listener
 *            baked into the bundle by `hmrInjectionPlugin.ts`
 *            re-fetches `/@ng/component` and swaps in place.
 *
 *   Tier 1 — Angular re-bootstrap. `tryFastHmr` returns
 *            `structural-change` (or any non-`ok` reason
 *            `resolveOwningComponents` produced); the bundle's
 *            structure may not match the running app. The client
 *            destroys `ApplicationRef`, dynamic-imports the
 *            freshly-built page module with cache-bust, and
 *            re-bootstraps. Loses Angular component state but
 *            keeps the rest of the browser session. Broadcasts
 *            `angular:rebootstrap`.
 *
 *   Tier 2 — Full reload. Reserved for cases re-bootstrap can't
 *            handle (page-entry restructuring, SSR-shape changes,
 *            new pages added). Broadcasts `full-reload`.
 *
 * Returns the resolved tier so the caller can gate bundle
 * scheduling — Tier 0 lets the bundle rebuild run async because
 * the running app already has the new behavior; Tier 1+ must wait
 * for the bundle so the re-bootstrap fetches fresh code. */

export type AngularHmrTier = 0 | 1 | 2;

type SurgicalEntry = { id: string; className: string };

/* Verdict from the dispatcher.
 *
 *   tier 0 → surgical metadata swap (Tier 0). `queue` lists each
 *            affected component; broadcast one `angular:component-update`
 *            per entry.
 *   tier 1 with `kind: 'rebootstrap'` → full app rebootstrap. Used
 *            both when we couldn't compile the new metadata
 *            (file-not-found, no decorated class, ngtsc unavailable)
 *            AND when fastHmr compiled but the component's shape
 *            changed (new @Input, changeDetection, encapsulation,
 *            host bindings). The second case had its own
 *            per-component remount tier until it was removed as
 *            non-functional — docs/dev/angular-hmr-tiers.md.
 *   tier 2 → full page reload.  */
type TierBreakdown = {
	importsMs: number;
	resolveMs: number;
	compileMs: number;
};

/* Fast-extractor failure reasons that the user can fix in the editor
 * (typo in template, missing referenced file). Anything else is
 * structural and warrants a rebootstrap. Kept narrow on purpose —
 * adding to this set means we stop reloading and start rendering an
 * overlay; mistakes here would silently swallow real failures. */
const USER_FIXABLE_FAST_HMR_REASONS = new Set([
	'template-parse-error',
	'template-resource-not-found',
	'style-resource-not-found',
	'style-compile-error'
]);
const isUserFixableFastHmrReason = (reason: string) =>
	USER_FIXABLE_FAST_HMR_REASONS.has(reason);

/* User-fixable parse / resource errors caught by the fast extractor.
 * Surfaced as a `rebuild-error` overlay (vite/next-style). The dev
 * server stays in this state until the user fixes and saves; the
 * next successful surgical update auto-hides the overlay. */
type UserFixableHmrFailure = {
	className: string;
	componentFilePath: string;
	reason: string;
	detail?: string;
	file?: string;
	line?: number;
	column?: number;
	lineText?: string;
};

type AngularHmrVerdict =
	| { tier: 0; queue: SurgicalEntry[]; breakdown: TierBreakdown }
	| { tier: 1; kind: 'rebootstrap'; reason: string }
	| { tier: 1; kind: 'user-error'; failure: UserFixableHmrFailure }
	| { tier: 2; reason: string };

/* Decide the dispatch tier without broadcasting. Pure decision —
 * the caller chooses whether to broadcast immediately (Tier 0,
 * bundle-async safe) or wait for the bundle rebuild first
 * (Tier 1+, the client will dynamic-import a fresh URL).
 *
 * Cost: ~5–10ms per affected component for `tryFastHmr` (single-
 * file parse + fingerprint check). Two orders of magnitude under
 * the bundle rebuild cost so we always run this first. */
/* Cached dynamic imports for the Angular HMR pipeline. Pulling these
 * once on first call avoids a microtask hop on every edit — small but
 * noticeable on the hot path since they're awaited sequentially. */
type AngularDispatcherModules = {
	resolveOwningComponents: typeof import('./angular/resolveOwningComponents').resolveOwningComponents;
	invalidateResourceIndex: typeof import('./angular/resolveOwningComponents').invalidateResourceIndex;
	encodeHmrComponentId: typeof import('./angular/hmrCompiler').encodeHmrComponentId;
	tryFastHmr: typeof import('./angular/fastHmrCompiler').tryFastHmr;
};
let angularDispatcherModules: AngularDispatcherModules | null = null;
const loadAngularDispatcherModules = async () => {
	if (angularDispatcherModules) return angularDispatcherModules;
	const [resolveMod, hmrMod, fastMod] = await Promise.all([
		import('./angular/resolveOwningComponents'),
		import('./angular/hmrCompiler'),
		import('./angular/fastHmrCompiler')
	]);
	angularDispatcherModules = {
		encodeHmrComponentId: hmrMod.encodeHmrComponentId,
		invalidateResourceIndex: resolveMod.invalidateResourceIndex,
		resolveOwningComponents: resolveMod.resolveOwningComponents,
		tryFastHmr: fastMod.tryFastHmr
	};

	return angularDispatcherModules;
};

const decideAngularTier = async (
	state: HMRState,
	angularDir: string
): Promise<AngularHmrVerdict> => {
	const userEdited = state.lastUserEditedFiles ?? new Set<string>();
	if (userEdited.size === 0)
		return {
			breakdown: { compileMs: 0, importsMs: 0, resolveMs: 0 },
			queue: [],
			tier: 0
		};

	const importsStart = performance.now();
	const {
		resolveOwningComponents,
		invalidateResourceIndex,
		encodeHmrComponentId,
		tryFastHmr
	} = await loadAngularDispatcherModules();
	const importsMs = performance.now() - importsStart;

	// A `.ts` edit might've changed a component's `templateUrl` /
	// `styleUrls` mapping, which would invalidate the resource→owners
	// inverted index. Drop it so the next resource edit rebuilds with
	// fresh paths. (`.html` / `.css` edits don't change the mapping
	// and don't need invalidation.)
	for (const editedFile of userEdited) {
		if (editedFile.endsWith('.ts') || editedFile.endsWith('.tsx')) {
			invalidateResourceIndex();
			break;
		}
	}

	// Non-Angular files (helpers, configs, types, tokens) outside
	// `angularDir` that an Angular component imports transitively
	// can't propagate via Tier 0: the surgical-update module
	// destructures helper symbols from `Class.__abs_deps`, which is
	// registered against the bundle's import bindings — those
	// bindings still point at the OLD module's exports even after
	// the helper edit, so a Tier 0 cycle silently re-runs with the
	// pre-edit value. Force Tier 1b rebootstrap so the rebuilt
	// bundle re-evaluates the helper and re-registers `__abs_deps`
	// against the new exports.
	for (const editedFile of userEdited) {
		if (!editedFile.endsWith('.ts')) continue;
		if (editedFile.endsWith('.d.ts')) continue;
		const detected = detectFramework(editedFile, state.resolvedPaths);
		if (detected !== 'unknown') continue;
		try {
			const affected = getAffectedFiles(
				state.dependencyGraph,
				resolvePath(editedFile)
			);
			const hasAngularConsumer = affected.some(
				(dep) =>
					dep !== resolvePath(editedFile) &&
					detectFramework(dep, state.resolvedPaths) === 'angular'
			);
			if (hasAngularConsumer) {
				return {
					kind: 'rebootstrap',
					reason: `non-angular helper edited (${editedFile}) — angular dependents need fresh bundle for __abs_deps to point at new exports`,
					tier: 1
				};
			}
		} catch {
			// Best-effort.
		}
	}

	const queue: SurgicalEntry[] = [];
	const queueIds = new Set<string>();
	let anyFingerprintChanged = false;
	let rebootstrapClassName: string | null = null;
	let totalResolveMs = 0;
	let totalCompileMs = 0;

	const { resolveDescendantsOfParent } =
		await import('./angular/resolveOwningComponents');

	for (const editedFile of userEdited) {
		const resolveStart = performance.now();
		const owners = resolveOwningComponents({
			changedFilePath: editedFile,
			userAngularRoot: angularDir
		});
		totalResolveMs += performance.now() - resolveStart;

		/* Edits to a non-decorated parent class (e.g., a utility
		 * base class that shared methods between Angular
		 * components) would not register as an Angular file by
		 * themselves. Check whether this file declares a class
		 * extended by an Angular descendant; if so, force a Tier
		 * 1b rebootstrap so the descendants pick up the new
		 * parent prototype. (Decorated parents reach Angular HMR
		 * via their own decorator path; the descendants' inherited
		 * methods get patched through the JS prototype chain.) */
		if (owners.length === 0) {
			const descendants = resolveDescendantsOfParent({
				changedFilePath: editedFile,
				userAngularRoot: angularDir
			});
			if (descendants.length > 0) {
				const names = descendants
					.map((d) => d.className)
					.slice(0, 3)
					.join(', ');

				return {
					kind: 'rebootstrap',
					reason: `parent class file edited; descendant Angular entities (${names}${descendants.length > 3 ? ', ...' : ''}) need to pick up new prototype`,
					tier: 1
				};
			}
		}

		if (
			owners.length === 0 &&
			(editedFile.endsWith('.component.ts') ||
				editedFile.endsWith('.directive.ts') ||
				editedFile.endsWith('.pipe.ts') ||
				editedFile.endsWith('.service.ts'))
		) {
			return {
				kind: 'rebootstrap',
				reason: `no Angular-decorated class found in ${editedFile}`,
				tier: 1
			};
		}
		// Non-decorated `.ts` files inside the user's Angular
		// directory — InjectionTokens, type-only modules, helper
		// consts, factory functions — don't carry an Angular
		// decorator, so neither the component nor entity
		// fingerprint walks them. The dependency graph did surface
		// them as edited (otherwise we wouldn't be here), and
		// consumers reference them at module-evaluation or
		// DI-resolution time, so the resolved values are already
		// baked into existing instances. Force Tier 1b rebootstrap
		// so the rebuilt bundle re-evaluates the file and consumers
		// pick up the new values. Without this, edits to e.g.
		// `new InjectionToken(name, { factory: () => 'a' })` →
		// 'b' silently keep the pre-edit factory's resolved value.
		if (
			owners.length === 0 &&
			(editedFile.endsWith('.ts') || editedFile.endsWith('.json')) &&
			!editedFile.endsWith('.d.ts')
		) {
			// `editedFile` is an absolute path (resolved on entry to
			// the dispatcher). `angularDir` from the config is often
			// the user-supplied relative form ('angular'), so resolve
			// to absolute before the prefix check.
			const normalized = editedFile.replace(/\\/g, '/');
			const angularDirAbs = resolvePath(angularDir).replace(/\\/g, '/');
			if (normalized.startsWith(`${angularDirAbs}/`)) {
				return {
					kind: 'rebootstrap',
					reason: `non-decorated angular file edited (${editedFile}) — consumers may hold stale resolved values`,
					tier: 1
				};
			}
		}
		for (const { componentFilePath, className, kind } of owners) {
			const id = encodeHmrComponentId(componentFilePath, className);
			if (queueIds.has(id)) continue;

			const compileStart = performance.now();
			const result = await tryFastHmr({
				className,
				componentFilePath,
				kind
			});
			totalCompileMs += performance.now() - compileStart;
			if (!result.ok) {
				if (isUserFixableFastHmrReason(result.reason)) {
					return {
						failure: {
							className,
							column: result.column,
							componentFilePath,
							detail: result.detail,
							file: result.file ?? componentFilePath,
							line: result.line,
							lineText: result.lineText,
							reason: result.reason
						},
						kind: 'user-error',
						tier: 1
					};
				}

				return {
					kind: 'rebootstrap',
					reason: `${className}: ${result.reason}${
						result.detail ? ` (${result.detail})` : ''
					}`,
					tier: 1
				};
			}
			if (result.fingerprintChanged) {
				anyFingerprintChanged = true;
			}
			if (result.rebootstrapRequired && rebootstrapClassName === null) {
				rebootstrapClassName = className;
			}
			queueIds.add(id);
			queue.push({ className, id });
		}
	}

	const breakdown: TierBreakdown = {
		compileMs: Math.round(totalCompileMs),
		importsMs: Math.round(importsMs),
		resolveMs: Math.round(totalResolveMs)
	};
	if (rebootstrapClassName !== null) {
		// Structural component changes that no in-place patch can
		// faithfully apply: imports / hostDirectives
		// array (directive matching runs at element-creation time),
		// providers / viewProviders array (DI tree captures at instance
		// creation), `standalone: true ↔ false` toggle, or any non-standalone
		// component edit (NgModule-declared components don't surface a
		// client-side LView via the standalone-bootstrap path). Escalate
		// to Tier 1b full rebootstrap so the user sees their change wired
		// up correctly, at the cost of a full app restart.
		return {
			kind: 'rebootstrap',
			reason: `${rebootstrapClassName}: structural-change — imports/hostDirectives/providers/standalone-toggle/non-standalone edit`,
			tier: 1
		};
	}
	if (anyFingerprintChanged) {
		/* These used to go to a per-component remount (Tier 1a), which
		 * never worked: the handler could not find a single live
		 * instance, reported success, and the edit silently did not
		 * appear. See docs/dev/angular-hmr-tiers.md. Rebootstrap is
		 * in-place and measured at 14ms of DOM work, so routing here
		 * costs the page's Angular state and nothing noticeable in
		 * time. */
		return {
			kind: 'rebootstrap',
			reason: `${queue
				.map((entry) => entry.className)
				.join(
					', '
				)}: component-shape change (inputs/outputs/changeDetection/encapsulation/host)`,
			tier: 1
		};
	}

	return { breakdown, queue, tier: 0 };
};

const broadcastSurgical = (state: HMRState, queue: SurgicalEntry[]) => {
	const timestamp = Date.now();
	for (const { id } of queue) {
		broadcastToClients(state, {
			data: { id, timestamp },
			type: 'angular:component-update'
		});
	}
};

/* User-fixable Angular fast-path failure → reuse the framework-agnostic
 * `rebuild-error` envelope so the existing overlay path renders it.
 * The client's standard auto-dismiss flow (any subsequent successful
 * HMR update calls hideErrorOverlay) clears it on the next save. */
const broadcastAngularUserError = (
	state: HMRState,
	failure: UserFixableHmrFailure
) => {
	const message = failure.detail
		? `${failure.reason}: ${failure.detail}`
		: failure.reason;
	broadcastRebuildError(state, {
		data: {
			affectedFrameworks: ['angular'],
			column: failure.column,
			error: message,
			file: failure.file,
			framework: 'angular',
			line: failure.line,
			lineText: failure.lineText
		},
		message: 'Angular HMR failed',
		type: 'rebuild-error'
	});
};

const broadcastRebootstrap = async (state: HMRState, reason: string) => {
	logInfo(`[ng-hmr tier-1 rebootstrap] ${reason}`);
	broadcastToClients(state, {
		data: {
			manifest: state.manifest,
			reason,
			timestamp: Date.now()
		},
		type: 'angular:rebootstrap'
	});
	// Tier 1 fingerprint invalidation — the running app's structure
	// is now whatever the rebuilt bundle has, so the next surgical
	// attempt should re-baseline from the post-rebootstrap source.
	const { invalidateFingerprintCache } =
		await import('./angular/fastHmrCompiler');
	invalidateFingerprintCache();
};

/* Schedule the Angular bundle rebuild — debounced + serialized.
 *
 * The Tier 0 HMR path doesn't NEED the bundle to rebuild for the
 * running app to update — surgical updates apply directly to the
 * live LView tree. The bundle is only needed for the next full
 * page load (browser refresh, deep link navigation, Tier 1
 * rebootstrap). So we can defer the rebuild until the user pauses
 * editing instead of running `Bun.build` on every keystroke.
 *
 * Why this matters: `compileAndBundleAngular` runs Bun.build over
 * the entire page entrypoint (~5s on a real Angular app). Without
 * debouncing, each edit kicked off a fresh Bun.build, and during
 * its CPU-bound execution the dev server's `/@ng/component`
 * endpoint had to compete for the event loop — manifesting as
 * "subsequent edits get longer and longer" with the apply latency
 * climbing across rapid edits.
 *
 * Pattern:
 *   • Each call resets a 2-second timer. The bundle runs only after
 *     the user has been quiet for 2s.
 *   • Once the timer fires, only one bundle runs at a time
 *     (serialized). New edits during an in-flight bundle re-arm the
 *     timer for after the current one finishes, coalescing into a
 *     single follow-up.
 *   • Tier 1b's `await runBundle()` still works — it returns the
 *     promise that resolves after the next bundle completes.
 *     Tier 1b is rare and the user expects a hard reset there. */
const ANGULAR_BUNDLE_DEBOUNCE_MS = 2000;

type AngularBundleCtx = {
	debounceTimer: ReturnType<typeof setTimeout> | null;
	debouncedResolve: (() => void) | null;
	debouncedPromise: Promise<void> | null;
	inFlight: Promise<void> | null;
	pending: boolean;
	pageEntries: string[];
	angularDir: string;
};

const angularBundleState = new WeakMap<HMRState, AngularBundleCtx>();

const scheduleAngularBundleRebuild = (
	state: HMRState,
	pageEntries: string[],
	angularDir: string
) => {
	state.pendingBundleRebuilds.add('angular');
	let ctx = angularBundleState.get(state);
	if (!ctx) {
		ctx = {
			angularDir,
			debouncedPromise: null,
			debouncedResolve: null,
			debounceTimer: null,
			inFlight: null,
			pageEntries,
			pending: false
		};
		angularBundleState.set(state, ctx);
	}
	ctx.pageEntries = pageEntries;
	ctx.angularDir = angularDir;

	const doOne = async () => {
		if (ctx.pageEntries.length === 0) return;
		try {
			await compileAndBundleAngular(
				state,
				ctx.pageEntries,
				ctx.angularDir
			);
		} catch (error) {
			// Keep the drive loop (and ctx.inFlight consumers) alive and say
			// so in the terminal — the next angular change reschedules with
			// fresh entries. A thrown compile used to reject inFlight
			// unhandled and silently leave the served bundles stale.
			console.error(
				'[hmr] angular bundle rebuild failed — will retry on the next change:',
				error instanceof Error ? error.message : error
			);
		}
	};

	const drive = async () => {
		try {
			while (true) {
				ctx.pending = false;
				await doOne();
				if (!ctx.pending) break;
			}
		} finally {
			ctx.inFlight = null;
			if (!ctx.debounceTimer && !ctx.debouncedPromise && !ctx.pending)
				state.pendingBundleRebuilds.delete('angular');
		}
	};

	const fire = () => {
		ctx.debounceTimer = null;
		const resolveDebounce = ctx.debouncedResolve;
		ctx.debouncedResolve = null;
		ctx.debouncedPromise = null;
		if (ctx.inFlight) {
			ctx.pending = true;
			void ctx.inFlight.then(resolveDebounce, resolveDebounce);

			return;
		}
		ctx.inFlight = drive();
		void ctx.inFlight.then(resolveDebounce, resolveDebounce);
	};

	return ({ immediate = false } = {}) => {
		if (!ctx.debouncedPromise) {
			ctx.debouncedPromise = new Promise((resolve) => {
				ctx.debouncedResolve = resolve;
			});
		}
		const scheduled = ctx.debouncedPromise;
		if (immediate) {
			// Tier 1b path — browser will dynamic-import the freshly-
			// rebuilt bundle. Skip the debounce + fire now.
			if (ctx.debounceTimer) {
				clearTimeout(ctx.debounceTimer);
				ctx.debounceTimer = null;
			}
			fire();
		} else if (!ctx.debounceTimer) {
			ctx.debounceTimer = setTimeout(fire, ANGULAR_BUNDLE_DEBOUNCE_MS);
		} else {
			clearTimeout(ctx.debounceTimer);
			ctx.debounceTimer = setTimeout(fire, ANGULAR_BUNDLE_DEBOUNCE_MS);
		}

		return scheduled;
	};
};

/* HMR-only Angular work. No Bun.build, no ngc shadow program — the
 * fast extractor in `fastHmrCompiler.ts` produces a complete
 * `R3ComponentMetadata` for every standalone component, so
 * `compileAngularForHmr` (the ~13s `performCompilation` call) is
 * never on the surgical-update hot path anymore. This function is
 * down to one job: keep the on-disk JIT output under
 * `.absolutejs/generated/angular/...` in sync with the user's edits
 * so a hard refresh boots from the freshly-emitted module instead
 * of the stale pre-edit one. */
const runAngularHmrIncremental = async (
	state: HMRState,
	angularDir: string,
	_pageEntries: string[]
) => {
	const editedFiles = state.lastUserEditedFiles ?? new Set<string>();

	const refreshDisk = async () => {
		if (!angularDir || editedFiles.size === 0) return;
		const angularDirAbs = resolvePath(angularDir);
		const filesUnderAngular = Array.from(editedFiles).filter((file) => {
			const abs = resolvePath(file);

			return abs === angularDirAbs || abs.startsWith(angularDirAbs + sep);
		});
		if (filesUnderAngular.length === 0) return;

		try {
			const [
				{ compileAngularFileJIT, invalidateAngularJitCache },
				{ getFrameworkGeneratedDir },
				{ resolveOwningComponents }
			] = await Promise.all([
				import('../build/compileAngular'),
				import('../utils/generatedDir'),
				import('./angular/resolveOwningComponents')
			]);
			const compiledRoot = getFrameworkGeneratedDir('angular');

			// Resource edits (.html/.css) don't own a JIT entry of
			// their own — the owning .component.ts file inlines them
			// at transpile time. Map each edited file to the .ts files
			// that need re-JIT to refresh on disk.
			const tsFilesToRefresh = new Set<string>();
			for (const file of filesUnderAngular) {
				const ext = file
					.toLowerCase()
					.match(/\.(ts|tsx|html|css|scss|sass)$/)?.[0];
				if (!ext) continue;
				if (ext === '.ts' || ext === '.tsx') {
					tsFilesToRefresh.add(resolvePath(file));
					continue;
				}
				const owners = resolveOwningComponents({
					changedFilePath: file,
					userAngularRoot: angularDirAbs
				});
				for (const owner of owners) {
					tsFilesToRefresh.add(resolvePath(owner.componentFilePath));
				}
			}
			if (tsFilesToRefresh.size === 0) return;

			await Promise.all(
				Array.from(tsFilesToRefresh).map((file) => {
					// Force a fresh rewrite without baking `?t=…` into
					// emitted imports (the cacheBuster route did both,
					// which wedged Bun.build during the subsequent
					// debounced bundle rebuild — see `invalidateAngularJitCache`'s
					// comment in compileAngular.ts).
					invalidateAngularJitCache(file);

					return compileAngularFileJIT(
						file,
						compiledRoot,
						angularDirAbs,
						getStyleTransformConfig(state.config)
					).catch((err) => {
						logWarn(
							`[hmr] disk-refresh JIT failed for ${file}: ${
								err instanceof Error ? err.message : String(err)
							}`
						);
					});
				})
			);

			// `compileAngularFileJIT` writes fresh .component.js files
			// under `.absolutejs/generated/angular/`, which the file
			// watcher hard-denies (HARD_DENY_PATTERN) — so moduleServer's
			// transform cache for those paths never gets invalidated by
			// the watcher. Invalidate them explicitly so the next page
			// fetch reads the freshly-emitted disk content instead of
			// the cached pre-edit transform.
			try {
				const { invalidateModule } = await import('./moduleServer');
				for (const tsFile of tsFilesToRefresh) {
					const rel = relative(angularDirAbs, tsFile)
						.replace(/\\/g, '/')
						.replace(/\.[tj]sx?$/, '.js');
					const compiledFile = resolvePath(compiledRoot, rel);
					invalidateModule(compiledFile);
				}
			} catch {
				// Cache invalidation is best-effort.
			}
		} catch (err) {
			logWarn(
				`[hmr] disk-refresh skipped: ${
					err instanceof Error ? err.message : String(err)
				}`
			);
		}
	};
	const diskRefreshPromise = refreshDisk();

	await diskRefreshPromise;
};

const compileAndBundleAngular = async (
	state: HMRState,
	pageEntries: string[],
	angularDir: string
) => {
	const { compileAngular, compileAngularFileJIT } =
		await import('../build/compileAngular');
	const { getFrameworkGeneratedDir } = await import('../utils/generatedDir');
	// Re-run the providers scan so `compileAngular`'s per-page injection
	// step sees the current `absolute.config.ts > angular.providers`
	// binding, current per-page `export const routes`, and current
	// `handleAngularPageRequest({...})` mount paths. Skipping this on
	// HMR rebuilds would silently drop the `export const providers = [
	// ...appProviders, provideRouter(routes), { APP_BASE_HREF } ]`
	// declaration that gets appended to each page's compiled server
	// output, leaving the rebuilt page with no DI graph at SSR.
	const { runAngularHandlerScan } =
		await import('../build/runAngularHandlerScan');
	const { parseAngularProvidersImport } =
		await import('../build/parseAngularConfigImports');
	const projectRoot = process.cwd();
	// `runAngularHandlerScan` resolves page paths against the angularDir
	// it's handed; passing a relative `angularDir` leaves the scan
	// result's `pageFile` entries relative too, while `compileAngular`
	// looks them up with absolute `resolvePath(entry)` — keys would never
	// match. Resolve up-front so the map keys line up with what the
	// compile pass passes in.
	const resolvedAngularDir = resolvePath(angularDir);
	const providersImport = parseAngularProvidersImport(projectRoot);
	// Build the injection map regardless of a global `angular.providers`
	// binding so router pages get `provideRouter` + `APP_BASE_HREF` on HMR
	// rebuilds too; the global `appProviders` spread is layered on only when
	// a binding exists.
	const createProvidersInjection = () => {
		const scan = runAngularHandlerScan(projectRoot, resolvedAngularDir);
		const basePathByKey = new Map<string, string | null>();
		for (const call of scan.calls) {
			basePathByKey.set(
				call.manifestKey,
				call.mountPath?.endsWith('/*')
					? call.mountPath.slice(0, -1)
					: null
			);
		}
		const pagesByFile = new Map<
			string,
			{ hasRoutes: boolean; basePath: string | null }
		>();
		for (const route of scan.pageRoutes) {
			const basePath = basePathByKey.get(route.manifestKey) ?? null;
			pagesByFile.set(route.pageFile, {
				basePath: basePath === '/' ? null : basePath,
				hasRoutes: route.hasRoutes
			});
		}

		return {
			appProvidersSource: providersImport?.absolutePath ?? null,
			pagesByFile
		};
	};
	const providersInjection = createProvidersInjection();
	const styleTransformConfig = getStyleTransformConfig(state.config);
	const generatedAngularRoot = getFrameworkGeneratedDir('angular');
	const { clientPaths, serverPaths } = await compileAngular(
		pageEntries,
		angularDir,
		true,
		styleTransformConfig,
		providersInjection
	);
	// The page compile can replace generated intermediates. Recreate the global
	// providers module after it so both SSR and the client bundle resolve the
	// injected import against the current source.
	if (providersInjection.appProvidersSource) {
		await compileAngularFileJIT(
			providersInjection.appProvidersSource,
			generatedAngularRoot,
			resolvedAngularDir,
			styleTransformConfig
		);
	}

	// Prime the fast-HMR fingerprint cache for every component / page
	// .ts file under the user's Angular root. Without this, the first
	// edit after dev startup falls through with `cachedFingerprint
	// === undefined`, so changes that should escalate to Tier 1b
	// (`imports`, `hostDirectives`, `providers`, etc.) silently run
	// through Tier 0 because there's no baseline to compare against.
	const primeFingerprints = async () => {
		try {
			const { primeComponentFingerprint } =
				await import('./angular/fastHmrCompiler');
			const { readdir } = await import('node:fs/promises');
			const walk = async (dir: string): Promise<string[]> => {
				const entries = await readdir(dir, { withFileTypes: true });
				const files: string[] = [];
				for (const entry of entries) {
					const full = join(dir, entry.name);
					if (entry.isDirectory()) {
						files.push(...(await walk(full)));
					} else if (
						entry.isFile() &&
						entry.name.endsWith('.ts') &&
						!entry.name.endsWith('.d.ts')
					) {
						files.push(full);
					}
				}

				return files;
			};
			const tsFiles = await walk(angularDir);
			await Promise.all(tsFiles.map(primeComponentFingerprint));
		} catch {
			// Fingerprint priming is best-effort. If it fails, the
			// only consequence is the first edit per component falls
			// through to Tier 0 (the pre-fix behavior).
		}
	};
	void primeFingerprints();

	// SSR loads compileAngular's raw output directly because the HMR fast
	// path skips the bun.build server pass that would normally rewrite
	// `@angular/*` specifiers (without rewriting, SSR resolves the unlinked
	// node_modules copy and trips NG0201 from partial-AOT class drift). But
	// the same raw file is also the input to bundleAngularClient via the
	// hydration wrapper's relative `import * as pageModule` — and Bun's
	// `external: ['@angular/*']` only matches bare specifiers, so rewriting
	// the original in place would let Bun follow the resulting relative
	// path to the server-target Angular vendor and inline the whole thing
	// into the client bundle. The page would then ship its own copy of
	// @angular/core's DI primitives while vendor's R3Injector wrote to a
	// different copy, producing NG0203 on hydration. So write SSR-rewritten
	// content to a sibling `.ssr.js` and point the manifest at it; the
	// original file stays bare-specifier for the client bundle.
	const { getAngularServerVendorPaths } =
		await import('../core/devVendorPaths');
	const angServerVendorPaths = getAngularServerVendorPaths();
	const ssrPaths = angServerVendorPaths
		? serverPaths.map((serverPath) =>
				serverPath.replace(/\.js$/, '.ssr.js')
			)
		: serverPaths;
	if (serverPaths.length > 0 && angServerVendorPaths) {
		const { copyFile } = await import('node:fs/promises');
		const { rewriteImports } = await import('../build/rewriteImports');
		await Promise.all(
			serverPaths.map((serverPath, idx) => {
				const ssrPath = ssrPaths[idx];
				if (!ssrPath) return Promise.resolve();

				return copyFile(serverPath, ssrPath);
			})
		);
		await rewriteImports(ssrPaths, angServerVendorPaths);
	}

	serverPaths.forEach((serverPath, idx) => {
		const fileBase = basename(serverPath, '.js');
		const ssrPath = ssrPaths[idx] ?? serverPath;
		state.manifest[toPascal(fileBase)] = resolvePath(ssrPath);
	});

	if (clientPaths.length > 0) {
		await bundleAngularClient(
			state,
			clientPaths,
			state.resolvedPaths.buildDir,
			angularDir
		);
	}
	// Client bundling and concurrent incremental work may consume or replace
	// generated intermediates. Re-walk each page's local import graph after the
	// bundle so every SSR-relative transitive module exists on disk. Unchanged
	// files remain cache hits; missing outputs are recreated.
	await Promise.all(
		pageEntries.map((entry) =>
			compileAngularFileJIT(
				entry,
				generatedAngularRoot,
				resolvedAngularDir,
				styleTransformConfig
			)
		)
	);
	// The providers module is not part of the page's source import graph: its
	// import is appended to generated page output by the injection transform.
	// Client bundling may consume or replace generated intermediates, so the
	// page re-walk above cannot recreate a missing appProviders.js on its own.
	// Re-emit the provider chain last, before publishing the completion event,
	// so a reload/SSR request can never observe a manifest whose injected
	// dependency is absent.
	if (providersInjection.appProvidersSource) {
		await compileAngularFileJIT(
			providersInjection.appProvidersSource,
			generatedAngularRoot,
			resolvedAngularDir,
			styleTransformConfig
		);
	}

	broadcastToClients(state, {
		data: { manifest: state.manifest },
		type: 'angular-tier-zero-ssr-rebuild-complete'
	});
};

const handleAngularFastPath = async (
	state: HMRState,
	config: BuildConfig,
	filesToRebuild: string[],
	startTime: number,
	onRebuildComplete: (result: {
		manifest: Record<string, string>;
		hmrState: HMRState;
	}) => void
) => {
	const angularDir = config.angularDirectory ?? '';
	const angularFiles = filesToRebuild.filter(
		(file) => detectFramework(file, state.resolvedPaths) === 'angular'
	);

	const angularPagesPath = resolvePath(angularDir, 'pages');
	const initialPageEntries = resolveAngularPageEntries(
		state,
		angularFiles,
		angularPagesPath
	);

	// The `angular.providers` source file from `absolute.config.ts` is an
	// implicit dependency of every page — the build's providers-injection
	// step appends `import { appProviders } from "..."` to each compiled
	// page server output, but that import doesn't appear anywhere in the
	// user's source graph, so the dep-graph reverse-lookup in
	// `resolveAngularPageEntries` can't find any affected pages on its
	// own. Detect edits to that source here and expand the rebuild set
	// to every page Angular knows about, so changes to `appProviders` —
	// or any of its transitive `.component.ts` deps — actually re-run
	// the per-page injection and re-emit the bundles.
	const projectRoot = process.cwd();
	const { parseAngularProvidersImport } =
		await import('../build/parseAngularConfigImports');
	const providersImport = parseAngularProvidersImport(projectRoot);
	const editedProvidersChain =
		providersImport &&
		angularFiles.some(
			(file) =>
				resolvePath(file) ===
					resolvePath(providersImport.absolutePath) ||
				resolvePath(file).startsWith(`${resolvePath(angularDir)}/`)
		);
	const collectAllPages = () => {
		const allPages: string[] = [];
		const walk = (dir: string) => {
			for (const entry of readdirSync(dir, {
				withFileTypes: true
			})) {
				const full = resolvePath(dir, entry.name);
				if (entry.isDirectory()) walk(full);
				else if (entry.isFile() && entry.name.endsWith('.ts'))
					allPages.push(full);
			}
		};
		try {
			walk(angularPagesPath);
		} catch {
			/* pages dir might not exist yet — leave empty */
		}

		return allPages;
	};
	const pageEntries =
		editedProvidersChain && initialPageEntries.length === 0
			? collectAllPages()
			: initialPageEntries;

	// Decide tier BEFORE bundling. Tier 0 means we can broadcast
	// the surgical update immediately and let the bundle rebuild
	// run async — the running browser app already received the new
	// component def via `ɵɵreplaceMetadata`, so the bundle is only
	// needed for the next full reload (rare). Tier 1+ requires the
	// fresh bundle URL in hand before broadcasting because the
	// client dynamic-imports it.
	const tierStart = performance.now();
	const verdict = await decideAngularTier(state, angularDir);
	const tierMs = (performance.now() - tierStart).toFixed(0);

	const runBundle = scheduleAngularBundleRebuild(
		state,
		pageEntries,
		angularDir
	);

	const queueDescription = (queue: SurgicalEntry[]) =>
		queue.map((e) => e.className).join(', ');

	if (verdict.tier === 0) {
		// Tier 0 surgical: keep the on-disk JIT output fresh so a
		// page refresh during editing serves the latest module bytes.
		// No Bun.build — surgical HMR mutates the live app's `ɵcmp`
		// directly, and the fast extractor builds the surgical-update
		// IR without touching ngc.
		await runAngularHmrIncremental(state, angularDir, pageEntries);
		broadcastSurgical(state, verdict.queue);
		const rightValue = verdict.breakdown;
		logInfo(
			`[ng-hmr] tier-0 ${queueDescription(verdict.queue)} (server ${tierMs}ms: imports ${rightValue.importsMs}/resolve ${rightValue.resolveMs}/compile ${rightValue.compileMs}; awaiting client apply)`
		);
		// Tier 0 surgical updates patch the running browser app
		// directly but don't rebuild the SSR bundle, so a fresh
		// page load (curl, new tab) keeps showing the pre-edit
		// component until the bundle is refreshed. Schedule the
		// debounced bundle rebuild — fires 2s after the user pauses
		// — so SSR catches up. The interactive session already has
		// the surgical update applied so this is invisible there.
		void runBundle();
	} else if (verdict.tier === 1 && verdict.kind === 'rebootstrap') {
		// Tier 1b full app rebootstrap — fastHmr couldn't even
		// compile (no decorated class, ngtsc unavailable). Bundle
		// must be rebuilt first because the client dynamic-imports
		// it during rebootstrap.
		await runBundle({ immediate: true });
		await broadcastRebootstrap(state, verdict.reason);
	} else if (verdict.tier === 1 && verdict.kind === 'user-error') {
		// User-fixable failure (typo in template, missing partial).
		// Surface an in-page overlay vite/next-style and stay put —
		// no rebootstrap, no bundle rebuild. The next successful save
		// triggers a Tier 0/1a broadcast which the client handles by
		// hiding the overlay.
		broadcastAngularUserError(state, verdict.failure);
		logInfo(
			`[ng-hmr] user error in ${verdict.failure.className}: ${verdict.failure.reason}${
				verdict.failure.detail ? ` (${verdict.failure.detail})` : ''
			}`
		);
	}

	const { manifest } = state;

	onRebuildComplete({ hmrState: state, manifest });

	return manifest;
};

// O(1) HMR: invalidate cache, pre-transpile the changed file,
// and return the /@src/ URL. Pre-warming ensures the browser fetch
// hits a warm cache. Used by React and Vue (component-level swap).
const getModuleUrl = async (pageFile: string) => {
	const { invalidateModule, warmCache, SRC_URL_PREFIX } =
		await import('../dev/moduleServer');
	invalidateModule(pageFile);
	const { encodeSrcPath } = await import('../dev/srcPath');
	const url = `${SRC_URL_PREFIX}${encodeSrcPath(relative(process.cwd(), pageFile))}`;
	await warmCache(url);

	return url;
};

const getReactModuleUrl = getModuleUrl;

// Svelte: invalidate changed files, resolve the PAGE component,
// and return an /@hmr/ URL that bootstraps the full page remount.
// (Svelte lacks a component-level HMR runtime like React/Vue.)

const isReactComponentPath = (file: string) =>
	file.endsWith('.tsx') || file.endsWith('.jsx');

const isReactPagePath = (file: string) =>
	file.replace(/\\/g, '/').includes('/pages/');

/* The watcher reports directories (a `createFile` into a new folder, a
 * `mkdir`) and deleted paths alongside real edits. Neither is a module the
 * browser can import: a directory URL fails to load and the client falls
 * back to a full reload. */
const existingFile = (file: string) => {
	try {
		return statSync(file).isFile();
	} catch {
		return false;
	}
};

/* A script module that exists: only those can be re-imported (a font or
 * a README in a source folder is not a module; see reimportable.ts). */
const isImportableModule = (file: string) =>
	isScriptModule(file) && existingFile(file);

/* A non-component module (a hook, a utility, a context file) has no
 * component of its own for React Fast Refresh to swap: re-importing just
 * that module updates nothing on screen. Target the nearest component that
 * imports it — from the module server's import graph, or, when the browser
 * has not fetched that part of the graph yet, from the dependents the
 * dependency graph already expanded into `reactFiles`. */
const resolveComponentTarget = (
	file: string,
	reactFiles: string[],
	edited: Set<string>
) => {
	if (isReactComponentPath(file)) return file;

	const nearest = findNearestComponent(resolvePath(file));
	if (nearest && isImportableModule(nearest)) return nearest;

	const dependents = reactFiles.filter(
		(candidate) =>
			!edited.has(candidate) &&
			!isTestFile(candidate) &&
			isReactComponentPath(candidate) &&
			isImportableModule(candidate)
	);

	return (
		dependents.find((candidate) => !isReactPagePath(candidate)) ??
		dependents[0] ??
		file
	);
};

const MAX_REFRESH_BOUNDARY_HOPS = 8;

// Whether a transformed module registers a component with React Fast Refresh.
const registersRefreshComponent = (file: string) =>
	/\$RefreshReg\$\(/u.test(getTransformed(resolvePath(file)) ?? '');

/* Module URLs to re-import alongside `targets` so every edit shows. Fast
 * Refresh updates a component it registered; a module that registers none (a
 * class component, a wrapper the transpiler does not register) changes
 * nothing on screen when only it re-runs, because its importer keeps the old
 * module. So for each such target, its importers up to the nearest one that
 * registers a component are re-imported too (getModuleUrl bumps their
 * versions, so they load the new module). */
const refreshBoundaryUrls = async (targets: string[]) => {
	const urls: string[] = [];
	const seen = new Set(targets.map((file) => resolvePath(file)));
	const climb = async (file: string, hops: number): Promise<void> => {
		const importer = findNearestComponent(resolvePath(file));
		if (
			!importer ||
			seen.has(importer) ||
			hops >= MAX_REFRESH_BOUNDARY_HOPS
		)
			return;
		seen.add(importer);
		urls.push(await getReactModuleUrl(importer));
		if (!registersRefreshComponent(importer))
			await climb(importer, hops + 1);
	};
	// One at a time: a climb may transform modules the next one reads.
	await targets.reduce<Promise<void>>(
		(previous, target) =>
			previous.then(() =>
				registersRefreshComponent(target) ? undefined : climb(target, 0)
			),
		Promise.resolve()
	);

	return urls;
};

/* Every module the browser must re-import for this batch. One per edited
 * file: an edit that creates a component and adds it to the page has to
 * re-run the page too, or the page keeps rendering without it. Children
 * come first so the primary URL stays the most specific component. */
const resolveReactUpdateTargets = (state: HMRState, reactFiles: string[]) => {
	const importable = reimportableFiles(
		reactFiles,
		(file) => directImporters(resolvePath(file)),
		existingFile
	);
	const userEdited = importable.filter((file) =>
		state.lastUserEditedFiles?.has(resolvePath(file))
	);
	const editedFiles = userEdited.length > 0 ? userEdited : importable;
	const edited = new Set(editedFiles);
	const ordered = [
		...editedFiles.filter((file) => !isReactPagePath(file)),
		...editedFiles.filter(isReactPagePath)
	];
	const targets = ordered.map((file) =>
		resolveComponentTarget(file, reactFiles, edited)
	);

	// The order decides which URL is primary; keep the first occurrence.
	return { editedFiles, targets: [...new Set(targets)] };
};

/* Page module URLs keyed by the page's index manifest key
 * (`ReactExampleIndex`), for every page the batch affects. The stock-Bun
 * remount fallback re-renders the whole page, so it must import the page
 * module, not whichever child changed. */
const resolveAffectedPageModules = async (reactFiles: string[]) => {
	const pages = reactFiles.filter(
		(file) =>
			isReactPagePath(file) &&
			isReactComponentPath(file) &&
			isImportableModule(file)
	);
	const entries = await Promise.all(
		pages.map(
			async (page) =>
				[
					`${basename(page).replace(/\.[jt]sx$/, '')}Index`,
					await getReactModuleUrl(page)
				] as const
		)
	);

	return Object.fromEntries(entries);
};

const handleReactModuleServerPath = async (
	state: HMRState,
	reactFiles: string[],
	startTime: number,
	fastRefreshSupported: boolean,
	onRebuildComplete: (result: {
		manifest: Record<string, string>;
		hmrState: HMRState;
	}) => void
) => {
	// Invalidate changed files + direct importers in transform cache
	const { invalidateModule } = await getModuleServer();
	for (const file of reactFiles) {
		invalidateModule(file);
	}

	const { editedFiles, targets } = resolveReactUpdateTargets(
		state,
		reactFiles
	);
	const [primaryTarget] = targets;

	if (!primaryTarget) {
		onRebuildComplete({
			hmrState: state,
			manifest: state.manifest
		});

		return state.manifest;
	}

	const targetUrls = await Promise.all(targets.map(getReactModuleUrl));
	const moduleUrls = fastRefreshSupported
		? [...targetUrls, ...(await refreshBoundaryUrls(targets))]
		: targetUrls;
	// Transform the edited files too (a target may import them), so a syntax
	// error anywhere in the batch is caught here rather than in the browser.
	await Promise.all(
		editedFiles
			.filter((file) => !targets.includes(file))
			.map(getReactModuleUrl)
	);
	const { getTransformError } = await getModuleServer();
	const failed = [...new Set([...editedFiles, ...targets])]
		.map((file) => ({ error: getTransformError(file), file }))
		.find((entry) => entry.error !== undefined);
	if (failed?.error) {
		// The browser keeps the running page; the overlay names the error,
		// and the save that fixes it arrives as a normal react-update.
		broadcastRebuildError(state, {
			data: {
				affectedFrameworks: ['react'],
				column: failed.error.column,
				error: failed.error.message,
				file: failed.file,
				framework: 'react',
				line: failed.error.line,
				lineText: failed.error.lineText
			},
			message: 'React module failed to compile',
			type: 'rebuild-error'
		});
		onRebuildComplete({ hmrState: state, manifest: state.manifest });

		return state.manifest;
	}
	// Every file in the batch compiled: errors a full build stored for them
	// are fixed, and must not be replayed to the next browser that connects.
	forgetBuildErrorsFor(state, [...editedFiles, ...targets]);
	const pageModuleUrls = fastRefreshSupported
		? undefined
		: await resolveAffectedPageModules(reactFiles);
	const [pageModuleUrl] = moduleUrls;
	const primaryFile =
		reactFiles.find(
			(file) => isImportableModule(file) && !isReactPagePath(file)
		) ?? primaryTarget;

	if (pageModuleUrl) {
		const serverDuration = Date.now() - startTime;
		state.lastHmrPath = relative(process.cwd(), primaryFile).replace(
			/\\/g,
			'/'
		);
		state.lastHmrFramework = 'react';

		broadcastToClients(state, {
			data: {
				clientModules: clientModuleUpdates(
					state.manifest,
					editedFiles,
					(file) =>
						fastRefreshSupported && registersRefreshComponent(file)
				),
				fastRefreshSupported,
				framework: 'react',
				hasComponentChanges: true,
				hasCSSChanges: false,
				manifest: state.manifest,
				moduleUrls,
				pageModuleUrl,
				pageModuleUrls,
				primarySource: primaryFile,
				serverDuration,
				sourceFiles: reactFiles
			},
			type: 'react-update'
		});
	}

	onRebuildComplete({
		hmrState: state,
		manifest: state.manifest
	});

	return state.manifest;
};

const handleReactFastPath = async (
	state: HMRState,
	_config: BuildConfig,
	filesToRebuild: string[],
	startTime: number,
	onRebuildComplete: (result: {
		manifest: Record<string, string>;
		hmrState: HMRState;
	}) => void
) => {
	// O(1) HMR: serve the changed file via the module server. The
	// browser re-imports the single module and React Fast Refresh
	// swaps the component in place. There is no Bun.build() fallback
	// here — a full re-bundle on each edit is far too slow for HMR,
	// and the per-file path is correct on a Bun with the reactFastRefresh fix
	// (oven-sh/bun#32919; AbsoluteJS's patched Bun has it).
	// BUN-REACT-REFRESH-LEGACY: on stock Bun, reactFastRefresh is silently
	// ignored and the client remounts the changed module; moduleServer logs a
	// one-shot warning in that case. Drop the warning and the
	// fastRefreshSupported flag once the minimum Bun has the fix.
	const reactFiles = filesToRebuild.filter(
		(file) => detectFramework(file, state.resolvedPaths) === 'react'
	);

	if (reactFiles.length === 0) {
		onRebuildComplete({ hmrState: state, manifest: state.manifest });

		return state.manifest;
	}

	// Lazy import — keep static imports out of this file (HMR rule) and
	// avoid paying for the lookup on non-React HMR cycles.
	const { isReactFastRefreshSupported, warnIfReactFastRefreshUnsupported } =
		await import('./moduleServer');
	warnIfReactFastRefreshUnsupported();
	const fastRefreshSupported = isReactFastRefreshSupported();

	return handleReactModuleServerPath(
		state,
		reactFiles,
		startTime,
		fastRefreshSupported,
		onRebuildComplete
	);
};

/* Vendor-path union for dev CLIENT page bundles — the same externalize-then-
 * rewrite treatment the initial build and the angular dev path use. Client
 * intermediates import `@absolutejs/absolute/<fw>` whose dist chunks touch
 * every framework's runtime; without these externals, a single-framework
 * project's client bundle rebuild fails resolving the frameworks it doesn't
 * have installed. */
const getClientVendorPaths = async (): Promise<Record<string, string>> => {
	const {
		getDevVendorPaths,
		getAngularVendorPaths,
		getSvelteVendorPaths,
		getVueVendorPaths
	} = await import('../core/devVendorPaths');

	return {
		...(getDevVendorPaths() ?? {}),
		...(getAngularVendorPaths() ?? {}),
		...(getSvelteVendorPaths() ?? {}),
		...(getVueVendorPaths() ?? {}),
		...(globalThis.__depVendorPaths ?? {})
	};
};

/* Plugins for dev CLIENT page-bundle rebuilds: runtimes of frameworks the
 * project neither configures nor installs, which the island runtime's lazy
 * hydrators reference, resolve to throwing stubs — same rule as the initial
 * build (src/build/missingClientFrameworks.ts). */
const getMissingClientFrameworkPlugins = async (config: BuildConfig) => {
	const {
		createMissingClientFrameworkPlugin,
		resolveMissingClientFrameworksForConfig
	} = await import('../build/missingClientFrameworks');
	const plugin = createMissingClientFrameworkPlugin(
		resolveMissingClientFrameworksForConfig(config, process.cwd())
	);

	return plugin ? [plugin] : [];
};

/* Server externals for dev page-bundle rebuilds — mirrors the initial
 * build's list (src/build/serverExternals.ts). */
const getServerBundleExternals = async () => {
	const [{ buildServerBundleExternals }, { getAngularVendorPaths }] =
		await Promise.all([
			import('../build/serverExternals'),
			import('../core/devVendorPaths')
		]);

	return buildServerBundleExternals(getAngularVendorPaths());
};

/* Dev-only node_modules externalization for server page-bundle rebuilds —
 * same plugin the initial build uses (src/build/serverExternals.ts), so an
 * edited page doesn't balloon back to an inline-everything bundle. */
const getServerBundleExternalsPlugins = async (config: BuildConfig) => {
	const { createDevServerExternalsPlugin } =
		await import('../build/serverExternals');

	return [
		createDevServerExternalsPlugin({
			bundleDependencies: config.dev?.bundleServerDependencies,
			projectRoot: process.cwd()
		})
	];
};

/* Rewrite bare vendor specifiers in freshly built client bundles to their
 * stable vendor URLs — required whenever `getClientVendorPaths()` keys were
 * externalized (matches core/build + bundleAngularClient). */
const rewriteClientVendorImports = async (
	clientResult: Awaited<ReturnType<typeof import('bun').build>> | undefined,
	clientVendorPaths: Record<string, string>
) => {
	if (!clientResult?.success) return;
	if (Object.keys(clientVendorPaths).length === 0) return;
	const { rewriteImports } = await import('../build/rewriteImports');
	await rewriteImports(
		clientResult.outputs.map((artifact) => artifact.path),
		clientVendorPaths
	);
};

/* Put a failed bundle batch back on its context's pending set and say so in
 * the terminal — shared by the vue and svelte bundle drive loops. */
const requeueFailedBundleBatch = (
	ctx: { pendingFiles: Set<string> },
	filesSnapshot: string[],
	framework: string,
	error: unknown
) => {
	for (const file of filesSnapshot) {
		ctx.pendingFiles.add(file);
	}
	console.error(
		`[hmr] ${framework} bundle rebuild failed — will retry on the next change:`,
		error instanceof Error ? error.message : error
	);
};

/* `<Name>.<hash>.<ext>` → `<Name>`, preferring the artifact's own hash tag
 * and falling back to a generic peel (chunks/non-entry outputs can carry a
 * null hash). Mirrors core/build.ts's stripHash. */
const stripArtifactHash = (fileBase: string, hash: string | null) => {
	if (hash) {
		const tag = `.${hash}.`;
		const idx = fileBase.indexOf(tag);
		if (idx > 0) return fileBase.slice(0, idx);
	}
	const match = fileBase.match(/^(.+)\.[a-z0-9]{8,}\.[^.]+$/i);

	return match ? match[1] : null;
};

/* Mirror the full build's sibling-CSS pass (core/build.ts): copy each
 * rebuilt Vue page's hashed CSS bundle next to its SSR JS as
 * `<Page>.<jshash>.css` and register `<Page>Css` in the manifest — the Vue
 * page handler and the `.spa.json` route entries resolve page/child CSS
 * from that FS sibling. The dev bundle rebuild used to skip this, so a
 * rebuilt SPA page's side manifest pointed at sibling CSS files that were
 * never written. */
const copyVueServerSiblingCss = async (
	state: HMRState,
	serverResult: Awaited<ReturnType<typeof import('bun').build>> | undefined,
	cssResult: Awaited<ReturnType<typeof import('bun').build>> | undefined
) => {
	if (!serverResult?.success || !cssResult?.success) return;
	const cssByName = new Map<string, string>();
	for (const artifact of cssResult.outputs) {
		if (!artifact.path.endsWith('.css')) continue;
		const cssName = stripArtifactHash(
			basename(artifact.path),
			artifact.hash
		);
		if (cssName) cssByName.set(cssName, artifact.path);
	}
	if (cssByName.size === 0) return;
	const { copyFile } = await import('node:fs/promises');
	await Promise.all(
		serverResult.outputs.map(async (artifact) => {
			if (!artifact.path.endsWith('.js')) return;
			const pascalName = stripArtifactHash(
				basename(artifact.path),
				artifact.hash
			);
			if (!pascalName) return;
			const cssBundlePath = cssByName.get(
				`${toKebab(pascalName)}-compiled`
			);
			if (!cssBundlePath) return;
			const siblingCssPath = artifact.path.replace(/\.js$/, '.css');
			await copyFile(cssBundlePath, siblingCssPath);
			state.manifest[`${pascalName}Css`] = siblingCssPath;
		})
	);
};

/* Surface a soft-failed Bun.build (`throw: false`) — these used to be
 * swallowed entirely, leaving the served bundles silently stale with no
 * trace in the terminal. */
const logBundleFailure = (
	label: string,
	result: Awaited<ReturnType<typeof import('bun').build>> | undefined
) => {
	if (!result || result.success) return;
	const details = result.logs.map((entry) => String(entry)).join('\n  ');
	console.error(
		`[hmr] ${label} bundle rebuild failed — served bundles stay on their previous version:\n  ${details}`
	);
};

const handleServerManifestUpdate = (
	state: HMRState,
	serverResult: Awaited<ReturnType<typeof import('bun').build>> | undefined
) => {
	if (!serverResult?.success) {
		return;
	}

	serverResult.outputs.forEach((artifact) => {
		updateServerManifestEntry(state, artifact);
	});
};

const handleClientManifestUpdate = async (
	state: HMRState,
	clientResult: Awaited<ReturnType<typeof import('bun').build>> | undefined,
	buildDir: string
) => {
	if (!clientResult?.success) {
		return;
	}

	const { generateManifest } = await import('../build/generateManifest');
	const clientManifest = generateManifest(clientResult.outputs, buildDir);
	Object.assign(state.manifest, clientManifest);
	await populateAssetStore(state.assetStore, clientManifest, buildDir);
};

const broadcastSvelteModuleUpdate = async (
	state: HMRState,
	changedFile: string,
	svelteFiles: string[],
	serverDuration: number
) => {
	const pageModuleUrl = await getModuleUrl(changedFile);
	state.lastHmrPath = changedFile;
	state.lastHmrFramework = 'svelte';

	broadcastToClients(state, {
		data: {
			framework: 'svelte',
			manifest: state.manifest,
			pageModuleUrl,
			serverDuration,
			sourceFile: changedFile,
			sourceFiles: svelteFiles,
			updateType: 'full'
		},
		type: 'svelte-update'
	});
};

/* The modules the browser must re-import for a Svelte batch. `$.hmr` swaps
 * an edited `.svelte` component in place, so the components that import it
 * need nothing: re-importing the page would re-create every component under
 * it and reset their `$state`. The dependency graph still adds those
 * importers to the batch (their SSR output changes), so only the files the
 * user edited are broadcast. A `.svelte.ts` / `.svelte.js` module has no
 * accept handler of its own, so when one was edited its importers are
 * re-imported as before. */
const resolveSvelteBroadcastTargets = (
	state: HMRState,
	svelteFiles: string[]
) => {
	const edited = svelteFiles.filter((file) =>
		state.lastUserEditedFiles?.has(resolvePath(file))
	);
	if (edited.length === 0) return svelteFiles;
	if (edited.some((file) => !file.endsWith('.svelte'))) return svelteFiles;

	return edited;
};

const handleSvelteModuleServerPath = async (
	state: HMRState,
	svelteFiles: string[],
	config: BuildConfig,
	startTime: number,
	onRebuildComplete: (result: {
		manifest: Record<string, string>;
		hmrState: HMRState;
	}) => void
) => {
	// Record which files the surgical path is about to broadcast for, so a
	// later full-build pass (triggered when the same save batch also touched
	// a non-fast-path file) doesn't fire a second `svelte-update` that
	// re-bootstraps the page and wipes the state we just preserved.
	const surgicallyHandled =
		state.svelteSurgicallyHandled ?? new Set<string>();
	for (const file of svelteFiles) {
		surgicallyHandled.add(resolvePath(file));
	}
	state.svelteSurgicallyHandled = surgicallyHandled;

	const serverDuration = Date.now() - startTime;

	await runSequentially(
		resolveSvelteBroadcastTargets(state, svelteFiles),
		(changedFile) =>
			broadcastSvelteModuleUpdate(
				state,
				changedFile,
				svelteFiles,
				serverDuration
			)
	);

	// Schedule a debounced server-bundle rebuild so a fresh page
	// load (curl, new tab) sees the post-edit content. The
	// in-process Svelte HMR path mutates the live browser session
	// via `svelte-update`, but the on-disk
	// `build/svelte/server/pages/<Page>.<hash>.js` bundle is frozen
	// at startup-time bytes — `manifest['Hello']` keeps pointing at
	// it, and Bun's import cache returns the V0 module forever.
	// Rebuilding 2s after the user pauses updates the server bundle
	// (new hash → new manifest entry → fresh import on next SSR).
	// Same shape as the Angular tier-0 fix in this file.
	void scheduleSvelteBundleRebuild(state, svelteFiles, config)();

	onRebuildComplete({
		hmrState: state,
		manifest: state.manifest
	});

	return state.manifest;
};

/* Debounced server-bundle rebuild for Svelte. Same shape as
   `scheduleAngularBundleRebuild`: collapses a burst of edits into a
   single Bun.build pass after the user pauses, runs at most one
   build at a time, and re-arms automatically if more edits arrive
   mid-build. SSR catches up on the next request after the build
   completes (manifest entries point at the fresh hashed bundle). */
const SVELTE_BUNDLE_DEBOUNCE_MS = 2000;

type FrameworkBundleCtx = {
	debounceTimer: ReturnType<typeof setTimeout> | null;
	debouncedResolve: (() => void) | null;
	debouncedPromise: Promise<void> | null;
	inFlight: Promise<void> | null;
	pending: boolean;
	pendingFiles: Set<string>;
};

const svelteBundleState = new WeakMap<HMRState, FrameworkBundleCtx>();
const vueBundleState = new WeakMap<HMRState, FrameworkBundleCtx>();

const getOrCreateBundleCtx = (
	store: WeakMap<HMRState, FrameworkBundleCtx>,
	state: HMRState
) => {
	let ctx = store.get(state);
	if (!ctx) {
		ctx = {
			debouncedPromise: null,
			debouncedResolve: null,
			debounceTimer: null,
			inFlight: null,
			pending: false,
			pendingFiles: new Set()
		};
		store.set(state, ctx);
	}

	return ctx;
};

const runSvelteBundleRebuild = async (
	state: HMRState,
	svelteFiles: string[],
	config: BuildConfig
) => {
	// Rename batches include the deleted source path as well as the new path and
	// its importer. Passing the now-missing path to compileSvelte rejects the
	// whole catch-up build, requeues that impossible input forever, and leaves
	// fresh SSR requests on the old bundle even though browser HMR succeeded.
	const existingSvelteFiles = svelteFiles.filter((file) => existsSync(file));
	if (existingSvelteFiles.length === 0) return;
	const svelteDir = config.svelteDirectory ?? '';
	if (!svelteDir) return;
	const { buildDir } = state.resolvedPaths;
	const { compileSvelte } = await import('../build/compileSvelte');
	const { build: bunBuild } = await import('bun');
	const clientRoot = await computeClientRoot(state.resolvedPaths);

	const { svelteServerPaths, svelteIndexPaths, svelteClientPaths } =
		await compileSvelte(
			existingSvelteFiles,
			svelteDir,
			new Map(),
			true,
			getStyleTransformConfig(state.config)
		);

	const serverEntries = [...svelteServerPaths];
	const clientEntries = [...svelteIndexPaths, ...svelteClientPaths];

	const { serverRoot, serverOutDir } = await computeServerOutPaths(
		state.resolvedPaths,
		'svelte'
	);
	const serverExternals = await getServerBundleExternals();
	const serverExternalsPlugins = await getServerBundleExternalsPlugins(
		state.config
	);
	const clientVendorPaths = await getClientVendorPaths();

	const [serverResult, clientResult] = await Promise.all([
		serverEntries.length > 0
			? bunBuild({
					entrypoints: serverEntries,
					external: serverExternals,
					format: 'esm',
					naming: '[dir]/[name].[hash].[ext]',
					outdir: serverOutDir,
					plugins: [
						...serverExternalsPlugins,
						createStylePreprocessorPlugin(
							getStyleTransformConfig(state.config)
						)
					],
					root: serverRoot,
					sourcemap: 'inline',
					target: 'bun',
					throw: false
				})
			: undefined,
		clientEntries.length > 0
			? bunBuild({
					entrypoints: clientEntries,
					external: Object.keys(clientVendorPaths),
					format: 'esm',
					naming: '[dir]/[name].[hash].[ext]',
					outdir: buildDir,
					plugins: [
						...(await getMissingClientFrameworkPlugins(config)),
						createStylePreprocessorPlugin(
							getStyleTransformConfig(state.config)
						)
					],
					root: clientRoot,
					sourcemap: 'inline',
					...resolveBrowserBuildMode(true),
					target: 'browser',
					throw: false
				})
			: undefined
	]);

	logBundleFailure('svelte server', serverResult);
	logBundleFailure('svelte client', clientResult);
	await rewriteClientVendorImports(clientResult, clientVendorPaths);
	// The server bundle last, once its client index is in place (see the
	// Vue bundle path).
	await handleClientManifestUpdate(state, clientResult, buildDir);
	handleServerManifestUpdate(state, serverResult);
	await pruneStaleHashedSiblings(serverResult?.outputs);
	await pruneStaleHashedSiblings(clientResult?.outputs);
	clearDevSsrCssCaches();

	// Compose Svelte's per-intermediate inline map with Bun.build's
	// output map post-build (docs/BUN_SOURCEMAP_CHAIN_BUG.md).
	if (serverResult?.success || clientResult?.success) {
		const { chainBundleInlineSourcemap } =
			await import('../build/chainInlineSourcemaps');
		for (const out of serverResult?.outputs ?? []) {
			if (out.path.endsWith('.js')) chainBundleInlineSourcemap(out.path);
		}
		for (const out of clientResult?.outputs ?? []) {
			if (out.path.endsWith('.js')) chainBundleInlineSourcemap(out.path);
		}
	}

	broadcastToClients(state, {
		data: { manifest: state.manifest },
		type: 'svelte-tier-zero-ssr-rebuild-complete'
	});
};

const scheduleSvelteBundleRebuild = (
	state: HMRState,
	svelteFiles: string[],
	config: BuildConfig
) => {
	state.pendingBundleRebuilds.add('svelte');
	const ctx = getOrCreateBundleCtx(svelteBundleState, state);
	for (const file of svelteFiles) ctx.pendingFiles.add(file);

	// A failed rebuild (e.g. a syntax error saved mid-edit) must not eat its
	// batch — requeue so the next scheduled drive retries these files
	// alongside whatever changed since. Silently dropping them left the
	// served bundles stale until the file was edited again.
	const runBatch = async (filesSnapshot: string[]) => {
		try {
			await runSvelteBundleRebuild(state, filesSnapshot, config);

			return true;
		} catch (error) {
			requeueFailedBundleBatch(ctx, filesSnapshot, 'svelte', error);

			return false;
		}
	};

	const drive = async () => {
		try {
			while (true) {
				ctx.pending = false;
				const filesSnapshot = Array.from(ctx.pendingFiles);
				ctx.pendingFiles.clear();
				if (filesSnapshot.length === 0) break;
				const succeeded = await runBatch(filesSnapshot);
				if (!succeeded || !ctx.pending) break;
			}
		} finally {
			ctx.inFlight = null;
			if (
				!ctx.debounceTimer &&
				!ctx.debouncedPromise &&
				!ctx.pending &&
				ctx.pendingFiles.size === 0
			)
				state.pendingBundleRebuilds.delete('svelte');
		}
	};

	const fire = () => {
		ctx.debounceTimer = null;
		const resolveFn = ctx.debouncedResolve;
		ctx.debouncedResolve = null;
		ctx.debouncedPromise = null;
		if (ctx.inFlight) {
			ctx.pending = true;
			void ctx.inFlight.then(resolveFn, resolveFn);

			return;
		}
		ctx.inFlight = drive();
		void ctx.inFlight.then(resolveFn, resolveFn);
	};

	return ({ immediate = false } = {}) => {
		if (!ctx.debouncedPromise) {
			ctx.debouncedPromise = new Promise((resolve) => {
				ctx.debouncedResolve = resolve;
			});
		}
		const scheduled = ctx.debouncedPromise;
		if (ctx.debounceTimer) clearTimeout(ctx.debounceTimer);
		ctx.debounceTimer = null;
		// `immediate`: a route edit, which the route table publishes only once
		// the SSR bundle renders it (see `rebuildSsrForRouteChanges`).
		if (immediate) fire();
		else ctx.debounceTimer = setTimeout(fire, SVELTE_BUNDLE_DEBOUNCE_MS);

		return scheduled;
	};
};

const handleSvelteFastPath = async (
	state: HMRState,
	config: BuildConfig,
	filesToRebuild: string[],
	startTime: number,
	onRebuildComplete: (result: {
		manifest: Record<string, string>;
		hmrState: HMRState;
	}) => void
) => {
	const svelteDir = config.svelteDirectory ?? '';

	const svelteFiles = filesToRebuild.filter(
		(file) =>
			(file.endsWith('.svelte') || file.includes('.svelte.')) &&
			detectFramework(file, state.resolvedPaths) === 'svelte'
	);

	// O(1) fast path: Svelte 5's $.hmr() swaps components in place.
	// Handles ALL changed files — invalidate each, broadcast each.
	if (svelteFiles.length > 0) {
		return handleSvelteModuleServerPath(
			state,
			svelteFiles,
			config,
			startTime,
			onRebuildComplete
		);
	}

	// Bundled fallback
	const { buildDir } = state.resolvedPaths;

	if (svelteFiles.length > 0) {
		const { compileSvelte } = await import('../build/compileSvelte');
		const { build: bunBuild } = await import('bun');
		const clientRoot = await computeClientRoot(state.resolvedPaths);

		const { svelteServerPaths, svelteIndexPaths, svelteClientPaths } =
			await compileSvelte(
				svelteFiles,
				svelteDir,
				new Map(),
				true,
				getStyleTransformConfig(state.config)
			);

		const serverEntries = [...svelteServerPaths];
		const clientEntries = [...svelteIndexPaths, ...svelteClientPaths];

		const { serverRoot, serverOutDir } = await computeServerOutPaths(
			state.resolvedPaths,
			'svelte'
		);
		const serverExternals = await getServerBundleExternals();
		const serverExternalsPlugins = await getServerBundleExternalsPlugins(
			state.config
		);
		const clientVendorPaths = await getClientVendorPaths();

		const [serverResult, clientResult] = await Promise.all([
			serverEntries.length > 0
				? bunBuild({
						entrypoints: serverEntries,
						external: serverExternals,
						format: 'esm',
						naming: '[dir]/[name].[hash].[ext]',
						outdir: serverOutDir,
						plugins: [
							...serverExternalsPlugins,
							createStylePreprocessorPlugin(
								getStyleTransformConfig(state.config)
							)
						],
						root: serverRoot,
						target: 'bun',
						throw: false
					})
				: undefined,
			clientEntries.length > 0
				? bunBuild({
						entrypoints: clientEntries,
						external: Object.keys(clientVendorPaths),
						format: 'esm',
						naming: '[dir]/[name].[hash].[ext]',
						outdir: buildDir,
						plugins: [
							...(await getMissingClientFrameworkPlugins(config)),
							createStylePreprocessorPlugin(
								getStyleTransformConfig(state.config)
							)
						],
						root: clientRoot,
						...resolveBrowserBuildMode(true),
						target: 'browser',
						throw: false
					})
				: undefined
		]);

		logBundleFailure('svelte server', serverResult);
		logBundleFailure('svelte client', clientResult);
		await rewriteClientVendorImports(clientResult, clientVendorPaths);
		await handleClientManifestUpdate(state, clientResult, buildDir);
		handleServerManifestUpdate(state, serverResult);
		await pruneStaleHashedSiblings(serverResult?.outputs);
		await pruneStaleHashedSiblings(clientResult?.outputs);
		clearDevSsrCssCaches();
	}

	const { manifest } = state;
	const duration = Date.now() - startTime;

	const broadcastFiles =
		svelteFiles.length > 0 ? svelteFiles : filesToRebuild;
	broadcastFiles.forEach((sveltePagePath) => {
		const fileName = basename(sveltePagePath);
		const baseName = fileName.replace(/\.svelte$/, '');
		const pascalName = toPascal(baseName);
		const cssKey = `${pascalName}CSS`;
		const cssUrl = manifest[cssKey] || null;

		logHmrUpdate(sveltePagePath, 'svelte', duration);
		broadcastToClients(state, {
			data: {
				cssBaseName: baseName,
				cssUrl,
				framework: 'svelte',
				html: null,
				manifest,
				sourceFile: sveltePagePath,
				updateType: 'full'
			},
			type: 'svelte-update'
		});
	});

	onRebuildComplete({ hmrState: state, manifest });

	return manifest;
};

const collectAffectedVueFiles = (
	state: HMRState,
	nonVueFiles: string[],
	vueFiles: string[]
) => {
	for (const tsFile of nonVueFiles) {
		const affected = getAffectedFiles(state.dependencyGraph, tsFile);
		const newVueDeps = affected.filter(
			(dep) => dep.endsWith('.vue') && !vueFiles.includes(dep)
		);
		vueFiles.push(...newVueDeps);
	}
};

const invalidateNonVueModules = async (nonVueFiles: string[]) => {
	if (nonVueFiles.length === 0) return;

	const { invalidateModule } = await getModuleServer();
	for (const file of nonVueFiles) {
		invalidateModule(file);
	}
};

const broadcastVueModuleUpdate = async (
	state: HMRState,
	changedFile: string,
	vueFiles: string[],
	nonVueFiles: string[],
	forceReload: boolean,
	serverDuration: number
) => {
	const pageModuleUrl = await getModuleUrl(changedFile);
	// Log the actual changed file — the composable, not the page
	const [firstNonVue] = nonVueFiles;
	state.lastHmrPath =
		nonVueFiles.length > 0 && firstNonVue ? firstNonVue : changedFile;
	state.lastHmrFramework = 'vue';

	broadcastToClients(state, {
		data: {
			changeType: 'full',
			forceReload,
			framework: 'vue',
			manifest: state.manifest,
			pageModuleUrl,
			serverDuration,
			sourceFile: changedFile,
			sourceFiles: vueFiles,
			updateType: 'full'
		},
		type: 'vue-update'
	});
};

const handleVueModuleServerPath = async (
	state: HMRState,
	vueFiles: string[],
	nonVueFiles: string[],
	config: BuildConfig,
	startTime: number,
	onRebuildComplete: (result: {
		manifest: Record<string, string>;
		hmrState: HMRState;
	}) => void
) => {
	// Also invalidate non-Vue files (composables) so the module
	// server serves the fresh version when the component re-imports.
	await invalidateNonVueModules(nonVueFiles);

	const serverDuration = Date.now() - startTime;

	// If triggered by a composable change, force reload so setup re-runs
	const forceReload = nonVueFiles.length > 0;

	await runSequentially(vueFiles, (changedFile) =>
		broadcastVueModuleUpdate(
			state,
			changedFile,
			vueFiles,
			nonVueFiles,
			forceReload,
			serverDuration
		)
	);

	// Schedule a debounced server-bundle rebuild so curl/new-tab
	// SSR sees the post-edit content. Same shape as the svelte and
	// angular fixes above — the in-process HMR path updates the
	// running browser session, but the on-disk
	// `build/vue/server/pages/<Page>.<hash>.js` bundle stays at
	// startup-time bytes until something rebuilds it.
	void scheduleVueBundleRebuild(state, vueFiles, config)();

	onRebuildComplete({
		hmrState: state,
		manifest: state.manifest
	});

	return state.manifest;
};

/* Debounced server-bundle rebuild for Vue. Same shape as
   `scheduleSvelteBundleRebuild` — see that function's comment for
   the rationale. Both frameworks have the identical issue: the
   moduleServer/HMR path updates the live browser but never
   regenerates the on-disk SSR bundle. */
const VUE_BUNDLE_DEBOUNCE_MS = 2000;

const runVueBundleRebuild = async (
	state: HMRState,
	vueFiles: string[],
	config: BuildConfig
) => {
	if (vueFiles.length === 0) return;
	const vueDir = config.vueDirectory ?? '';
	if (!vueDir) return;
	const { buildDir } = state.resolvedPaths;
	const { compileVue } = await import('../build/compileVue');
	const { build: bunBuild } = await import('bun');
	const clientRoot = await computeClientRoot(state.resolvedPaths);

	const {
		vueServerPaths,
		vueIndexPaths,
		vueClientPaths,
		vueCssPaths,
		vueSpaRoutesBySource
	} = await compileVue(
		vueFiles,
		vueDir,
		true,
		getStyleTransformConfig(state.config)
	);

	const serverEntries = [...vueServerPaths];
	const clientEntries = [...vueIndexPaths, ...vueClientPaths];
	const cssOutDir = join(
		buildDir,
		state.resolvedPaths.assetsDir
			? basename(state.resolvedPaths.assetsDir)
			: 'assets',
		'css'
	);

	const { serverRoot, serverOutDir } = await computeServerOutPaths(
		state.resolvedPaths,
		'vue'
	);
	const serverExternals = await getServerBundleExternals();
	const serverExternalsPlugins = await getServerBundleExternalsPlugins(
		state.config
	);
	const clientVendorPaths = await getClientVendorPaths();

	const [serverResult, clientResult, cssResult] = await Promise.all([
		serverEntries.length > 0
			? bunBuild({
					entrypoints: serverEntries,
					external: serverExternals,
					format: 'esm',
					naming: '[dir]/[name].[hash].[ext]',
					outdir: serverOutDir,
					plugins: [
						...serverExternalsPlugins,
						createStylePreprocessorPlugin(
							getStyleTransformConfig(state.config)
						)
					],
					root: serverRoot,
					sourcemap: 'inline',
					target: 'bun',
					throw: false
				})
			: undefined,
		clientEntries.length > 0
			? bunBuild({
					entrypoints: clientEntries,
					external: Object.keys(clientVendorPaths),
					format: 'esm',
					naming: '[dir]/[name].[hash].[ext]',
					outdir: buildDir,
					plugins: [
						...(await getMissingClientFrameworkPlugins(config)),
						createStylePreprocessorPlugin(
							getStyleTransformConfig(state.config)
						)
					],
					root: clientRoot,
					sourcemap: 'inline',
					...resolveBrowserBuildMode(true),
					target: 'browser',
					throw: false
				})
			: undefined,
		// Vue's scoped CSS is collected by compileVue into a per-page
		// `vue-example-compiled.css` and the initial build hashes it
		// via a separate `bun build` over `vueCssPaths`. Without the
		// same step here, a `<style scoped>` edit produces a fresh
		// intermediate file on disk but the manifest's
		// `*CompiledCSS` entry still points at the original hashed
		// bundle — the served stylesheet stays frozen.
		vueCssPaths.length > 0
			? bunBuild({
					entrypoints: vueCssPaths,
					naming: '[name].[hash].[ext]',
					outdir: cssOutDir,
					plugins: [
						createStylePreprocessorPlugin(
							getStyleTransformConfig(state.config)
						)
					],
					...resolveBrowserBuildMode(true),
					target: 'browser',
					throw: false
				})
			: undefined
	]);

	logBundleFailure('vue server', serverResult);
	logBundleFailure('vue client', clientResult);
	logBundleFailure('vue css', cssResult);
	await rewriteClientVendorImports(clientResult, clientVendorPaths);
	await handleClientManifestUpdate(state, clientResult, buildDir);
	await handleClientManifestUpdate(state, cssResult, buildDir);
	await copyVueServerSiblingCss(state, serverResult, cssResult);
	// The server bundle last: a request renders it only once its client
	// index and its CSS sidecar are in place. Pointing the manifest at it
	// first served the new page without its styles until the rest landed
	// (seconds, under load) — and cached that miss.
	handleServerManifestUpdate(state, serverResult);
	await pruneStaleHashedSiblings(serverResult?.outputs);
	await pruneStaleHashedSiblings(clientResult?.outputs);
	await pruneStaleHashedSiblings(cssResult?.outputs);

	// The rebuilt SPA pages' SSR bundles live under fresh hashes — rewrite
	// each page's `.spa.json` beside the new bundle (the boot-time copy sits
	// next to the OLD hashed name) and update the manifest pointer. Children
	// outside this batch resolve through the live manifest. Then drop the
	// runtime's side-manifest/CSS caches, which are never re-validated by
	// design (prod artifacts are immutable) and would otherwise keep serving
	// boot-time CSS in SSR until the process restarted.
	if (vueSpaRoutesBySource.size > 0) {
		const spaManifestEntries = await writeSpaSideManifests(
			vueSpaRoutesBySource,
			(pascalName) => {
				const fromManifest = state.manifest[pascalName];

				return typeof fromManifest === 'string' &&
					isAbsolute(fromManifest) &&
					fromManifest.endsWith('.js')
					? fromManifest
					: undefined;
			}
		);
		Object.assign(state.manifest, spaManifestEntries);
	}
	clearDevSsrCssCaches();

	// Bandaid for Bun.build not chaining through input inline
	// sourcemaps (docs/BUN_SOURCEMAP_CHAIN_BUG.md). The intermediate
	// `.absolutejs/generated/vue/.../X.js` files carry inline maps
	// pointing back to their `.vue` source from `compileVue`;
	// `Bun.build` emits a map to those intermediates but stops
	// there. Post-process every Vue server bundle to walk the chain.
	if (serverResult?.success) {
		const { chainBundleInlineSourcemap } =
			await import('../build/chainInlineSourcemaps');
		for (const out of serverResult.outputs) {
			if (out.path.endsWith('.js')) chainBundleInlineSourcemap(out.path);
		}
	}
	if (clientResult?.success) {
		const { chainBundleInlineSourcemap } =
			await import('../build/chainInlineSourcemaps');
		for (const out of clientResult.outputs) {
			if (out.path.endsWith('.js')) chainBundleInlineSourcemap(out.path);
		}
	}

	broadcastToClients(state, {
		data: { manifest: state.manifest },
		type: 'vue-tier-zero-ssr-rebuild-complete'
	});
};

const scheduleVueBundleRebuild = (
	state: HMRState,
	vueFiles: string[],
	config: BuildConfig
) => {
	state.pendingBundleRebuilds.add('vue');
	const ctx = getOrCreateBundleCtx(vueBundleState, state);
	for (const file of vueFiles) ctx.pendingFiles.add(file);

	// A failed rebuild (e.g. a syntax error saved mid-edit) must not eat its
	// batch — requeue so the next scheduled drive retries these files
	// alongside whatever changed since. Silently dropping them left the
	// served bundles stale until the file was edited again.
	const runBatch = async (filesSnapshot: string[]) => {
		try {
			await runVueBundleRebuild(state, filesSnapshot, config);

			return true;
		} catch (error) {
			requeueFailedBundleBatch(ctx, filesSnapshot, 'vue', error);

			return false;
		}
	};

	const drive = async () => {
		try {
			while (true) {
				ctx.pending = false;
				const filesSnapshot = Array.from(ctx.pendingFiles);
				ctx.pendingFiles.clear();
				if (filesSnapshot.length === 0) break;
				const succeeded = await runBatch(filesSnapshot);
				if (!succeeded || !ctx.pending) break;
			}
		} finally {
			ctx.inFlight = null;
			if (
				!ctx.debounceTimer &&
				!ctx.debouncedPromise &&
				!ctx.pending &&
				ctx.pendingFiles.size === 0
			)
				state.pendingBundleRebuilds.delete('vue');
		}
	};

	const fire = () => {
		ctx.debounceTimer = null;
		const resolveFn = ctx.debouncedResolve;
		ctx.debouncedResolve = null;
		ctx.debouncedPromise = null;
		if (ctx.inFlight) {
			ctx.pending = true;
			void ctx.inFlight.then(resolveFn, resolveFn);

			return;
		}
		ctx.inFlight = drive();
		void ctx.inFlight.then(resolveFn, resolveFn);
	};

	return ({ immediate = false } = {}) => {
		if (!ctx.debouncedPromise) {
			ctx.debouncedPromise = new Promise((resolve) => {
				ctx.debouncedResolve = resolve;
			});
		}
		const scheduled = ctx.debouncedPromise;
		if (ctx.debounceTimer) clearTimeout(ctx.debounceTimer);
		ctx.debounceTimer = null;
		// `immediate`: a route edit, which the route table publishes only once
		// the SSR bundle renders it (see `rebuildSsrForRouteChanges`).
		if (immediate) fire();
		else ctx.debounceTimer = setTimeout(fire, VUE_BUNDLE_DEBOUNCE_MS);

		return scheduled;
	};
};

const handleVueFastPath = async (
	state: HMRState,
	config: BuildConfig,
	filesToRebuild: string[],
	startTime: number,
	onRebuildComplete: (result: {
		manifest: Record<string, string>;
		hmrState: HMRState;
	}) => void
) => {
	const vueFiles = filesToRebuild.filter(
		(file) =>
			file.endsWith('.vue') &&
			detectFramework(file, state.resolvedPaths) === 'vue'
	);

	// For non-.vue files (composables, utilities) in the Vue directory,
	// find importing .vue files via the dependency graph and reload those.
	const nonVueFiles = filesToRebuild.filter(
		(file) =>
			!file.endsWith('.vue') &&
			detectFramework(file, state.resolvedPaths) === 'vue'
	);
	collectAffectedVueFiles(state, nonVueFiles, vueFiles);

	// O(1) fast path: Vue HMR runtime swaps components in place.
	// Handles ALL changed files in the batch.
	if (vueFiles.length > 0) {
		return handleVueModuleServerPath(
			state,
			vueFiles,
			nonVueFiles,
			config,
			startTime,
			onRebuildComplete
		);
	}

	// Bundled fallback
	onRebuildComplete({ hmrState: state, manifest: state.manifest });

	return state.manifest;
};

const EMBER_PAGE_EXTENSIONS = ['.gts', '.gjs', '.ts', '.js'] as const;

const collectAllEmberPages = async (emberPagesPath: string) => {
	const { readdir } = await import('node:fs/promises');
	try {
		const entries = await readdir(emberPagesPath, {
			recursive: true,
			withFileTypes: true
		});

		return entries
			.filter(
				(entry) =>
					entry.isFile() &&
					EMBER_PAGE_EXTENSIONS.some((ext) =>
						entry.name.endsWith(ext)
					)
			)
			.map((entry) => resolvePath(emberPagesPath, entry.name));
	} catch {
		return [];
	}
};

const handleEmberFastPath = async (
	state: HMRState,
	config: BuildConfig,
	filesToRebuild: string[],
	startTime: number,
	onRebuildComplete: (result: {
		manifest: Record<string, string>;
		hmrState: HMRState;
	}) => void
) => {
	const emberDir = config.emberDirectory ?? '';
	const emberFiles = filesToRebuild.filter(
		(file) => detectFramework(file, state.resolvedPaths) === 'ember'
	);

	if (emberFiles.length === 0 || !emberDir) {
		onRebuildComplete({ hmrState: state, manifest: state.manifest });

		return state.manifest;
	}

	// Recompile pages whose bundle includes the edited file. compileEmber
	// re-emits self-contained server bundles into
	// <emberDir>/generated/server/<Name>.js (a stable path the manifest
	// already points to from the initial build), so we just need to mark
	// SSR dirty + bust the page handler's import cache. The browser then
	// does a full reload and gets the fresh HTML.
	//
	// Page-level granularity: edits to a non-page file (e.g. a shared
	// component) currently rebuild every page, since Phase 1.5 doesn't
	// track which page imports which component. Phase 3 will narrow this
	// via dependency-graph lookup.
	const emberPagesPath = resolvePath(emberDir, 'pages');
	const directPageEntries = emberFiles.filter((file) =>
		resolvePath(file).startsWith(emberPagesPath)
	);
	const allPageEntries =
		directPageEntries.length > 0
			? directPageEntries
			: await collectAllEmberPages(emberPagesPath);

	if (allPageEntries.length === 0) {
		onRebuildComplete({ hmrState: state, manifest: state.manifest });

		return state.manifest;
	}

	const { compileEmber } = await import('../build/compileEmber');
	const { serverPaths } = await compileEmber(
		allPageEntries,
		emberDir,
		process.cwd(),
		true
	);

	for (const serverPath of serverPaths) {
		const fileBase = basename(serverPath, '.js');
		state.manifest[toPascal(fileBase)] = resolvePath(serverPath);
	}

	const { invalidateEmberSsrCache } = await import('../ember');
	invalidateEmberSsrCache();

	const duration = Date.now() - startTime;
	const [primary] = emberFiles;
	if (primary) {
		state.lastHmrPath = relative(process.cwd(), primary).replace(
			/\\/g,
			'/'
		);
		state.lastHmrFramework = 'ember';
		logHmrUpdate(primary, 'ember', duration);
	}

	// Phase 1.5 ships full-reload HMR only — Glimmer state is lost on
	// reload, but the edit-save-see-it-update loop works. Phase 3 will
	// add component-level swap with @tracked state preservation.
	broadcastToClients(state, {
		data: {
			affectedPages: allPageEntries,
			framework: 'ember',
			manifest: state.manifest,
			serverDuration: duration,
			sourceFile: primary
		},
		type: 'full-reload'
	});

	onRebuildComplete({ hmrState: state, manifest: state.manifest });

	return state.manifest;
};

const collectModuleUpdatesForFramework = (
	framework: string,
	filesToRebuild: string[],
	manifest: Record<string, string>,
	state: HMRState
) => {
	const frameworkFiles = filesToRebuild.filter(
		(file) => detectFramework(file, state.resolvedPaths) === framework
	);

	if (frameworkFiles.length === 0) {
		return [];
	}

	return createModuleUpdates(
		frameworkFiles,
		framework,
		manifest,
		state.resolvedPaths
	);
};

const collectAllModuleUpdates = (
	affectedFrameworks: string[],
	filesToRebuild: string[],
	manifest: Record<string, string>,
	state: HMRState
) => {
	const allModuleUpdates: ModuleUpdate[] = [];

	affectedFrameworks.forEach((framework) => {
		const moduleUpdates = collectModuleUpdatesForFramework(
			framework,
			filesToRebuild,
			manifest,
			state
		);
		moduleUpdates.forEach((update) => {
			if (update) {
				allModuleUpdates.push(update);
			}
		});
	});

	return allModuleUpdates;
};

const handleReactHMR = async (
	state: HMRState,
	affectedFrameworks: string[],
	filesToRebuild: string[],
	manifest: Record<string, string>,
	duration: number
) => {
	if (
		!affectedFrameworks.includes('react') ||
		!state.resolvedPaths.reactDir
	) {
		return;
	}

	const reactFiles = filesToRebuild.filter(
		(file) => detectFramework(file, state.resolvedPaths) === 'react'
	);

	if (reactFiles.length === 0) {
		return;
	}

	const reactPageFiles = reactFiles.filter((file) =>
		file.replace(/\\/g, '/').includes('/pages/')
	);
	const sourceFiles = reactPageFiles.length > 0 ? reactPageFiles : reactFiles;
	const [primarySource] = sourceFiles;

	try {
		// BUN-REACT-REFRESH-LEGACY: stock-Bun support check, as above.
		const {
			isReactFastRefreshSupported,
			warnIfReactFastRefreshUnsupported
		} = await import('./moduleServer');
		warnIfReactFastRefreshUnsupported();
		await handleReactModuleServerPath(
			state,
			reactFiles,
			Date.now() - duration,
			isReactFastRefreshSupported(),
			() => undefined
		);
	} catch (err) {
		logHmrUpdate(primarySource ?? reactFiles[0] ?? '', 'react', duration);
		broadcastToClients(state, {
			data: {
				framework: 'react',
				hasComponentChanges: true,
				hasCSSChanges: reactFiles.some(isStylePath),
				manifest,
				primarySource,
				serverDuration: duration,
				sourceFiles
			},
			type: 'react-update'
		});
		console.error(
			'[hmr] react live update failed:',
			err instanceof Error ? err.message : err
		);
		sendTelemetryEvent('hmr:error', {
			framework: 'react',
			message: err instanceof Error ? err.message : String(err)
		});
	}
};

const handleScriptUpdate = (
	state: HMRState,
	scriptFile: string,
	manifest: Record<string, string>,
	framework: string,
	duration: number
) => {
	const scriptBaseName = basename(scriptFile).replace(
		/\.(ts|js|tsx|jsx)$/,
		''
	);
	const pascalName = toPascal(scriptBaseName);
	const scriptPath = manifest[pascalName] || null;

	if (!scriptPath) {
		logWarn(`Script not found in manifest: ${pascalName}`);

		return;
	}

	logScriptUpdate(scriptFile, framework, duration);
	broadcastToClients(state, {
		data: {
			framework,
			manifest,
			scriptPath,
			serverDuration: duration,
			sourceFile: scriptFile
		},
		type: 'script-update'
	});
};

const isScriptFile = (file: string) =>
	(file.endsWith('.ts') ||
		file.endsWith('.js') ||
		file.endsWith('.tsx') ||
		file.endsWith('.jsx')) &&
	file.replace(/\\/g, '/').includes('/scripts/');

const resolveIslandDefinitionSource = (
	definition: { buildReference: { source: string } | null },
	buildInfo: { resolvedRegistryPath: string },
	islandFiles: Set<string>
) => {
	const { buildReference } = definition;
	if (!buildReference?.source) {
		return;
	}

	islandFiles.add(
		resolvePath(
			resolveIslandSourceFile(
				buildInfo.resolvedRegistryPath,
				buildReference.source
			)
		)
	);
};

const resolveIslandSourceFiles = async (config: BuildConfig) => {
	const registryPath = config.islands?.registry;
	if (!registryPath) {
		return new Set<string>();
	}

	const buildInfo = await loadIslandRegistryBuildInfo(registryPath);
	const islandFiles = new Set<string>([
		resolvePath(buildInfo.resolvedRegistryPath)
	]);

	for (const definition of buildInfo.definitions) {
		resolveIslandDefinitionSource(definition, buildInfo, islandFiles);
	}

	return islandFiles;
};

const didStaticPagesNeedIslandRefresh = async (
	config: BuildConfig,
	filesToRebuild: string[]
) => {
	const islandFiles = await resolveIslandSourceFiles(config);
	if (islandFiles.size === 0) {
		return false;
	}

	return filesToRebuild.some((file) => islandFiles.has(resolvePath(file)));
};

/* The registry entries whose component file is in this batch. A batch holds
 * the edited file plus everything that imports it, so an edit to a helper an
 * island imports lists that island here too. */
const collectChangedIslands = async (
	config: BuildConfig,
	filesToRebuild: string[]
) => {
	const registryPath = config.islands?.registry;
	if (!registryPath) return [];
	const buildInfo = await loadIslandRegistryBuildInfo(registryPath);
	const changedFiles = new Set(
		filesToRebuild.map((file) => resolvePath(file))
	);

	return buildInfo.definitions.filter((definition) => {
		const source = definition.buildReference?.source;
		if (!source) return false;

		return changedFiles.has(
			resolvePath(
				resolveIslandSourceFile(buildInfo.resolvedRegistryPath, source)
			)
		);
	});
};

/* The files of an island batch that also reach a page some other way than
 * through the island registry (an island component a page imports directly,
 * or the page itself). Only those need their framework's fast path; for the
 * rest the island update is the whole story, and e.g. the Vue fast path
 * fails on a component outside the Vue directory. */
const filterFilesReachingPages = async (
	state: HMRState,
	config: BuildConfig,
	files: string[]
) => {
	const islandFiles = await resolveIslandSourceFiles(config);

	return files.filter((file) => {
		const resolvedFile = resolvePath(file);
		const dependents = getAffectedFiles(
			state.dependencyGraph,
			resolvedFile
		).filter((dependent) => dependent !== resolvedFile);
		if (dependents.length === 0) return !islandFiles.has(resolvedFile);

		return dependents.some((dependent) => !islandFiles.has(dependent));
	});
};

const isRegistryEdit = (state: HMRState, config: BuildConfig) => {
	const registryPath = config.islands?.registry;
	if (!registryPath) return false;

	return state.lastUserEditedFiles?.has(resolvePath(registryPath)) === true;
};

const broadcastIslandFullReload = (
	state: HMRState,
	affectedPages: string[],
	manifest: Record<string, string>,
	serverDuration: number,
	sourceFile: string | undefined
) => {
	const affectedFrameworks = [
		...new Set(
			affectedPages
				.map((page) => detectFramework(page, state.resolvedPaths))
				.filter((framework) => framework !== 'ignored')
		)
	];

	broadcastToClients(state, {
		data: {
			affectedFrameworks,
			affectedPages,
			framework: 'islands',
			manifest,
			serverDuration,
			sourceFile
		},
		type: 'full-reload'
	});
};

const handleIslandSourceReload = async (
	state: HMRState,
	config: BuildConfig,
	filesToRebuild: string[],
	manifest: Record<string, string>,
	serverDuration: number
) => {
	const shouldReload = await didStaticPagesNeedIslandRefresh(
		config,
		filesToRebuild
	);
	if (!shouldReload) {
		return false;
	}

	// Server renders of islands compile and cache each component once; drop
	// those copies so the next request renders the edited component and
	// matches the rebuilt client bundle.
	bumpIslandServerGeneration();
	setCurrentPageIslandMetadata(await loadPageIslandMetadata(config));
	const [sourceFile] = filesToRebuild;

	// An edited registry can add, remove or rename islands: reload the pages
	// that render any island.
	if (isRegistryEdit(state, config)) {
		const pagesWithIslands = [...getCurrentPageIslandMetadata().values()]
			.filter((metadata) => metadata.islands.length > 0)
			.map((metadata) => metadata.pagePath);
		if (pagesWithIslands.length > 0)
			broadcastIslandFullReload(
				state,
				pagesWithIslands,
				manifest,
				serverDuration,
				sourceFile
			);

		return true;
	}

	// Every open page re-imports the rebuilt bundle of each changed island it
	// renders and re-mounts that island in place (src/client/islandRuntime.ts).
	// Pages that render none of them ignore the message; a page that imports
	// the component directly is updated by its framework's fast path, which
	// runs after this.
	const changedIslands = await collectChangedIslands(config, filesToRebuild);
	const islands = changedIslands.flatMap(({ component, framework }) => {
		const modulePath = manifest[getIslandManifestKey(framework, component)];
		const stylePath =
			manifest[getIslandStyleManifestKey(framework, component)];

		return modulePath
			? [{ component, framework, modulePath, stylePath }]
			: [];
	});
	if (islands.length === 0) return true;

	logHmrUpdate(
		relative(process.cwd(), sourceFile ?? ''),
		'islands',
		serverDuration
	);
	broadcastToClients(state, {
		data: {
			islands,
			serverDuration,
			sourceFile
		},
		type: 'island-update'
	});

	return true;
};

const handleHTMLScriptHMR = (
	state: HMRState,
	filesToRebuild: string[],
	manifest: Record<string, string>,
	duration: number
) => {
	if (!state.resolvedPaths.htmlDir) {
		return;
	}

	const htmlFrameworkFiles = filesToRebuild.filter(
		(file) => detectFramework(file, state.resolvedPaths) === 'html'
	);

	if (htmlFrameworkFiles.length === 0) {
		return;
	}

	const scriptFiles = htmlFrameworkFiles.filter(isScriptFile);
	const htmlPageFiles = htmlFrameworkFiles.filter((file) =>
		file.endsWith('.html')
	);

	if (scriptFiles.length === 0 || htmlPageFiles.length > 0) {
		return;
	}

	scriptFiles.forEach((scriptFile) => {
		handleScriptUpdate(state, scriptFile, manifest, 'html', duration);
	});
};

/* The static pages to live-update for a batch of edited files. An edited
 * page updates itself. An edited partial or layout (any other .html file,
 * e.g. html/partials/header.html) isn't a page: every page in
 * `sourcePagesDir` that includes it, directly or through another include,
 * updates instead (htmlIncludes.ts). */
const resolveStaticPageTargets = async (
	files: string[],
	sourcePagesDir: string
) => {
	const pagesDir = resolvePath(sourcePagesDir);
	const htmlFiles = files
		.filter((file) => file.endsWith('.html'))
		.map((file) => resolvePath(file));
	const pages = htmlFiles.filter((file) => dirname(file) === pagesDir);
	const partials = new Set(
		htmlFiles.filter((file) => dirname(file) !== pagesDir)
	);
	if (partials.size === 0) return pages;

	const { collectHtmlIncludeDependencies } =
		await import('../build/htmlIncludes');
	const including = (await scanEntryPoints(pagesDir, '*.html')).filter(
		(page) =>
			collectHtmlIncludeDependencies(page).some((dependency) =>
				partials.has(dependency)
			)
	);

	return [...new Set([...pages, ...including])];
};

const computeOutputPagesDir = (
	state: HMRState,
	config: BuildConfig,
	framework: 'html' | 'htmx'
) => {
	const isSingle =
		!config.reactDirectory &&
		!config.svelteDirectory &&
		!config.vueDirectory &&
		(framework === 'html' ? !config.htmxDirectory : !config.htmlDirectory);

	if (isSingle) {
		return resolvePath(state.resolvedPaths.buildDir, 'pages');
	}

	const dirName =
		framework === 'html'
			? basename(config.htmlDirectory ?? 'html')
			: basename(config.htmxDirectory ?? 'htmx');

	return resolvePath(state.resolvedPaths.buildDir, dirName, 'pages');
};

const processHtmlPageUpdate = async (
	state: HMRState,
	pageFile: string,
	builtHtmlPagePath: string,
	manifest: Record<string, string>,
	duration: number
) => {
	try {
		const { handleHTMLUpdate } = await import('./simpleHTMLHMR');
		const newHTML = await handleHTMLUpdate(builtHtmlPagePath);

		if (!newHTML) {
			return;
		}

		logHmrUpdate(pageFile, 'html', duration);
		broadcastToClients(state, {
			data: {
				framework: 'html',
				html: newHTML,
				manifest,
				serverDuration: duration,
				sourceFile: builtHtmlPagePath
			},
			type: 'html-update'
		});
	} catch (err) {
		console.error(
			'[hmr] html live update failed:',
			err instanceof Error ? err.message : err
		);
		sendTelemetryEvent('hmr:error', {
			framework: 'html',
			message: err instanceof Error ? err.message : String(err)
		});
	}
};

const handleHTMLPageHMR = async (
	state: HMRState,
	config: BuildConfig,
	filesToRebuild: string[],
	manifest: Record<string, string>,
	duration: number
) => {
	if (!state.resolvedPaths.htmlDir) {
		return;
	}

	const shouldRefreshFromIslandChange = await didStaticPagesNeedIslandRefresh(
		config,
		filesToRebuild
	);
	const htmlFrameworkFiles = filesToRebuild.filter(
		(file) => detectFramework(file, state.resolvedPaths) === 'html'
	);
	const htmlPageFiles = await resolveStaticPageTargets(
		filesToRebuild,
		join(state.resolvedPaths.htmlDir, 'pages')
	);

	if (
		htmlFrameworkFiles.length === 0 &&
		htmlPageFiles.length === 0 &&
		!shouldRefreshFromIslandChange
	) {
		return;
	}

	const outputHtmlPages = computeOutputPagesDir(state, config, 'html');
	const shouldRefreshAllPages =
		htmlPageFiles.length === 0 && shouldRefreshFromIslandChange;
	const pageFilesToUpdate = shouldRefreshAllPages
		? await scanEntryPoints(outputHtmlPages, '*.html')
		: htmlPageFiles;

	await runSequentially(pageFilesToUpdate, async (pageFile) => {
		const htmlPageName = basename(pageFile);
		const builtHtmlPagePath = resolvePath(outputHtmlPages, htmlPageName);
		await processHtmlPageUpdate(
			state,
			pageFile,
			builtHtmlPagePath,
			manifest,
			duration
		);
	});
};

const handleVueCssOnlyUpdate = (
	state: HMRState,
	vueCssFiles: string[],
	manifest: Record<string, string>,
	duration: number
) => {
	const [cssFile] = vueCssFiles;
	if (!cssFile) {
		return;
	}

	const cssBaseName = basename(getStyleBaseName(cssFile));
	const cssPascalName = toPascal(cssBaseName);
	const cssKey = `${cssPascalName}CSS`;
	const cssUrl = manifest[cssKey] || null;

	logCssUpdate(cssFile, 'vue', duration);
	broadcastToClients(state, {
		data: {
			cssBaseName,
			cssUrl,
			framework: 'vue',
			manifest,
			serverDuration: duration,
			sourceFile: cssFile,
			updateType: 'css-only'
		},
		type: 'vue-update'
	});
};

const broadcastVueStyleOnly = (
	state: HMRState,
	vuePagePath: string,
	baseName: string,
	cssUrl: string | null,
	hmrId: string,
	manifest: Record<string, string>,
	duration: number
) => {
	logCssUpdate(vuePagePath, 'vue', duration);
	broadcastToClients(state, {
		data: {
			changeType: 'style-only',
			cssBaseName: baseName,
			cssUrl,
			framework: 'vue',
			hmrId,
			manifest,
			serverDuration: duration,
			sourceFile: vuePagePath,
			updateType: 'css-only'
		},
		type: 'vue-update'
	});
};

const broadcastVueFullUpdate = (
	state: HMRState,
	vuePagePath: string,
	changeType: string,
	cssUrl: string | null,
	hmrId: string,
	manifest: Record<string, string>,
	pascalName: string,
	duration: number
) => {
	const componentPath = manifest[`${pascalName}Client`] || null;

	logHmrUpdate(vuePagePath, 'vue', duration);
	broadcastToClients(state, {
		data: {
			changeType,
			componentPath,
			cssUrl,
			framework: 'vue',
			hmrId,
			html: null,
			manifest,
			serverDuration: duration,
			sourceFile: vuePagePath,
			updateType: 'full'
		},
		type: 'vue-update'
	});
};

const broadcastVuePageChange = async (
	state: HMRState,
	config: BuildConfig,
	vuePagePath: string,
	manifest: Record<string, string>,
	duration: number
) => {
	const fileName = basename(vuePagePath);
	const baseName = fileName.replace(/\.vue$/, '');
	const pascalName = toPascal(baseName);

	const vueRoot = config.vueDirectory;
	const hmrId = vueRoot
		? relative(vueRoot, vuePagePath)
				.replace(/\\/g, '/')
				.replace(/\.vue$/, '')
		: baseName;

	const cssKey = `${pascalName}CSS`;
	const cssUrl = manifest[cssKey] || null;

	const { vueHmrMetadata } = await import('../build/compileVue');
	const hmrMeta = vueHmrMetadata.get(resolvePath(vuePagePath));
	const changeType = hmrMeta?.changeType ?? 'full';

	if (changeType === 'style-only') {
		broadcastVueStyleOnly(
			state,
			vuePagePath,
			baseName,
			cssUrl,
			hmrId,
			manifest,
			duration
		);

		return;
	}

	broadcastVueFullUpdate(
		state,
		vuePagePath,
		changeType,
		cssUrl,
		hmrId,
		manifest,
		pascalName,
		duration
	);
};

const processVuePageUpdate = async (
	state: HMRState,
	config: BuildConfig,
	vuePagePath: string,
	manifest: Record<string, string>,
	duration: number
) => {
	try {
		await broadcastVuePageChange(
			state,
			config,
			vuePagePath,
			manifest,
			duration
		);
	} catch (err) {
		console.error(
			'[hmr] vue live update failed:',
			err instanceof Error ? err.message : err
		);
		sendTelemetryEvent('hmr:error', {
			framework: 'vue',
			message: err instanceof Error ? err.message : String(err)
		});
	}
};

const handleVueHMR = async (
	state: HMRState,
	config: BuildConfig,
	filesToRebuild: string[],
	manifest: Record<string, string>,
	duration: number
) => {
	if (!config.vueDirectory) {
		return;
	}

	const vueFiles = filesToRebuild.filter(
		(file) => detectFramework(file, state.resolvedPaths) === 'vue'
	);

	if (vueFiles.length === 0) {
		return;
	}

	const vueComponentFiles = vueFiles.filter((file) => file.endsWith('.vue'));
	const vueCssFiles = vueFiles.filter(isStylePath);
	const isCssOnlyChange =
		vueComponentFiles.length === 0 && vueCssFiles.length > 0;

	const vuePageFiles = vueFiles.filter((file) =>
		file.replace(/\\/g, '/').includes('/pages/')
	);
	const pagesToUpdate =
		vuePageFiles.length > 0 ? vuePageFiles : vueComponentFiles;

	if (isCssOnlyChange && vueCssFiles.length > 0) {
		handleVueCssOnlyUpdate(state, vueCssFiles, manifest, duration);
	}

	await runSequentially(pagesToUpdate, (vuePagePath) =>
		processVuePageUpdate(state, config, vuePagePath, manifest, duration)
	);
};

const handleSvelteCssOnlyUpdate = (
	state: HMRState,
	svelteCssFiles: string[],
	manifest: Record<string, string>,
	duration: number
) => {
	const [cssFile] = svelteCssFiles;
	if (!cssFile) {
		return;
	}

	const cssBaseName = basename(getStyleBaseName(cssFile));
	const cssPascalName = toPascal(cssBaseName);
	const cssKey = `${cssPascalName}CSS`;
	const cssUrl = manifest[cssKey] || null;

	logCssUpdate(cssFile, 'svelte', duration);
	broadcastToClients(state, {
		data: {
			cssBaseName,
			cssUrl,
			framework: 'svelte',
			manifest,
			serverDuration: duration,
			sourceFile: cssFile,
			updateType: 'css-only'
		},
		type: 'svelte-update'
	});
};

const broadcastSveltePageUpdate = (
	state: HMRState,
	sveltePagePath: string,
	manifest: Record<string, string>,
	duration: number
) => {
	try {
		const fileName = basename(sveltePagePath);
		const baseName = fileName.replace(/\.svelte$/, '');
		const pascalName = toPascal(baseName);
		const cssKey = `${pascalName}CSS`;
		const cssUrl = manifest[cssKey] || null;

		logHmrUpdate(sveltePagePath, 'svelte', duration);
		broadcastToClients(state, {
			data: {
				cssBaseName: baseName,
				cssUrl,
				framework: 'svelte',
				html: null,
				manifest,
				serverDuration: duration,
				sourceFile: sveltePagePath,
				updateType: 'full'
			},
			type: 'svelte-update'
		});
	} catch (err) {
		console.error(
			'[hmr] svelte live update failed:',
			err instanceof Error ? err.message : err
		);
		sendTelemetryEvent('hmr:error', {
			framework: 'svelte',
			message: err instanceof Error ? err.message : String(err)
		});
	}
};

const handleSvelteHMR = (
	state: HMRState,
	config: BuildConfig,
	filesToRebuild: string[],
	manifest: Record<string, string>,
	duration: number
) => {
	if (!config.svelteDirectory) {
		return;
	}

	const svelteFiles = filesToRebuild.filter(
		(file) => detectFramework(file, state.resolvedPaths) === 'svelte'
	);

	if (svelteFiles.length === 0) {
		return;
	}

	const svelteComponentFiles = svelteFiles.filter((file) =>
		file.endsWith('.svelte')
	);
	const svelteCssFiles = svelteFiles.filter(isStylePath);
	const isCssOnlyChange =
		svelteComponentFiles.length === 0 && svelteCssFiles.length > 0;

	const sveltePageFiles = svelteFiles.filter((file) =>
		file.replace(/\\/g, '/').includes('/pages/')
	);
	const pagesToUpdate =
		sveltePageFiles.length > 0 ? sveltePageFiles : svelteComponentFiles;

	if (isCssOnlyChange && svelteCssFiles.length > 0) {
		handleSvelteCssOnlyUpdate(state, svelteCssFiles, manifest, duration);
	}

	// Skip pages the surgical fast path already swapped in place this cycle.
	// Re-broadcasting a `svelte-update` for them hits the client's bundled
	// fallback (no `pageModuleUrl`), which re-bootstraps the component tree
	// and discards the state the surgical pass just preserved.
	const surgicallyHandled = state.svelteSurgicallyHandled;
	pagesToUpdate
		.filter(
			(sveltePagePath) =>
				!surgicallyHandled?.has(resolvePath(sveltePagePath))
		)
		.forEach((sveltePagePath) => {
			broadcastSveltePageUpdate(
				state,
				sveltePagePath,
				manifest,
				duration
			);
		});
};

const handleAngularCssOnlyUpdate = (
	state: HMRState,
	angularCssFiles: string[],
	manifest: Record<string, string>,
	duration: number
) => {
	const [cssFile] = angularCssFiles;
	if (!cssFile) {
		return;
	}

	const cssBaseName = basename(getStyleBaseName(cssFile));
	const cssPascalName = toPascal(cssBaseName);
	const cssKey = `${cssPascalName}CSS`;
	const cssUrl = manifest[cssKey] || null;

	logCssUpdate(cssFile, 'angular', duration);
	broadcastToClients(state, {
		data: {
			cssBaseName,
			cssUrl,
			framework: 'angular',
			manifest,
			serverDuration: duration,
			sourceFile: cssFile,
			updateType: 'style'
		},
		type: 'angular-update'
	});
};

/* Stripped-down post-bundle handler. The proto-swap branch is
 * gone — all component HMR routes through the tiered dispatch in
 * `handleAngularFastPath` (Tier 0 surgical / Tier 1 re-bootstrap).
 * The only path that stays here is global-stylesheet hot-swap for
 * non-component CSS files, which the dependency graph still routes
 * through the angular handler when they're imported by a component. */
const handleAngularHMR = (
	state: HMRState,
	config: BuildConfig,
	filesToRebuild: string[],
	manifest: Record<string, string>,
	duration: number
) => {
	if (!config.angularDirectory) return;

	const angularFiles = filesToRebuild.filter(
		(file) => detectFramework(file, state.resolvedPaths) === 'angular'
	);
	if (angularFiles.length === 0) return;

	const angularCssFiles = angularFiles.filter(isStylePath);
	const isCssOnlyChange =
		angularFiles.every(isStylePath) && angularCssFiles.length > 0;
	if (isCssOnlyChange) {
		handleAngularCssOnlyUpdate(state, angularCssFiles, manifest, duration);
	}
};

const handleHTMXScriptHMR = (
	state: HMRState,
	filesToRebuild: string[],
	manifest: Record<string, string>,
	duration: number
) => {
	if (!state.resolvedPaths.htmxDir) {
		return;
	}

	const htmxFrameworkFiles = filesToRebuild.filter(
		(file) => detectFramework(file, state.resolvedPaths) === 'htmx'
	);

	if (htmxFrameworkFiles.length === 0) {
		return;
	}

	const htmxScriptFiles = htmxFrameworkFiles.filter(isScriptFile);
	const htmxHtmlFiles = htmxFrameworkFiles.filter((file) =>
		file.endsWith('.html')
	);

	if (htmxScriptFiles.length === 0 || htmxHtmlFiles.length > 0) {
		return;
	}

	htmxScriptFiles.forEach((scriptFile) => {
		handleScriptUpdate(state, scriptFile, manifest, 'htmx', duration);
	});
};

const processHtmxPageUpdate = async (
	state: HMRState,
	htmxPageFile: string,
	builtHtmxPagePath: string,
	manifest: Record<string, string>,
	duration: number
) => {
	try {
		const { handleHTMXUpdate } = await import('./simpleHTMXHMR');
		const newHTML = await handleHTMXUpdate(builtHtmxPagePath);

		if (!newHTML) {
			return;
		}

		logHmrUpdate(htmxPageFile, 'htmx', duration);
		broadcastToClients(state, {
			data: {
				framework: 'htmx',
				html: newHTML,
				manifest,
				serverDuration: duration,
				sourceFile: builtHtmxPagePath
			},
			type: 'htmx-update'
		});
	} catch (err) {
		console.error(
			'[hmr] htmx live update failed:',
			err instanceof Error ? err.message : err
		);
		sendTelemetryEvent('hmr:error', {
			framework: 'htmx',
			message: err instanceof Error ? err.message : String(err)
		});
	}
};

const handleHTMXPageHMR = async (
	state: HMRState,
	config: BuildConfig,
	filesToRebuild: string[],
	manifest: Record<string, string>,
	duration: number
) => {
	if (!state.resolvedPaths.htmxDir) {
		return;
	}

	const shouldRefreshFromIslandChange = await didStaticPagesNeedIslandRefresh(
		config,
		filesToRebuild
	);
	const htmxFrameworkFiles = filesToRebuild.filter(
		(file) => detectFramework(file, state.resolvedPaths) === 'htmx'
	);
	const htmxPageFiles = await resolveStaticPageTargets(
		filesToRebuild,
		join(state.resolvedPaths.htmxDir, 'pages')
	);

	if (
		htmxFrameworkFiles.length === 0 &&
		htmxPageFiles.length === 0 &&
		!shouldRefreshFromIslandChange
	) {
		return;
	}

	const outputHtmxPages = computeOutputPagesDir(state, config, 'htmx');
	const shouldRefreshAllPages =
		htmxPageFiles.length === 0 && shouldRefreshFromIslandChange;
	const pageFilesToUpdate = shouldRefreshAllPages
		? await scanEntryPoints(outputHtmxPages, '*.html')
		: htmxPageFiles;

	await runSequentially(pageFilesToUpdate, async (htmxPageFile) => {
		const htmxPageName = basename(htmxPageFile);
		const builtHtmxPagePath = resolvePath(outputHtmxPages, htmxPageName);
		await processHtmxPageUpdate(
			state,
			htmxPageFile,
			builtHtmxPagePath,
			manifest,
			duration
		);
	});
};

const collectUpdatedModulePaths = (
	allModuleUpdates: Array<{
		sourceFile: string;
		modulePaths: Record<string, string>;
	}>
) => {
	const paths: string[] = [];
	allModuleUpdates.forEach((update) => {
		paths.push(update.sourceFile);
		Object.values(update.modulePaths).forEach((modulePath) => {
			paths.push(modulePath);
		});
	});

	return paths;
};

const buildModuleVersionsForUpdate = (
	update: { sourceFile: string; modulePaths: Record<string, string> },
	moduleVersionsStore: Map<string, number>,
	moduleVersions: Record<string, number>
) => {
	const sourceVersion = moduleVersionsStore.get(update.sourceFile);
	if (sourceVersion !== undefined) {
		moduleVersions[update.sourceFile] = sourceVersion;
	}
	Object.values(update.modulePaths).forEach((path) => {
		const pathVersion = moduleVersionsStore.get(path);
		if (pathVersion !== undefined) {
			moduleVersions[path] = pathVersion;
		}
	});
};

const handleModuleUpdates = (
	state: HMRState,
	allModuleUpdates: ModuleUpdate[],
	manifest: Record<string, string>
) => {
	const updatedModulePaths = collectUpdatedModulePaths(allModuleUpdates);

	if (updatedModulePaths.length > 0) {
		incrementModuleVersions(state.moduleVersions, updatedModulePaths);
	}

	if (allModuleUpdates.length === 0) {
		return;
	}

	const updatesByFramework = groupModuleUpdatesByFramework(allModuleUpdates);
	const serverVersions = serializeModuleVersions(state.moduleVersions);

	for (const [framework, updates] of updatesByFramework) {
		const moduleVersions: Record<string, number> = {};
		updates.forEach((update) => {
			buildModuleVersionsForUpdate(
				update,
				state.moduleVersions,
				moduleVersions
			);
		});

		broadcastToClients(state, {
			data: {
				framework,
				manifest,
				modules: updates.map((update) => ({
					componentType: update.componentType,
					moduleKeys: update.moduleKeys,
					modulePaths: update.modulePaths,
					sourceFile: update.sourceFile,
					version: state.moduleVersions.get(update.sourceFile)
				})),
				moduleVersions: moduleVersions,
				serverVersions: serverVersions
			},
			message: `${framework} modules updated`,
			type: 'module-update'
		});
	}
};

const handleFullBuildHMR = async (
	state: HMRState,
	config: BuildConfig,
	affectedFrameworks: string[],
	filesToRebuild: string[],
	manifest: Record<string, string>,
	duration: number
) => {
	const allModuleUpdates = collectAllModuleUpdates(
		affectedFrameworks,
		filesToRebuild,
		manifest,
		state
	);

	await handleReactHMR(
		state,
		affectedFrameworks,
		filesToRebuild,
		manifest,
		duration
	);

	handleHTMLScriptHMR(state, filesToRebuild, manifest, duration);

	await handleHTMLPageHMR(state, config, filesToRebuild, manifest, duration);

	await handleVueHMR(state, config, filesToRebuild, manifest, duration);

	handleSvelteHMR(state, config, filesToRebuild, manifest, duration);

	handleAngularHMR(state, config, filesToRebuild, manifest, duration);

	handleHTMXScriptHMR(state, filesToRebuild, manifest, duration);

	await handleHTMXPageHMR(state, config, filesToRebuild, manifest, duration);

	handleModuleUpdates(state, allModuleUpdates, manifest);
};

const logStyleUpdatesForFramework = (
	state: HMRState,
	framework: string,
	filesToRebuild: string[],
	startTime: number
) => {
	const dur = Date.now() - startTime;
	filesToRebuild.forEach((file) => {
		if (detectFramework(file, state.resolvedPaths) === framework) {
			logCssUpdate(file, framework, dur);
		}
	});
};

const broadcastSingleFrameworkUpdate = (
	state: HMRState,
	framework: string,
	filesToRebuild: string[] | undefined,
	manifest: Record<string, string>,
	startTime: number
) => {
	const type =
		framework === 'styles' || framework === 'assets'
			? 'style-update'
			: 'framework-update';

	if (type === 'style-update' && filesToRebuild) {
		logStyleUpdatesForFramework(
			state,
			framework,
			filesToRebuild,
			startTime
		);
	}
	broadcastToClients(state, {
		data: {
			framework,
			manifest,
			serverDuration: Date.now() - startTime,
			sourceFile: filesToRebuild?.find(
				(file) =>
					detectFramework(file, state.resolvedPaths) === framework
			)
		},
		message: `${framework} framework updated`,
		type
	});
};

const broadcastFrameworkUpdates = (
	state: HMRState,
	affectedFrameworks: string[],
	filesToRebuild: string[] | undefined,
	manifest: Record<string, string>,
	startTime: number
) => {
	affectedFrameworks.forEach((framework) => {
		broadcastSingleFrameworkUpdate(
			state,
			framework,
			filesToRebuild,
			manifest,
			startTime
		);
	});
};

const HMR_SCRIPT_PATTERN =
	/<script>window\.__HMR_FRAMEWORK__[\s\S]*?<\/script>\s*<script data-hmr-client>[\s\S]*?<\/script>/;

const extractHmrScript = (
	destPath: string,
	readFs: (path: string, encoding: 'utf-8') => string
) => {
	try {
		const existing = readFs(destPath, 'utf-8');
		const [matched] = existing.match(HMR_SCRIPT_PATTERN) ?? [];

		return matched ?? '';
	} catch {
		// built file doesn't exist yet
		return '';
	}
};

const injectHmrScript = (
	destPath: string,
	hmrScript: string,
	readFs: (path: string, encoding: 'utf-8') => string,
	writeFs: (path: string, data: string) => void
) => {
	if (!hmrScript) return;

	let html = readFs(destPath, 'utf-8');
	const bodyClose = /<\/body\s*>/i.exec(html);
	if (!bodyClose) return;

	html =
		html.slice(0, bodyClose.index) +
		hmrScript +
		html.slice(bodyClose.index);
	writeFs(destPath, html);
};

const processMarkupFileFastPath = async (
	state: HMRState,
	sourceFile: string,
	outputDir: string,
	framework: 'html' | 'htmx',
	startTime: number,
	updateAssetPaths: (
		manifest: Record<string, string>,
		dir: string
	) => Promise<void>,
	handleUpdate: (path: string) => Promise<unknown>,
	readFs: (path: string, encoding: 'utf-8') => string,
	writeFs: (path: string, data: string) => void
) => {
	const destPath = resolvePath(outputDir, basename(sourceFile));

	// Save HMR script from existing built file
	const hmrScript = extractHmrScript(destPath, readFs);

	// Atomic copy: Bun.write ensures content is flushed
	const source = await Bun.file(sourceFile).text();
	await Bun.write(destPath, source);

	// Rewrite asset paths using manifest
	await updateAssetPaths(state.manifest, outputDir);

	// Rewrite <img data-optimized> tags to use the optimization endpoint
	const { optimizeHtmlImages } = await import('../build/optimizeHtmlImages');
	await optimizeHtmlImages(outputDir);

	// Re-inject HMR script
	injectHmrScript(destPath, hmrScript, readFs, writeFs);

	// Read processed file and broadcast body only
	const newHTML = await handleUpdate(destPath);
	if (!newHTML) return;

	const dur = Date.now() - startTime;
	logHmrUpdate(sourceFile, framework, dur);
	broadcastToClients(state, {
		data: {
			framework,
			html: newHTML,
			manifest: state.manifest,
			sourceFile
		},
		type: `${framework}-update`
	});
};

const tryProcessMarkupFile = async (
	state: HMRState,
	sourceFile: string,
	outputDir: string,
	framework: 'html' | 'htmx',
	startTime: number,
	updateAssetPaths: (
		manifest: Record<string, string>,
		dir: string
	) => Promise<void>,
	handleUpdate: (path: string) => Promise<unknown>,
	readFs: (path: string, encoding: 'utf-8') => string,
	writeFs: (path: string, data: string) => void
) => {
	try {
		await processMarkupFileFastPath(
			state,
			sourceFile,
			outputDir,
			framework,
			startTime,
			updateAssetPaths,
			handleUpdate,
			readFs,
			writeFs
		);

		return true;
	} catch {
		// fall through to full rebuild
		return false;
	}
};

const runMarkupFastPath = async (
	state: HMRState,
	config: BuildConfig,
	filesToRebuild: string[] | undefined,
	startTime: number,
	framework: 'html' | 'htmx'
) => {
	const markupFiles = (filesToRebuild ?? []).filter((file) =>
		file.endsWith('.html')
	);

	if (markupFiles.length === 0) return;

	const outputDir = computeOutputPagesDir(state, config, framework);
	const { updateAssetPaths } = await import('../build/updateAssetPaths');
	const handleUpdate =
		framework === 'html'
			? (await import('./simpleHTMLHMR')).handleHTMLUpdate
			: (await import('./simpleHTMXHMR')).handleHTMXUpdate;
	const { readFileSync: readFs, writeFileSync: writeFs } =
		await import('node:fs');

	const processMarkupFiles = async (files: string[]) => {
		const [markupFile, ...remaining] = files;
		if (!markupFile) {
			return;
		}

		const success = await tryProcessMarkupFile(
			state,
			markupFile,
			outputDir,
			framework,
			startTime,
			updateAssetPaths,
			handleUpdate,
			readFs,
			writeFs
		);
		if (!success) {
			return;
		}

		await processMarkupFiles(remaining);
	};

	await processMarkupFiles(markupFiles);
};

const runHtmlFastPath = async (
	state: HMRState,
	config: BuildConfig,
	filesToRebuild: string[] | undefined,
	startTime: number
) => runMarkupFastPath(state, config, filesToRebuild, startTime, 'html');

const runHtmxFastPath = async (
	state: HMRState,
	config: BuildConfig,
	filesToRebuild: string[] | undefined,
	startTime: number
) => runMarkupFastPath(state, config, filesToRebuild, startTime, 'htmx');

type FrameworkFastPathConfig = {
	directory: string | undefined;
	framework: string;
	handler: (
		state: HMRState,
		config: BuildConfig,
		files: string[],
		startTime: number,
		onRebuildComplete: (result: {
			manifest: Record<string, string>;
			hmrState: HMRState;
		}) => void
	) => Promise<Record<string, string> | undefined>;
};

const markHandledFiles = (
	files: string[],
	framework: string,
	resolvedPaths: ResolvedBuildPaths,
	handled: Set<string>
) => {
	files
		.filter((f) => detectFramework(f, resolvedPaths) === framework)
		.forEach((f) => handled.add(f));
};

/* Rebuild, now rather than on the debounce, the SSR bundles of the Vue and
 * Svelte files whose routes changed, so the server renders the edited
 * router before the route table admits its paths. */
const rebuildSsrForRouteChanges = async (
	state: HMRState,
	config: BuildConfig,
	changes: SpaRouteChange[]
) => {
	const changedFiles = (framework: SpaRouteChange['framework']) =>
		changes
			.filter((change) => change.framework === framework)
			.map((change) => change.file);
	const vueFiles = changedFiles('vue');
	const svelteFiles = changedFiles('svelte');
	await Promise.all([
		vueFiles.length > 0 && config.vueDirectory
			? scheduleVueBundleRebuild(
					state,
					vueFiles,
					config
				)({ immediate: true })
			: undefined,
		svelteFiles.length > 0 && config.svelteDirectory
			? scheduleSvelteBundleRebuild(
					state,
					svelteFiles,
					config
				)({ immediate: true })
			: undefined
	]);
};

/* Run a scheduled Angular bundle rebuild now and wait for it (or for the
 * one in flight). */
const flushAngularBundleRebuild = async (state: HMRState) => {
	const ctx = angularBundleState.get(state);
	if (!ctx) return;
	if (ctx.debounceTimer) {
		await scheduleAngularBundleRebuild(
			state,
			ctx.pageEntries,
			ctx.angularDir
		)({ immediate: true });

		return;
	}
	if (ctx.inFlight) await ctx.inFlight;
};

const runFrameworkFastPaths = async (
	state: HMRState,
	config: BuildConfig,
	affectedFrameworks: string[],
	files: string[],
	startTime: number,
	onRebuildComplete: (result: {
		manifest: Record<string, string>;
		hmrState: HMRState;
	}) => void
) => {
	const handled = new Set<string>();

	// The fast paths skip `build()`, which is where the SPA route table is
	// computed. Re-read the edited files' routes first so the server answers
	// a route added to (or removed from) a page's router config before the
	// browser navigates to it — but only once the server also RENDERS the
	// edited router. Vue and Svelte SSR from a bundle the fast path rebuilds
	// on a 2s debounce; publishing the table first made a new path answer
	// from the pre-edit router (`[Vue Router warn]: No match found`, then
	// the 404 page) until that rebuild landed. Rebuild those pages' SSR
	// bundles now, then publish, then tell the browser. React's server copy
	// is swapped by backend HMR when the file changes, before this runs.
	const routeChanges = await readSpaRouteChanges(files, state.resolvedPaths);
	await rebuildSsrForRouteChanges(state, config, routeChanges.changes);
	await routeChanges.publish(['react', 'svelte', 'vue']);

	const fastPaths: FrameworkFastPathConfig[] = [
		{
			directory: config.angularDirectory,
			framework: 'angular',
			handler: handleAngularFastPath
		},
		{
			directory: config.emberDirectory,
			framework: 'ember',
			handler: handleEmberFastPath
		},
		{
			directory: config.reactDirectory,
			framework: 'react',
			handler: handleReactFastPath
		},
		{
			directory: config.svelteDirectory,
			framework: 'svelte',
			handler: handleSvelteFastPath
		},
		{
			directory: config.vueDirectory,
			framework: 'vue',
			handler: handleVueFastPath
		}
	];

	await runSequentially(fastPaths, async (fastPath) => {
		if (
			!fastPath.directory ||
			!affectedFrameworks.includes(fastPath.framework)
		)
			return;

		await fastPath.handler(
			state,
			config,
			files,
			startTime,
			onRebuildComplete
		);
		markHandledFiles(
			files,
			fastPath.framework,
			state.resolvedPaths,
			handled
		);
	});

	// Angular: a `routes` edit re-bootstraps, which rebuilds the bundle
	// before the browser is told; a lighter tier only scheduled it. Either
	// way, publish once the server bundle carries the edited routes.
	if (routeChanges.changes.some((change) => change.framework === 'angular'))
		await flushAngularBundleRebuild(state);
	await routeChanges.publish();

	// Dependency expansion also lists modules outside every framework
	// directory that import an edited file: the backend route file that
	// imports a React page, or `absolute.config.ts`, which imports configured
	// Angular providers. A build compiles nothing for them (they are not page
	// or bundle entries; the running server takes such edits through backend
	// HMR, and the Angular fast path reparses the config itself). Treating one
	// as unhandled ran a full build right after the fast path, so one save
	// sent a second `react-update` plus `module-update`/`framework-update`,
	// and the page often showed neither. A file the user actually edited
	// still takes the full path.
	for (const file of files) {
		if (
			!handled.has(file) &&
			detectFramework(file, state.resolvedPaths) === 'unknown' &&
			!state.lastUserEditedFiles?.has(resolvePath(file))
		)
			handled.add(file);
	}

	// Check if any files weren't handled by a fast path.
	// CSS/styles and copied assets need the full build so outputs stay in sync.
	return files.every((f) => handled.has(f));
};

/* Options for a rebuild that was not caused by a file edit. */
export type TriggerRebuildOptions = {
	/** Dev on-demand page build: bundle this page for the first time.
	 *  Skips the framework fast paths (they swap edited modules in
	 *  already-loaded pages — nothing is loaded yet) and the per-framework
	 *  HMR broadcasts (no module changed), but keeps everything else a
	 *  watcher rebuild does: the incremental `build()`, manifest merge,
	 *  asset-store population, chunk handling and Tailwind refresh. */
	onDemandPage?: DevPageEntry;
};

/* A full build maps each React page's hydration index to its bundled copy.
 * Boot and on-demand page builds point it at the module server instead
 * (`/@src/…/_src_indexes/`), the module graph React Fast Refresh patches.
 * Keep it there: a page loaded from the bundle after a rebuild has its own
 * copy of every module, so later edits re-render the bundle's copies against
 * the module server's (islands remount without hydrating) or miss them. */
const keepReactIndexesOnModuleServer = async (
	state: HMRState,
	manifest: Record<string, string>
) => {
	const reactIndexes = Object.fromEntries(
		Object.entries(manifest).filter(
			([key, value]) =>
				key.endsWith('Index') &&
				value.includes('/indexes/') &&
				value.includes('/react/')
		)
	);
	if (Object.keys(reactIndexes).length === 0) return;
	const { patchManifestIndexes } = await import('../core/prepare');
	const { SRC_URL_PREFIX } = await import('./moduleServer');
	patchManifestIndexes(
		reactIndexes,
		resolvePath(state.resolvedPaths.buildDir, '_src_indexes'),
		SRC_URL_PREFIX
	);
	Object.assign(manifest, reactIndexes);
};

const performFullRebuild = async (
	state: HMRState,
	config: BuildConfig,
	affectedFrameworks: string[],
	filesToRebuild: string[] | undefined,
	startTime: number,
	onRebuildComplete: (result: {
		manifest: Record<string, string>;
		hmrState: HMRState;
	}) => void,
	options?: TriggerRebuildOptions
) => {
	// Run each framework's fast path for its files independently.
	// This handles cross-framework batches (e.g., editing a React
	// and Svelte file in the same save) without falling through
	// to the full build.
	// Fresh slate each cycle: the surgical fast path repopulates this as it
	// broadcasts, and `handleSvelteHMR` reads it to skip redundant page
	// updates. Clearing here prevents a stale entry from a prior cycle from
	// suppressing a legitimate page update.
	state.svelteSurgicallyHandled = undefined;
	const hasManifest = Object.keys(state.manifest).length > 0;
	const files = filesToRebuild ?? [];
	const onDemandPage = options?.onDemandPage;
	const hasIslandSourceChanges =
		files.length > 0
			? await didStaticPagesNeedIslandRefresh(config, files)
			: false;
	// An island source (or the registry) changed: the island client bundles
	// are built only by the full build, so the framework fast paths cannot
	// handle the batch. Leaving `allHandled` true here skipped the build
	// entirely and kept serving the old island bundle.
	// An `.mdx` file is compiled into its framework's component by the
	// build (build/mdx.ts); no fast path swaps one in place, so an edit
	// takes the build and the page reloads (below).
	const mdxEdits = files.filter((file) => file.endsWith('.mdx'));
	let allHandled =
		!onDemandPage &&
		files.length > 0 &&
		hasManifest &&
		!hasIslandSourceChanges &&
		mdxEdits.length === 0;

	if (allHandled) {
		allHandled = await runFrameworkFastPaths(
			state,
			config,
			affectedFrameworks,
			files,
			startTime,
			onRebuildComplete
		);
	}

	// HTML fast path
	if (
		allHandled &&
		config.htmlDirectory &&
		affectedFrameworks.includes('html')
	) {
		await runHtmlFastPath(state, config, filesToRebuild, startTime);
	}

	// HTMX fast path
	if (
		allHandled &&
		config.htmxDirectory &&
		affectedFrameworks.includes('htmx')
	) {
		await runHtmxFastPath(state, config, filesToRebuild, startTime);
	}

	// If all frameworks were handled by fast paths, skip the full build —
	// but Tailwind still needs to rescan source files when a candidate
	// changed (the fast path skips the build, which is where Tailwind runs).
	if (allHandled) {
		await recompileTailwindForFastPath(state, config, files);

		onRebuildComplete({
			hmrState: state,
			manifest: state.manifest
		});

		return state.manifest;
	}

	const buildConfig: BuildConfig = {
		...config,
		incrementalFiles:
			filesToRebuild && filesToRebuild.length > 0
				? filesToRebuild
				: undefined,
		options: {
			...config.options,
			baseManifest: state.manifest,
			injectHMR: true,
			throwOnError: true
		}
	};
	const buildResult = await build(buildConfig);

	if (!buildResult?.manifest) {
		throw new Error('Build failed - no manifest generated');
	}
	const { manifest } = buildResult;
	await keepReactIndexesOnModuleServer(state, manifest);
	// Every build re-scans the page directories; keep the on-demand key →
	// source registry current so a page added since boot resolves.
	if (state.lazyPages && buildResult.pageEntries) {
		updateLazyPageRegistry(
			state.lazyPages.registry,
			buildResult.pageEntries
		);
	}

	const duration = Date.now() - startTime;

	/* Partial build: one or more passes failed on an unresolvable
	 * reference, but the rest produced a usable manifest. Apply it (so the
	 * routes that DID rebuild update, and the failed ones keep their
	 * last-good entries carried over from `baseManifest`), then push the
	 * error overlay instead of a success message and stop — the
	 * framework-specific HMR swaps below assume a clean build. */
	const partialErrors = buildResult.errors ?? [];
	if (partialErrors.length > 0) {
		state.lastBuildErrors = partialErrors;

		await populateAssetStore(
			state.assetStore,
			manifest,
			state.resolvedPaths.buildDir
		);
		void cleanStaleAssets(
			state.assetStore,
			manifest,
			state.resolvedPaths.buildDir
		);

		const [first] = partialErrors;
		if (onDemandPage && state.lazyPages) {
			state.lazyPages.lastError = first?.message ?? 'Build failed';
		}
		broadcastRebuildError(state, {
			data: {
				affectedFrameworks,
				column: first?.column,
				error: first?.message,
				file: first?.file,
				line: first?.line,
				manifest,
				passErrors: partialErrors.map((passError) => ({
					file: passError.file,
					label: passError.label,
					line: passError.line,
					message: passError.message,
					specifier: passError.specifier
				}))
			},
			message: 'Rebuild completed with unresolved references',
			type: 'rebuild-error'
		});

		onRebuildComplete({ hmrState: state, manifest });

		return manifest;
	}

	// Fully clean build — clear any overlay a previous partial build left.
	state.lastBuildErrors = undefined;

	sendTelemetryEvent('hmr:rebuild-complete', {
		durationMs: duration,
		fileCount: filesToRebuild?.length ?? 0,
		framework: affectedFrameworks[0] ?? 'unknown'
	});

	await populateAssetStore(
		state.assetStore,
		manifest,
		state.resolvedPaths.buildDir
	);

	void cleanStaleAssets(
		state.assetStore,
		manifest,
		state.resolvedPaths.buildDir
	);

	broadcastToClients(state, {
		data: {
			affectedFrameworks,
			manifest
		},
		message: 'Rebuild completed successfully',
		type: 'rebuild-complete'
	});

	// `build()` already rebuilt the Tailwind output if a candidate changed;
	// trigger a CSS reload so the browser picks up the new utilities. Only
	// when the emitted CSS actually changed: every `style-update` makes the
	// client refetch every stylesheet on the page, so broadcasting one per
	// saved `.tsx`/`.html` file (most of which add no utility class) turned
	// an agent writing files into a stream of stylesheet refetches.
	const hasDedicatedStyleUpdate = affectedFrameworks.some(
		(framework) => framework === 'styles' || framework === 'assets'
	);
	if (
		config.tailwind &&
		buildResult.tailwindChanged &&
		filesToRebuild &&
		filesToRebuild.some(isTailwindCandidate) &&
		!hasDedicatedStyleUpdate
	) {
		// `populateAssetStore` only refreshes manifest entries —
		// the Tailwind output URL is a fixed path that isn't in
		// the manifest, so the assetStore keeps serving stale
		// bytes until the next dev restart. Explicitly re-read
		// the fresh CSS off disk and overwrite the cached bytes,
		// mirroring the fast-path branch's behaviour.
		try {
			const outputPath = resolvePath(
				state.resolvedPaths.buildDir,
				config.tailwind.output
			);
			const bytes = await Bun.file(outputPath).bytes();
			const webPath = `/${config.tailwind.output.replace(/^\/+/, '')}`;
			state.assetStore.set(webPath, bytes);
		} catch {
			/* file may not exist if Tailwind compile failed */
		}
		broadcastToClients(state, {
			data: {
				cause: filesToRebuild?.filter(isTailwindCandidate) ?? [],
				framework: 'tailwind',
				manifest,
				serverDuration: duration
			},
			message: 'Tailwind utilities recompiled',
			type: 'style-update'
		});
	}

	if (onDemandPage) {
		// No module changed — skip the framework HMR broadcasts (a
		// `vue-update` for a page no client has loaded is at best noise and
		// at worst a full reload of unrelated tabs). Drop the SSR CSS memos
		// exactly like a full rebuild does: the side manifests and sibling
		// CSS for this page were just written.
		clearDevSsrCssCaches();
		onRebuildComplete({ hmrState: state, manifest });

		return manifest;
	}

	const hasFilesToRebuild = filesToRebuild && filesToRebuild.length > 0;
	const didReloadForIslandChange = hasFilesToRebuild
		? await handleIslandSourceReload(
				state,
				config,
				filesToRebuild,
				manifest,
				duration
			)
		: false;

	if (didReloadForIslandChange) {
		// An island source can simultaneously be the live component of its own
		// framework page. The full build above must finish first because it
		// replaces generated artifacts; only then invalidate and broadcast the
		// surgical module URL. Static island consumers receive the targeted
		// reload above, while (for example) an active React page remounts the
		// now-stable changed module without navigating through transient SSR.
		const pageFiles = await filterFilesReachingPages(
			state,
			config,
			filesToRebuild ?? []
		);
		if (pageFiles.length > 0)
			await runFrameworkFastPaths(
				state,
				config,
				affectedFrameworks,
				pageFiles,
				startTime,
				onRebuildComplete
			);
		onRebuildComplete({ hmrState: state, manifest });

		return manifest;
	}

	if (hasFilesToRebuild) {
		await handleFullBuildHMR(
			state,
			config,
			affectedFrameworks,
			filesToRebuild,
			manifest,
			duration
		);
	}

	const [mdxEdit] = mdxEdits;
	// The server renders a React edit only once its importers re-ran.
	await Promise.all(
		mdxEdits.map((file) => pendingMdxSwaps.get(resolvePath(file)))
	);
	mdxEdits.forEach((file) => pendingMdxSwaps.delete(resolvePath(file)));
	if (mdxEdit) {
		logHmrUpdate(
			mdxEdit,
			detectFramework(mdxEdit, state.resolvedPaths),
			duration
		);
		broadcastToClients(state, {
			data: {
				framework: detectFramework(mdxEdit, state.resolvedPaths),
				manifest,
				serverDuration: duration,
				sourceFile: resolvePath(mdxEdit)
			},
			type: 'full-reload'
		});
	}

	broadcastFrameworkUpdates(
		state,
		affectedFrameworks,
		filesToRebuild,
		manifest,
		startTime
	);

	// Full rebuilds rewrite the SPA side manifests + child CSS on disk (via
	// core/build), but the SSR runtime caches them in-process forever — drop
	// them so the next request re-reads the fresh artifacts.
	clearDevSsrCssCaches();

	onRebuildComplete({ hmrState: state, manifest });

	return manifest;
};

/* Changes landed while a rebuild ran — schedule the STANDARD drain for them.
 *
 * This used to consume the queue itself and pass the raw file list straight
 * to `triggerRebuild`, skipping `buildFilesToProcess`. That lost edits three
 * ways: (1) no content hash was recorded, leaving the stored hash stale;
 * (2) no dependency expansion ran, so a changed component that isn't a page
 * entry rebuilt nothing and the server kept serving the stale bundle;
 * (3) the consumed file list lived only in this timeout's closure — any
 * subsequent `queueFileChange` cleared the timeout and destroyed it.
 * Re-using `drainQueueAndRebuild` (which reads the still-intact queue at
 * fire time) closes all three.
 *
 * Exported for the full-build windows in `core/devBuild.ts` (initial boot
 * build, `rebuildManifest`, cold-start recovery): a full build reads each
 * source file at an unknowable point mid-build, so an edit saved while it
 * runs may or may not be included. Draining the queue afterwards costs one
 * redundant fast rebuild in the worst case; clearing it loses the edit. */
export const drainPendingQueue = (
	state: HMRState,
	config: BuildConfig,
	onRebuildComplete: (result: {
		manifest: Record<string, string>;
		hmrState: HMRState;
	}) => void
) => {
	if (state.fileChangeQueue.size === 0) {
		return;
	}

	if (state.rebuildTimeout) clearTimeout(state.rebuildTimeout);
	state.rebuildTimeout = setTimeout(() => {
		state.rebuildTimeout = null;
		void drainQueueAndRebuild(state, config, onRebuildComplete);
	}, REBUILD_BATCH_DELAY_MS);
};

/* `.css` / `.scss` / `.sass` / `.less` / `.styl` / `.stylus`
 * file extensions trigger this branch when the source CSS file
 * is owned by an Angular component via its
 * `@Component.styleUrl` / `styleUrls`. Detection is exact: we
 * consult the same resource index Angular HMR uses for
 * `templateUrl` mappings (`resolveOwningComponents`). */
const STYLE_FILE_EXT_RE = /\.(?:css|scss|sass|less|styl|stylus)$/i;

const hasAngularOwnedStyleEdit = async (
	state: HMRState,
	angularDir: string
) => {
	const edited = state.lastUserEditedFiles;
	if (!edited || edited.size === 0) return false;
	const styleEdits: string[] = [];
	for (const file of edited) {
		if (STYLE_FILE_EXT_RE.test(file)) styleEdits.push(file);
	}
	if (styleEdits.length === 0) return false;
	const { resolveOwningComponents } =
		await import('./angular/resolveOwningComponents');
	for (const file of styleEdits) {
		const owners = resolveOwningComponents({
			changedFilePath: file,
			userAngularRoot: angularDir
		});
		if (owners.length > 0) return true;
	}

	return false;
};

export const triggerRebuild = async (
	state: HMRState,
	config: BuildConfig,
	onRebuildComplete: (result: {
		manifest: Record<string, string>;
		hmrState: HMRState;
	}) => void,
	filesToRebuild?: string[],
	options?: TriggerRebuildOptions
) => {
	if (state.isRebuilding) {
		return null;
	}

	// Synchronous up to here on purpose: on-demand page builds
	// (`runOnDemandPageBuild`) poll this flag and call in the same
	// continuation, so it must flip before the first `await` or two
	// waiters could both start a rebuild.
	state.isRebuilding = true;
	const onDemandPage = options?.onDemandPage;
	// An on-demand page build is not a file edit: leave the watcher's
	// queued frameworks alone for its own drain.
	const affectedFrameworks = onDemandPage
		? [onDemandPage.framework]
		: Array.from(state.rebuildQueue);
	if (!onDemandPage) state.rebuildQueue.clear();

	/* Cross-framework CSS routing: if a stylesheet edit lands in
	 * the styles/assets bucket but the file is referenced by an
	 * Angular component's `styleUrl`/`styleUrls`, route it through
	 * Angular HMR in addition. Without this branch, edits to
	 * component CSS that lives outside `angularDirectory` (e.g.,
	 * a project-level `styles/` tree referenced via
	 * `styleUrl: '../../styles/foo.css'`) would only fire the
	 * framework CSS HMR (a `<link rel="stylesheet">` href swap)
	 * which doesn't reach component-scoped `<style>` tags inlined
	 * by Angular's encapsulation. The component-co-located case
	 * already worked because those files classify as `angular` by
	 * directory; this branch closes the gap for separate-tree
	 * stylesheets without affecting the co-located path. */
	if (
		!onDemandPage &&
		config.angularDirectory !== undefined &&
		!affectedFrameworks.includes('angular') &&
		(await hasAngularOwnedStyleEdit(state, config.angularDirectory))
	) {
		affectedFrameworks.push('angular');
	}

	const startTime = Date.now();

	broadcastToClients(state, {
		data: { affectedFrameworks },
		message: 'Rebuild started...',
		type: 'rebuild-start'
	});

	try {
		return await performFullRebuild(
			state,
			config,
			affectedFrameworks,
			filesToRebuild,
			startTime,
			onRebuildComplete,
			options
		);
	} catch (error) {
		if (onDemandPage && state.lazyPages) {
			state.lazyPages.lastError =
				error instanceof Error ? error.message : String(error);
		}
		sendTelemetryEvent('hmr:rebuild-error', {
			durationMs: Date.now() - startTime,
			fileCount: filesToRebuild?.length ?? 0,
			framework: affectedFrameworks[0] ?? 'unknown',
			frameworks: affectedFrameworks,
			message: error instanceof Error ? error.message : String(error)
		});
		const errorData = extractBuildErrorDetails(
			error,
			affectedFrameworks,
			state.resolvedPaths
		);
		broadcastRebuildError(state, {
			data: {
				affectedFrameworks,
				error: error instanceof Error ? error.message : String(error),
				...errorData
			},
			message: 'Rebuild failed',
			type: 'rebuild-error'
		});

		return null;
	} finally {
		state.isRebuilding = false;
		drainPendingQueue(state, config, onRebuildComplete);
	}
};

const isAbsoluteConfig = (filePath: string) =>
	filePath ===
	resolvePath(process.env.ABSOLUTE_CONFIG ?? 'absolute.config.ts');

/* React `.mdx` edits whose importers are re-running on the server. */
const pendingMdxSwaps = new Map<string, Promise<string>>();
type MdxSwap = { hash: number; swap: Promise<string> };
const swappedMdx = new Map<string, MdxSwap>();

/** Re-run the server modules importing a file the hot runtime does not
 *  manage (a React `.mdx`). `unmanaged` when backend HMR is off or an
 *  importer is not managed. */
const applyImportedEdit = async (filePath: string) => {
	if (globalThis.__absoluteBackendHmr !== true) return 'unmanaged';
	const entry = process.env.ABSOLUTE_SERVER_ENTRY ?? Bun.main;
	const { applyImportedFileChange } = await import('./hot/reload');
	const outcome = await applyImportedFileChange(filePath, entry);

	return outcome.status;
};

/** Apply an edit to server code through the hot runtime. `unmanaged` when
 *  backend HMR is off or the file is not a module it serves. */
const applyBackendEdit = async (filePath: string) => {
	if (globalThis.__absoluteBackendHmr !== true) return 'unmanaged';
	const entry = process.env.ABSOLUTE_SERVER_ENTRY ?? Bun.main;
	const { applyServerChange } = await import('./hot/reload');
	const outcome = await applyServerChange(filePath, entry);

	return outcome.status;
};
