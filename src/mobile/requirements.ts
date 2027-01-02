import { existsSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import type { MobileConfig } from '../../types/build';
import { missingAbsoluteMobileAssociationIdentities } from './associationFiles';
import {
	configuresAbsoluteMobileDeepLinks,
	normalizeAbsoluteMobileConfig,
	type NormalizedAbsoluteMobileConfig
} from './config';
import {
	resolveAbsoluteDeviceCapabilityPlan,
	unmetAbsoluteDeviceCapabilityPackages
} from './deviceCapabilities';
import { projectUsesAbsoluteAuth, projectUsesAbsoluteSync } from './nativeAuth';
import {
	readAbsoluteMobileRouteGraph,
	type AbsoluteMobileMountStatus,
	type AbsoluteMobileRouteGraph
} from './routeGraph';
import { matchesAbsoluteMobileRoutePattern } from './routeMatcher';
import { discoverAbsoluteSyncSchema } from './syncSchema';

/* Everything a mobile build asserts about the project, decided together from
 * config, package.json, installed packages and source. Nothing in the app is
 * executed, so the check needs none of its secrets and runs before the build
 * does any work. */

export const ABSOLUTE_MOBILE_REQUIREMENTS_FORMAT = 1 as const;

export type AbsoluteMobileRequirementId =
	| 'capability-packages'
	| 'config'
	| 'deep-links.android'
	| 'deep-links.apple'
	| 'entry-route'
	| 'expo-native-routes'
	| 'native-auth.oidc'
	| 'push.auth'
	| 'push.registrar'
	| 'server-entry'
	| 'sync-schema'
	| 'updates.registry';

export type AbsoluteMobileRequirement = {
	detail: string;
	/** What to change. Present unless the requirement is met. */
	fix?: string;
	id: AbsoluteMobileRequirementId;
	/** Exact specs to install, when the fix is an install. */
	packages?: string[];
	/** `unverified` depends on values only the running app has. It is reported
	 * and does not stop a build. */
	status: 'met' | 'unmet' | 'unverified';
};

export type AbsoluteMobileRequirementsReport = {
	format: typeof ABSOLUTE_MOBILE_REQUIREMENTS_FORMAT;
	ready: boolean;
	requirements: AbsoluteMobileRequirement[];
};

type RequirementContext = {
	graph: AbsoluteMobileRouteGraph | undefined;
	mobile: NormalizedAbsoluteMobileConfig;
	projectRoot: string;
};

const OIDC_FIX =
	"Mount Auth's OIDC provider in the server: `.use(await auth({ …, oidc: { issuer, signingKey, getUserId, clientStore, authorizationCodeStore, refreshTokenStore } }))` from @absolutejs/auth, with `issuer` set to mobile.server.productionOrigin. AbsoluteJS provisions the app's public PKCE client itself.";
const PUSH_FIX =
	'Pass a trusted server-side registrar to auth({ push: … }) from @absolutejs/auth.';

const errorMessage = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

const met = (
	id: AbsoluteMobileRequirementId,
	detail: string
): AbsoluteMobileRequirement => ({ detail, id, status: 'met' });

const unmet = (
	id: AbsoluteMobileRequirementId,
	detail: string,
	fix: string
): AbsoluteMobileRequirement => ({ detail, fix, id, status: 'unmet' });

const mountRequirement = (
	id: AbsoluteMobileRequirementId,
	status: AbsoluteMobileMountStatus,
	text: { fix: string; missing: string; mounted: string; unknown: string }
): AbsoluteMobileRequirement => {
	if (status === 'mounted') return met(id, text.mounted);
	if (status === 'missing') return unmet(id, text.missing, text.fix);

	return { detail: text.unknown, fix: text.fix, id, status: 'unverified' };
};

const MARKS = { met: '✓', unmet: '✗', unverified: '?' } as const;

const renderRequirement = ({
	detail,
	fix,
	id,
	status
}: AbsoluteMobileRequirement) =>
	`${MARKS[status]} ${id}: ${detail}${fix ? `\n    Fix: ${fix}` : ''}`;

/** Names every unmet requirement and its fix in one message. */
export class AbsoluteMobileRequirementsError extends TypeError {
	readonly report: AbsoluteMobileRequirementsReport;

	constructor(report: AbsoluteMobileRequirementsReport) {
		const failed = report.requirements.filter(
			({ status }) => status === 'unmet'
		);
		super(
			[
				`The mobile build needs ${failed.length} change(s) to this project:`,
				...failed.map((entry) => `  ${renderRequirement(entry)}`),
				'Run `absolute mobile check` to check again without building.'
			].join('\n')
		);
		this.name = 'AbsoluteMobileRequirementsError';
		this.report = report;
	}
}

export const absoluteMobileOidcRequirement = (
	status: AbsoluteMobileMountStatus
) =>
	mountRequirement('native-auth.oidc', status, {
		fix: OIDC_FIX,
		missing:
			'@absolutejs/auth is installed, but its OIDC provider is not mounted. Native sign-in needs it to provision a public PKCE client.',
		mounted: 'The server mounts the Auth OIDC provider.',
		unknown:
			'@absolutejs/auth is installed, and whether the server mounts its OIDC provider depends on code that only runs with the app.'
	});

export const absoluteMobilePushRequirement = (
	status: AbsoluteMobileMountStatus
) =>
	mountRequirement('push.registrar', status, {
		fix: PUSH_FIX,
		missing:
			'@absolutejs/devices pushNotifications is used, but Auth push is not configured.',
		mounted: 'The server configures Auth push.',
		unknown:
			'@absolutejs/devices pushNotifications is used, and whether the server configures Auth push depends on code that only runs with the app.'
	});

const serverEntryRequirements = ({ graph, mobile }: RequirementContext) => {
	if (!graph) return [];
	if (!graph.exportsServer)
		return [
			unmet(
				'server-entry',
				'The server entry does not export its Elysia app.',
				'Export the app from the server entry as `server`, `app`, or the default export.'
			)
		];
	// An unreadable graph is settled at the end of the build, by loading the
	// server, so it is not a failure here.
	if (!graph.complete) {
		const [first] = graph.unresolved;

		return [
			{
				detail: `The mobile routes cannot be read from the source${first ? ` (${first.location}: ${first.reason})` : ''}, so the build has to start the server to list them, with everything it does at import.`,
				fix: 'Register page routes with literal paths on an app built from `new Elysia()` and mounted unconditionally, or give the build every environment variable the server needs to start.',
				id: 'server-entry',
				status: 'unverified'
			} satisfies AbsoluteMobileRequirement
		];
	}
	const requirements = [
		met(
			'server-entry',
			`The server exports its app as \`${graph.exportName}\` with ${graph.routes.length} mobile page route(s).`
		)
	];
	const { pathname } = new URL(mobile.entry, 'https://absolute.invalid');
	const entryRoute = graph.routes.some(
		({ method, pattern }) =>
			method === 'GET' &&
			matchesAbsoluteMobileRoutePattern(pattern, pathname)
	);
	requirements.push(
		entryRoute
			? met(
					'entry-route',
					`mobile.entry ${mobile.entry} is a page route.`
				)
			: unmet(
					'entry-route',
					`mobile.entry ${mobile.entry} does not match a page route of the server.`,
					graph.routes.length > 0
						? `Set mobile.entry to one of the page routes: ${graph.routes.map(({ pattern }) => pattern).join(', ')}.`
						: "Register the entry page as `.get('<path>', () => handle…PageRequest(…))` with a literal path."
				)
	);

	return requirements;
};

const deepLinkRequirements = (
	config: MobileConfig,
	{ mobile }: RequirementContext
) => {
	if (!configuresAbsoluteMobileDeepLinks(config)) return [];
	const missing = missingAbsoluteMobileAssociationIdentities(mobile);

	return mobile.platforms.map((platform) => {
		const isApple = platform === 'ios';
		const id = isApple ? 'deep-links.apple' : 'deep-links.android';
		const name = isApple ? 'iOS' : 'Android';
		const identity = missing.find((entry) => entry.platform === name);
		if (!identity)
			return met(
				id,
				`The ${name} deep-link association identity is set.`
			);

		return unmet(
			id,
			`mobile.deepLinks is configured and ${platform} is a mobile platform, but ${identity.field} is not set, so the ${name} association file cannot be published.`,
			isApple
				? `Set ${identity.field} to the ten-character Apple Team ID, or remove mobile.deepLinks.`
				: `Set ${identity.field} to the SHA-256 fingerprint of every certificate that signs the app, or remove mobile.deepLinks.`
		);
	});
};

const capabilityRequirements = ({
	graph,
	mobile,
	projectRoot
}: RequirementContext) => {
	const plan = resolveAbsoluteDeviceCapabilityPlan(
		projectRoot,
		mobile.engine
	);
	const requirements: AbsoluteMobileRequirement[] = [];
	// The Expo shell installs its own packages in its generated project.
	if (mobile.engine === 'capacitor') {
		const names = plan.capabilities.join(', ');
		const packages = unmetAbsoluteDeviceCapabilityPackages(
			projectRoot,
			plan
		);
		requirements.push(
			packages.length === 0
				? met(
						'capability-packages',
						`Every package for the device capabilities ${names} is installed.`
					)
				: {
						...unmet(
							'capability-packages',
							`Device capabilities ${names} require ${packages.join(', ')}.`,
							`Run \`bun add --exact ${packages.join(' ')}\` and commit package.json and the lockfile. \`absolute mobile sync\` installs them too.`
						),
						packages
					}
		);
	}
	if (!plan.capabilities.includes('pushNotifications')) return requirements;
	if (!projectUsesAbsoluteAuth(projectRoot))
		requirements.push(
			unmet(
				'push.auth',
				'Portable push notifications require @absolutejs/auth, so provider tokens are registered without exposing identity controls to page code.',
				'Run `absolute add auth`, then configure auth({ push: … }).'
			)
		);
	else if (graph)
		requirements.push(absoluteMobilePushRequirement(graph.push));

	return requirements;
};

const expoRouteRequirements = ({ mobile, projectRoot }: RequirementContext) =>
	Object.entries(mobile.expoNativeRoutes)
		.filter(([, module]) => !existsSync(module))
		.map(([route, module]) =>
			unmet(
				'expo-native-routes',
				`Expo native route ${route} references missing module ${relative(projectRoot, module).replaceAll('\\', '/')}.`,
				'Create the module, or remove the route from mobile.routes.native.'
			)
		);

const syncRequirements = ({ projectRoot }: RequirementContext) => {
	if (
		!projectUsesAbsoluteAuth(projectRoot) ||
		!projectUsesAbsoluteSync(projectRoot)
	)
		return [];
	discoverAbsoluteSyncSchema(projectRoot);

	return [met('sync-schema', 'The Sync local schema metadata is valid.')];
};

const updateRequirements = ({ mobile, projectRoot }: RequirementContext) => {
	const registry = mobile.updateServer?.registryModule;
	if (!mobile.updates || !mobile.updateServer?.autoMount || !registry)
		return [];
	const path = resolve(projectRoot, registry);
	const name = relative(projectRoot, path).replaceAll('\\', '/');

	return [
		existsSync(path)
			? met('updates.registry', `The update registry ${name} exists.`)
			: unmet(
					'updates.registry',
					`mobile.updates is configured, but its registry module ${name} does not exist.`,
					'Run `absolute mobile update provision`.'
				)
	];
};

const attempt = (
	id: AbsoluteMobileRequirementId,
	fix: string,
	read: () => AbsoluteMobileRequirement[]
) => {
	try {
		return read();
	} catch (error) {
		return [unmet(id, errorMessage(error), fix)];
	}
};

const createReport = (
	requirements: AbsoluteMobileRequirement[]
): AbsoluteMobileRequirementsReport => ({
	format: ABSOLUTE_MOBILE_REQUIREMENTS_FORMAT,
	ready: requirements.every(({ status }) => status !== 'unmet'),
	requirements
});

/** Check every requirement of a mobile build at once. Also returns the route
 * graph, which a build goes on to capture from. */
export const checkAbsoluteMobileRequirements = (options: {
	entry: string;
	mobile: MobileConfig;
	projectRoot: string;
}) => {
	const projectRoot = resolve(options.projectRoot);
	const entry = resolve(projectRoot, options.entry);
	let mobile: NormalizedAbsoluteMobileConfig;
	try {
		mobile = normalizeAbsoluteMobileConfig(options.mobile, projectRoot);
	} catch (error) {
		// Every other requirement is derived from a valid config.
		return {
			graph: undefined,
			report: createReport([
				unmet(
					'config',
					errorMessage(error),
					'Correct the mobile block of absolute.config.ts. The other requirements are checked once it is valid.'
				)
			])
		};
	}
	const hasEntry = existsSync(entry);
	const graph = hasEntry
		? readAbsoluteMobileRouteGraph({ entry, projectRoot })
		: undefined;
	const context: RequirementContext = { graph, mobile, projectRoot };
	const requirements = [
		met('config', 'The mobile config is valid.'),
		...(hasEntry
			? serverEntryRequirements(context)
			: [
					unmet(
						'server-entry',
						`The server entry ${relative(projectRoot, entry).replaceAll('\\', '/')} does not exist.`,
						'Pass the path of the server entry.'
					)
				]),
		...attempt(
			'capability-packages',
			'Run `bun install`, then `absolute mobile sync`.',
			() => capabilityRequirements(context)
		),
		...(graph && projectUsesAbsoluteAuth(projectRoot)
			? [absoluteMobileOidcRequirement(graph.oidc)]
			: []),
		...deepLinkRequirements(options.mobile, context),
		...attempt(
			'sync-schema',
			"Correct the package's absolutejs.sync.localSchema metadata, or update the package.",
			() => syncRequirements(context)
		),
		...updateRequirements(context),
		...expoRouteRequirements(context)
	];

	return { graph, report: createReport(requirements) };
};

export const renderAbsoluteMobileRequirements = (
	report: AbsoluteMobileRequirementsReport
) => {
	const unmetCount = report.requirements.filter(
		({ status }) => status === 'unmet'
	).length;

	return [
		...report.requirements.map(renderRequirement),
		'',
		report.ready
			? 'Mobile build requirements are met.'
			: `${unmetCount} mobile build requirement(s) not met.`
	].join('\n');
};
