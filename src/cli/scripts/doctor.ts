import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import {
	DoctorError,
	format,
	formatList,
	listPackages,
	parseDoctorArgs,
	runDiagnostics
} from '@absolutejs/doctor';
import { DEFAULT_PORT } from '../../constants';
import {
	findReplacements,
	type ReplacementFinding
} from '../../migrate/replacements';
import { loadRawConfig } from '../../utils/loadConfig';
import { isPortInUse, portListenerPids } from '../../utils/portInUse';
import {
	describeDuplicate,
	duplicatedAbsolutePackages,
	findAbsolutePackageCopies
} from '../absolutePackageCopies';
import { colors } from '../tuiPrimitives';
import { measureTypeCost, type TypeCostReport } from '../typeCost';
import {
	ANGULAR_RUNTIME_PACKAGES,
	typeGraphCoherence
} from '../typeGraphCoherence';
import { collectEnvVars } from './env';
import { diskReader } from './replacements';

type CheckStatus = 'fail' | 'ok' | 'warn';

type Check = { detail: string; label: string; status: CheckStatus };

const FRAMEWORK_FIELDS = [
	'reactDirectory',
	'vueDirectory',
	'svelteDirectory',
	'angularDirectory',
	'htmlDirectory',
	'htmxDirectory'
];

const projectRequire = createRequire(join(process.cwd(), 'package.json'));

// Typed factory: the `status` parameter constrains callers to a valid status,
// so every Check is correct without annotating each function's return type.
const check = (status: CheckStatus, label: string, detail: string) => ({
	detail,
	label,
	status
});

const readString = (source: object, key: string) => {
	const value: unknown = Reflect.get(source, key);

	return typeof value === 'string' ? value : undefined;
};

const resolveVersion = (specifier: string) => {
	try {
		const pkg: unknown = projectRequire(`${specifier}/package.json`);
		const version: unknown =
			pkg && typeof pkg === 'object' ? Reflect.get(pkg, 'version') : null;

		return typeof version === 'string' ? version : null;
	} catch {
		return null;
	}
};

const checkBun = () => check('ok', 'Bun runtime', `v${Bun.version}`);

const checkAbsolute = () => {
	const version = resolveVersion('@absolutejs/absolute');

	return version === null
		? check('fail', '@absolutejs/absolute', 'not resolvable here')
		: check('ok', '@absolutejs/absolute', `v${version}`);
};

const loadConfigOrNull = async () => {
	try {
		return await loadRawConfig();
	} catch {
		return null;
	}
};

const frameworkChecks = (config: object) =>
	FRAMEWORK_FIELDS.flatMap((field) => {
		const dir = readString(config, field);
		if (dir === undefined) return [];
		const label = `${field.replace('Directory', '')} pages`;

		return [
			existsSync(join(process.cwd(), dir))
				? check('ok', label, dir)
				: check('fail', label, `${dir} (missing)`)
		];
	});

const envCheck = async () => {
	const vars = await collectEnvVars();
	const missing = vars.filter((entry) => !entry.set);
	if (vars.length === 0) return check('ok', 'Env vars', 'no getEnv() usage');
	if (missing.length === 0) {
		return check('ok', 'Env vars', `all ${vars.length} set`);
	}

	return check(
		'fail',
		'Env vars',
		`missing ${missing.map((entry) => entry.key).join(', ')}`
	);
};

/** The port the dev server would take, resolved the way `absolute dev` does:
 *  ABSOLUTE_PORT, then PORT, then `dev.port` in the config, then the default. */
export const devPort = (
	config: object | null,
	env: Record<string, string | undefined> = process.env
) => {
	const dev: unknown = config ? Reflect.get(config, 'dev') : undefined;
	const configured =
		dev && typeof dev === 'object' ? Reflect.get(dev, 'port') : undefined;

	return (
		Number(env.ABSOLUTE_PORT) ||
		Number(env.PORT) ||
		(typeof configured === 'number' && configured > 0
			? configured
			: DEFAULT_PORT)
	);
};

