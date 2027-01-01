import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { MobileConfig } from '../../types/build';
import {
	carryForwardAbsoluteMobileCompatibilityReleases,
	loadAbsoluteMobileCompatibilityStore
} from './artifactStore';
import {
	captureAbsoluteMobileServer,
	type AbsoluteMobileBuildCapture
} from './buildCapture';
import { buildAbsoluteMobileCompatibilityRelease } from './buildRelease';
import { materializeAbsoluteCapacitorWebBundle } from './capacitorBundle';
import { normalizeAbsoluteMobileConfig } from './config';
import {
	materializeAbsoluteMobileCompatibilityBundle,
	readAbsoluteMobileMaterializedReleases
} from './materializedBundle';
import { ABSOLUTE_MOBILE_PAGE_PROTOCOL_VERSION } from './pageProtocol';
import { retainAbsoluteMobileCompatibilityArtifacts } from './releaseArtifact';
import { assertAbsoluteDeviceCapabilityPackages } from './deviceCapabilities';
import {
	syncAbsoluteExpoWebAssets,
	writeAbsoluteExpoProject
} from './expoProject';
import {
	absoluteMobileOidcRequirement,
	absoluteMobilePushRequirement,
	type AbsoluteMobileRequirement
} from './requirements';
import { resolveAbsoluteMobileUpdateRuntime } from './updateRuntime';

export type FinalizeAbsoluteMobileBuildOptions = {
	buildDirectory: string;
	/** From `beginAbsoluteMobileBuild`, run before the server was bundled.
	 * Without it the built server is imported, which runs the whole app. */
	capture?: AbsoluteMobileBuildCapture;
	configPath?: string;
	mobile: MobileConfig;
	producerPath: string;
	projectRoot: string;
};

type StringRecord = Record<string, string>;

const isStringRecord = (value: unknown): value is StringRecord =>
	typeof value === 'object' &&
	value !== null &&
	!Array.isArray(value) &&
	Object.values(value).every((entry) => typeof entry === 'string');

const restoreEnvironmentVariable = (
	name:
		'ABSOLUTE_BUILD_DIR' | 'ABSOLUTE_COMPILED_RUNTIME' | 'ABSOLUTE_CONFIG',
	previous: string | undefined
) => {
	if (previous !== undefined) process.env[name] = previous;
	else delete process.env[name];
};

const requireRelease = <T>(releases: Map<string, T>, releaseId: string) => {
	const release = releases.get(releaseId);
	if (!release) {
		throw new TypeError(`Missing retained mobile release ${releaseId}.`);
	}

	return release;
};

/** Import the built server, for an app whose routes the source does not show.
 * This runs everything the app does at startup. */
const loadServer = async (
	options: FinalizeAbsoluteMobileBuildOptions,
	buildDirectory: string
) => {
	const previousBuildDirectory = process.env.ABSOLUTE_BUILD_DIR;
	const previousCompiledRuntime = process.env.ABSOLUTE_COMPILED_RUNTIME;
	const previousConfigPath = process.env.ABSOLUTE_CONFIG;
	process.env.ABSOLUTE_BUILD_DIR = buildDirectory;
	process.env.ABSOLUTE_COMPILED_RUNTIME = '1';
	if (options.configPath) {
		process.env.ABSOLUTE_CONFIG = resolve(
			options.projectRoot,
			options.configPath
		);
	}
	try {
		const loaded: unknown = await import(
			// A plain path: Bun ignores the query of a `file:` URL.
			`${resolve(options.producerPath)}?absolute-mobile-capture=${crypto.randomUUID()}`
		);

		return loaded;
	} finally {
		restoreEnvironmentVariable(
			'ABSOLUTE_BUILD_DIR',
			previousBuildDirectory
		);
		restoreEnvironmentVariable(
			'ABSOLUTE_COMPILED_RUNTIME',
			previousCompiledRuntime
		);
		restoreEnvironmentVariable('ABSOLUTE_CONFIG', previousConfigPath);
	}
};

const assertMounted = ({ detail, fix, status }: AbsoluteMobileRequirement) => {
	if (status === 'unmet') throw new TypeError(`${detail} ${fix ?? ''}`);
};