export const portCheck = async (
	config: object | null,
	env: Record<string, string | undefined> = process.env
) => {
	const port = devPort(config, env);
	if (!(await isPortInUse(port))) {
		return check('ok', 'Dev port', `${port} free`);
	}
	const pids = portListenerPids(port);

	return check(
		'warn',
		'Dev port',
		pids.length > 0
			? `${port} in use by pid ${pids.join(', ')}`
			: `${port} in use`
	);
};

const typeGraphCheck = () => {
	const report = typeGraphCoherence.inspectTypeGraph(process.cwd());
	const duplicates = typeGraphCoherence.duplicateTypeGraphPackages(report);
	if (report.unresolved.length > 0) {
		return check(
			'fail',
			'Elysia type graph',
			`unresolved: ${report.unresolved
				.map((entry) => `${entry.consumer} → ${entry.packageName}`)
				.join(', ')}`
		);
	}
	if (duplicates.length > 0) {
		return check(
			'fail',
			'Elysia type graph',
			duplicates
				.map(
					(entry) =>
						`${entry.name}: ${entry.paths.length} physical copies`
				)
				.join(', ')
		);
	}
	const consumers = new Set(report.identities.map((entry) => entry.consumer));

	return check(
		'ok',
		'Elysia type graph',
		`${consumers.size} consumer${consumers.size === 1 ? '' : 's'} share one package identity`
	);
};

/* More than one copy of an `@absolutejs/*` package: two sets of types and
 * two module instances, which is how a nested copy breaks a typecheck the
 * app's own code did nothing to cause. A warning, not a failure: a nested
 * copy can be deliberate while its dependents catch up. */
const DUPLICATES_SHOWN = 5;

const absoluteDuplicates = () =>
	duplicatedAbsolutePackages(
		findAbsolutePackageCopies(
			typeGraphCoherence.findInstallRoot(process.cwd())
		)
	);

const absolutePackagesCheck = () => {
	const duplicated = absoluteDuplicates();
	if (duplicated.length === 0)
		return check('ok', 'AbsoluteJS packages', 'one copy of each');
	const shown = duplicated.slice(0, DUPLICATES_SHOWN).map(describeDuplicate);
	const more = duplicated.length - shown.length;

	return check(
		'warn',
		'AbsoluteJS packages',
		`${duplicated.length} installed more than once: ${shown.join('; ')}${more > 0 ? `; and ${more} more (--json lists every copy)` : ''}`
	);
};

const usesAngular = (config: object | null) =>
	config !== null && readString(config, 'angularDirectory') !== undefined;

/* Two physical copies of an Angular runtime package become two module
 * instances at runtime, and `inject()` then fails with NG0203. */
const angularRuntimeCheck = () => {
	const report = typeGraphCoherence.inspectTypeGraph(
		process.cwd(),
		ANGULAR_RUNTIME_PACKAGES
	);
	const duplicates = typeGraphCoherence.duplicateTypeGraphPackages(report);
	if (duplicates.length > 0) {
		return check(
			'fail',
			'Angular runtime',
			`${duplicates
				.map(
					(entry) =>
						`${entry.name}: ${entry.paths.length} physical copies`
				)
				.join(', ')} (run absolute doctor --fix)`
		);
	}

	return check(
		'ok',
		'Angular runtime',
		'one copy of each @angular/* runtime package'
	);
};

const STATUS_MARK: Record<CheckStatus, string> = {
	fail: `${colors.red}✗${colors.reset}`,
	ok: `${colors.green}✓${colors.reset}`,
	warn: `${colors.yellow}⚠${colors.reset}`
};

const renderCheck = (entry: Check, labelWidth: number) =>
	`  ${STATUS_MARK[entry.status]} ${entry.label.padEnd(labelWidth)}  ${colors.dim}${entry.detail}${colors.reset}`;

const printReport = (checks: Check[]) => {
	const labelWidth = Math.max(...checks.map((entry) => entry.label.length));
	const failed = checks.filter((entry) => entry.status === 'fail').length;
	const warned = checks.filter((entry) => entry.status === 'warn').length;
	const summary =
		failed > 0
			? `${colors.red}${failed} failed${colors.reset}`
			: `${colors.green}all good${colors.reset}`;
	const lines = checks.map((entry) => renderCheck(entry, labelWidth));
	process.stdout.write(
		`${lines.join('\n')}\n\n${colors.dim}${checks.length} checks · ${colors.reset}${summary}${colors.dim} · ${warned} warning${warned === 1 ? '' : 's'}${colors.reset}\n`
	);
};

/* Whether the app mounts `secureHeaders()`. It is opt-in by design — a
 * CSP arriving on an upgrade would break any app with an inline script or
 * a third-party widget — so this is the nudge instead: an app that never
 * mounts it sends no CSP, no COOP and no HSTS, and nothing else would
 * ever say so.
 *
 * Read from the source rather than the running app: `doctor` does not
 * boot the server, and a grep is honest about what it knows. A dynamic
 * `.use(plugins)` that happens to include it reads as missing, which
 * is a warning rather than a failure for that reason. */
const SERVER_CANDIDATES = [
	'src/backend/server.ts',
	'src/server.ts',
	'server.ts',
	'src/index.ts'
];

const secureHeadersCheck = () => {
	const found = SERVER_CANDIDATES.map((candidate) =>
		join(process.cwd(), candidate)
	).find((path) => existsSync(path));
	if (!found)
		return check(
			'warn',
			'Security headers',
			`no server entry found (looked for ${SERVER_CANDIDATES.join(', ')})`
		);
	const source = readFileSync(found, 'utf-8');
	if (source.includes('secureHeaders('))
		return check(
			'ok',
			'Security headers',
			`secureHeaders() mounted in ${relative(process.cwd(), found)}`
		);

	return check(
		'warn',
		'Security headers',
		`secureHeaders() is not mounted in ${relative(process.cwd(), found)}, so no CSP, COOP or HSTS is sent. Add .use(secureHeaders()) — and hsts: true once the app is HTTPS-only.`
	);
};

/* Above these a type-aware lint process (which holds the program and more)
 * no longer fits a small workspace, and checking is slow enough to notice. */
const TYPE_MEMORY_BUDGET_BYTES = 1.5 * 1024 * 1024 * 1024;
const TYPE_CHECK_BUDGET_MS = 20_000;
const SLOW_FILE_MS = 2_000;
const BYTES_PER_GB = 1024 * 1024 * 1024;
const MS_PER_SECOND = 1000;
const THOUSAND = 1000;
const SLOWEST_SHOWN = 3;
const seconds = (milliseconds: number) =>
	`${(milliseconds / MS_PER_SECOND).toFixed(1)} s`;
const thousands = (count: number | null) =>
	count === null ? '?' : `${Math.round(count / THOUSAND)}k`;

/* A client spanning more endpoints than this is typed from (nearly) the whole
 * server: embroidery-place's treaty<Server> spans its full API, its per-sub-app
 * clients a few dozen each. */
const EDEN_CLIENT_ENDPOINT_BUDGET = 150;

const edenCheck = (clients: TypeCostReport['edenClients']) => {
	const wide = clients.filter(
		({ endpoints }) => endpoints > EDEN_CLIENT_ENDPOINT_BUDGET
	);
	if (wide.length === 0)
		return check(
			'ok',
			'Eden clients',
			clients.length === 0
				? 'no Eden clients'
				: `${clients.length} client${clients.length === 1 ? '' : 's'}, the widest ${clients[0]?.endpoints} endpoints`
		);

	return check(
		'warn',
		'Eden clients',
		`${wide
			.map(
				({ endpoints, file, line, typeName }) =>
					`${file}:${line} treaty<${typeName}> spans ${endpoints} endpoints`
			)
			.join(
				', '
			)}. Every file using it expands all of their types; a client per sub-app (treaty<typeof catalogRoutes>) expands only that sub-app's.`
	);
};

/** What `doctor --types` adds: the program's cost, the files that drive it,
 *  packages installed twice, and Eden clients typed from the whole server. */