export const finalizeAbsoluteMobileCompatibilityBuild = async (
	options: FinalizeAbsoluteMobileBuildOptions
) => {
	const buildDirectory = resolve(options.buildDirectory);
	const mobile = normalizeAbsoluteMobileConfig(
		options.mobile,
		options.projectRoot
	);
	const root = join(buildDirectory, '.absolutejs', 'mobile-compatibility');
	const [manifestSource, previous] = await Promise.all([
		readFile(join(buildDirectory, 'manifest.json'), 'utf8'),
		readAbsoluteMobileMaterializedReleases(root)
	]);
	const manifest: unknown = JSON.parse(manifestSource);
	if (!isStringRecord(manifest)) {
		throw new TypeError(
			'Invalid AbsoluteJS build manifest for mobile capture.'
		);
	}
	const load = () => loadServer(options, buildDirectory);
	const captured = options.capture
		? await options.capture.capture(load)
		: await captureAbsoluteMobileServer(await load());
	const compatibilityStore = mobile.compatibilityStore
		? await loadAbsoluteMobileCompatibilityStore(mobile.compatibilityStore)
		: undefined;
	const storedArtifacts = compatibilityStore
		? await compatibilityStore.list(mobile.appId)
		: [];
	const storedReleaseIds = new Set(
		storedArtifacts.map(({ releaseId }) => releaseId)
	);
	const localOnly = previous.filter(
		({ artifact }) => !storedReleaseIds.has(artifact.releaseId)
	);
	const current = await buildAbsoluteMobileCompatibilityRelease({
		appId: mobile.appId,
		buildDirectory,
		captured: captured.routes,
		manifest,
		previousArtifacts: [
			...storedArtifacts,
			...localOnly.map(({ artifact }) => artifact)
		],
		producerExport: captured.exportName,
		producerPath: resolve(options.producerPath),
		runtime: String(ABSOLUTE_MOBILE_PAGE_PROTOCOL_VERSION)
	});
	const {
		auth,
		deviceCapabilities,
		fingerprint: runtimeFingerprint,
		sync,
		syncSchema
	} = resolveAbsoluteMobileUpdateRuntime(mobile, options.projectRoot);
	const usesPush =
		deviceCapabilities.capabilities.includes('pushNotifications');
	if (usesPush && !auth)
		throw new TypeError(
			'Portable push notifications require @absolutejs/auth so provider tokens can be registered without exposing identity controls to page code.'
		);
	if (usesPush) assertMounted(absoluteMobilePushRequirement(captured.push));
	if (mobile.engine === 'capacitor') {
		assertAbsoluteDeviceCapabilityPackages(
			options.projectRoot,
			deviceCapabilities
		);
	}
	if (auth) assertMounted(absoluteMobileOidcRequirement(captured.oidc));
	// With a store, history comes from it: releases only this build directory
	// knows are written first, so moving to a store loses none of them.
	if (compatibilityStore)
		await Promise.all(
			localOnly.map((release) => compatibilityStore.write(release))
		);
	const candidates = compatibilityStore
		? await carryForwardAbsoluteMobileCompatibilityReleases({
				current,
				store: compatibilityStore
			})
		: // The current build supersedes any prior release with identical
			// content (same appBuild): keying by appBuild with `current` last
			// lets it overwrite that entry, so re-promoting older content never
			// leaves a duplicate appBuild in the retained set (which retain
			// forbids) or a stale generation as newest.
			[
				...new Map(
					[...previous, current].map((release) => [
						release.artifact.appBuild,
						release
					])
				).values()
			];
	const releasesById = new Map(
		candidates.map((release) => [release.artifact.releaseId, release])
	);
	const retained = retainAbsoluteMobileCompatibilityArtifacts(
		[...releasesById.values()].map(({ artifact }) => artifact)
	);
	await materializeAbsoluteMobileCompatibilityBundle({
		currentReleaseId: current.artifact.releaseId,
		releases: retained.map((artifact) =>
			requireRelease(releasesById, artifact.releaseId)
		),
		root
	});
	await materializeAbsoluteCapacitorWebBundle({
		artifact: current.artifact,
		...(auth ? { auth } : {}),
		buildDirectory,
		config: mobile,
		deviceCapabilities,
		projectRoot: options.projectRoot,
		runtimeFingerprint,
		...(sync ? { sync: true } : {}),
		...(syncSchema
			? { syncSchema: { components: syncSchema.components } }
			: {})
	});
	if (mobile.engine === 'expo') {
		await writeAbsoluteExpoProject(mobile, {
			projectRoot: options.projectRoot
		});
		await syncAbsoluteExpoWebAssets(mobile);
	}

	return current.artifact;
};