export const typeCostChecks = (report: TypeCostReport) => {
	const gigabytes = (report.memoryBytes / BYTES_PER_GB).toFixed(1);
	const overMemory = report.memoryBytes > TYPE_MEMORY_BUDGET_BYTES;
	const overTime = report.checkMs > TYPE_CHECK_BUDGET_MS;
	const advice = [
		overMemory
			? 'Type-aware lint and the editor hold this program in every process, so a small workspace runs out of memory.'
			: '',
		overTime
			? 'Every type-aware lint and editor start waits on this check.'
			: '',
		overMemory || overTime ? 'The checks below say what to cut.' : ''
	]
		.filter(Boolean)
		.join(' ');
	const [slowest] = report.slowestFiles;
	const checks: Check[] = [
		check(
			overMemory || overTime ? 'warn' : 'ok',
			'Type cost',
			`${report.files} files, ${gigabytes} GB, ${seconds(report.checkMs)} to check (${thousands(report.types)} types, ${thousands(report.instantiations)} instantiations; ${thousands(report.declarationLines)} lines of package declarations, ${thousands(report.projectLines)} of your own)${advice ? `. ${advice}` : ''}`
		),
		check(
			slowest && slowest.milliseconds > SLOW_FILE_MS ? 'warn' : 'ok',
			'Slowest type checks',
			report.slowestFiles
				.slice(0, SLOWEST_SHOWN)
				.map(
					({ file, milliseconds }) =>
						`${file} ${seconds(milliseconds)}`
				)
				.join(', ') || 'nothing to check'
		),
		report.duplicates.length === 0
			? check('ok', 'Duplicate typings', 'every package is loaded once')
			: check(
					'warn',
					'Duplicate typings',
					report.duplicates
						.map(
							({ copies, lines, name }) =>
								`${name} is loaded ${copies.length} times (${thousands(lines)} lines: ${copies.map(({ version }) => version ?? '?').join(', ')}); a package pinning its own copy should take it as a peer`
						)
						.join('; ')
				),
		edenCheck(report.edenClients)
	];

	return checks;
};

const frameworkChecksForProject = async () => {
	const config = await loadConfigOrNull();
	const configCheck =
		config === null
			? check('fail', 'Config', 'absolute.config.ts not found or invalid')
			: check('ok', 'Config', 'absolute.config.ts loaded');
	const [env, port, replacements] = await Promise.all([
		envCheck(),
		portCheck(config),
		findReplacements(diskReader(process.cwd()))
	]);

	return [
		checkBun(),
		checkAbsolute(),
		typeGraphCheck(),
		absolutePackagesCheck(),
		...(usesAngular(config) ? [angularRuntimeCheck()] : []),
		configCheck,
		...(config === null ? [] : frameworkChecks(config)),
		env,
		port,
		secureHeadersCheck(),
		...replacements.map(replacementCheck)
	];
};

/* A tool or rule AbsoluteJS has a better 1:1 replacement for: advice, never
 * a failure. `absolute migrate --replacements` shows and applies it. */
const replacementCheck = (finding: ReplacementFinding) =>
	check(
		'warn',
		'Better replacement',
		`${finding.replaces} → ${finding.replacement} (${finding.location}): ${finding.title}. ${
			finding.blocked
				? `Not automatic: ${finding.blocked}`
				: 'Run absolute migrate --replacements to see it, --apply to make it.'
		}`
	);

// Create the framework directory (+ pages/) when it's configured but missing.
const fixFrameworkDirs = (cwd: string, config: object) => {
	const fixes: string[] = [];
	for (const field of FRAMEWORK_FIELDS) {
		const dir = readString(config, field);
		if (dir === undefined || existsSync(join(cwd, dir))) continue;
		mkdirSync(join(cwd, dir, 'pages'), { recursive: true });
		fixes.push(`created ${dir}/pages`);
	}

	return fixes;
};

// Scaffold any unset getEnv() keys into .env.example (placeholders only — never
// invents secret values).
const fixEnvExample = async (cwd: string) => {
	const missing = (await collectEnvVars()).filter((entry) => !entry.set);
	if (missing.length === 0) return null;
	const envExample = join(cwd, '.env.example');
	const existing = existsSync(envExample)
		? readFileSync(envExample, 'utf-8')
		: '';
	const existingKeys = new Set(
		existing.split('\n').map((line) => line.split('=')[0]?.trim())
	);
	const toAdd = missing.filter((entry) => !existingKeys.has(entry.key));
	if (toAdd.length === 0) return null;
	const prefix =
		existing === '' || existing.endsWith('\n') ? existing : `${existing}\n`;
	writeFileSync(
		envExample,
		`${prefix}${toAdd.map((entry) => `${entry.key}=`).join('\n')}\n`
	);

	return `added ${toAdd.length} key(s) to .env.example`;
};

const applyFixes = async (json: boolean) => {
	const cwd = process.cwd();
	const config = await loadConfigOrNull();
	const fixes = config ? fixFrameworkDirs(cwd, config) : [];
	const envFix = await fixEnvExample(cwd);
	if (envFix) fixes.push(envFix);
	const reports = [
		typeGraphCoherence.inspectTypeGraph(cwd),
		...(usesAngular(config)
			? [
					typeGraphCoherence.inspectTypeGraph(
						cwd,
						ANGULAR_RUNTIME_PACKAGES
					)
				]
			: [])
	];
	const graphFixes = reports.flatMap((report) =>
		typeGraphCoherence.alignTypeGraphOverrides(report)
	);
	const removedPackages = reports.flatMap((report) =>
		typeGraphCoherence.removeDuplicateTypeGraphPackages(report)
	);
	const [report] = reports;
	if (report && (graphFixes.length > 0 || removedPackages.length > 0)) {
		const install = Bun.spawnSync(['bun', 'install', '--force'], {
			cwd: report.installRoot,
			stderr: 'inherit',
			stdout: json ? 'ignore' : 'inherit'
		});
		if (install.exitCode !== 0) {
			throw new Error(
				'bun install --force failed while repairing type graph'
			);
		}
		fixes.push(
			`aligned ${graphFixes.join(', ') || 'existing overrides'}, removed ${removedPackages.length} stale package cop${removedPackages.length === 1 ? 'y' : 'ies'}, and rebuilt bun.lock`
		);
	}

	return fixes;
};

const frameworkReport = async (options: ReturnType<typeof parseDoctorArgs>) => {
	const fixes = options.fix ? await applyFixes(options.json) : null;
	if (fixes && !options.json) {
		const head = fixes.length
			? fixes
					.map(
						(fix) => `  ${colors.green}fixed${colors.reset} ${fix}`
					)
					.join('\n')
			: `  ${colors.dim}nothing to fix${colors.reset}`;
		process.stdout.write(`${head}\n\n`);
	}

	const types = options.types ? measureTypeCost(process.cwd()) : null;
	const checks = [
		...(await frameworkChecksForProject()),
		...(types ? typeCostChecks(types) : [])
	];

	return {
		absoluteDuplicates: absoluteDuplicates(),
		checks,
		fixes,
		...(types ? { types } : {})
	};
};

const doctor = async (args: string[]) => {
	const options = parseDoctorArgs(args, 'framework');
	if (options.list) {
		const packages = listPackages(options);
		console.log(
			options.json
				? JSON.stringify({ packages, schemaVersion: 1 })
				: formatList(packages)
		);

		return;
	}
	const framework = options.includeFramework
		? await frameworkReport(options)
		: null;
	const report =
		options.frameworkOnly || (framework && !existsSync('package.json'))
			? null
			: await runDiagnostics(options);
	const checks = [...(framework?.checks ?? []), ...(report?.checks ?? [])];
	if (options.json) {
		console.log(
			JSON.stringify(
				{
					...framework,
					checks,
					...(report
						? {
								packages: report.packages,
								schemaVersion: report.schemaVersion
							}
						: {}),
					...(!framework && report
						? { exitCode: report.exitCode }
						: {})
				},
				null,
				2
			)
		);
	} else {
		if (framework) printReport(framework.checks);
		if (report && (!framework || report.packages.length))
			console.log(format(report));
	}
	if (checks.some((entry) => entry.status === 'fail')) process.exitCode = 1;
};

export const runDoctor = async (args: string[]) => {
	try {
		await doctor(args);
	} catch (error) {
		const message =
			error instanceof DoctorError
				? error.message
				: 'Unable to inspect the project. Check local permissions and configuration.';
		if (args.includes('--json'))
			console.log(
				JSON.stringify({
					error: message,
					exitCode: 2,
					schemaVersion: 1
				})
			);
		else console.error(message);
		process.exitCode = 2;
	}
};
