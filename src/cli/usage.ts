import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { nearestName } from '../utils/nearestName';

/* `absolute --help`, `absolute --version`, and rejecting a flag no command
 * reads.
 *
 * What was here before: `--help` and `--version` were treated as command
 * names, so `absolute --help` printed `Unknown command: --help`, sent the
 * whole usage list to STDERR and exited 1 — a help that fails, so
 * `absolute --help | less` showed nothing and a script checking the exit
 * code saw an error. `--version` printed no version at all, and nothing
 * else did either: `absolute info` reports the OS, Bun and the package
 * versions but is not what anyone types to answer "what am I running".
 *
 * And an unknown flag was ignored in silence. `absolute typecheck
 * --bogus-flag --config` ran the full typecheck and exited 0, including
 * the `--config` with no value after it.
 *
 * Why only SOME commands validate their flags: 25 of the 37 forward their
 * whole argument list to a script that parses it itself — `eslint` and
 * `prettier` pass theirs to the underlying tool, `db` and `mobile` have
 * their own subcommands and options. Validating those here would reject
 * arguments that work today, so they are listed as pass-through and left
 * alone. The 12 that do validate are the ones whose flags this dispatcher
 * reads in full, which includes every command a new user types first. */

/** Flags every command accepts, so a command's own list need not repeat
 *  them. `--config` was read by nine commands and documented by none. */
export const GLOBAL_FLAGS: Readonly<Record<string, 'boolean' | 'value'>> = {
	'--config': 'value',
	'--help': 'boolean',
	'-h': 'boolean'
};

/* The flags each validated command reads, taken from the dispatcher in
 * index.ts rather than from the help text, because the help text did not
 * mention `--config` at all. A command absent from here is pass-through:
 * its arguments belong to the script it hands them to. */
const COMMAND_FLAGS: Readonly<
	Record<string, Readonly<Record<string, 'boolean' | 'value'>>>
> = {
	analyze: {
		'--check': 'boolean',
		'--json': 'boolean',
		'--modules': 'boolean',
		'--outdir': 'value',
		'--pages': 'boolean',
		'--save': 'boolean',
		'--treemap': 'value'
	},
	bench: {
		'--check': 'boolean',
		'--json': 'boolean',
		'--outdir': 'value',
		'--save': 'boolean'
	},
	build: { '--outdir': 'value', '--profile': 'boolean' },
	compile: {
		'--aot': 'boolean',
		'--aot-reuse-key': 'value',
		'--config': 'value',
		'--jit': 'boolean',
		'--outdir': 'value',
		'--outfile': 'value',
		'--private-dependency-maps': 'value',
		'--signing-key': 'value',
		'--target': 'value'
	},
	dev: {
		'--android-device': 'value',
		'--eager': 'boolean',
		'--host': 'boolean',
		'--ios-device': 'value',
		'--no-mobile': 'boolean',
		'--port': 'value'
	},
	export: {
		'--flat': 'boolean',
		'--json': 'boolean',
		'--outdir': 'value',
		'--precompressed': 'boolean',
		'--to': 'value'
	},
	info: {},
	links: {},
	migrate: {
		'--apply': 'boolean',
		'--check': 'boolean',
		'--json': 'boolean',
		'--no-verify': 'boolean',
		'--path': 'value',
		'--replacements': 'boolean',
		'--target': 'value'
	},
	mkcert: {},
	prepare: { '--outdir': 'value' },
	preview: { '--outdir': 'value', '--prebuilt': 'boolean' },
	'resolve-stack': {
		'--binary': 'value',
		'--diagnostics': 'value',
		'--public-key': 'value',
		'--stack': 'value'
	},
	'run-aot': {
		'--manifest': 'value',
		'--runtime': 'value',
		'--sha256': 'value'
	},
	start: { '--outdir': 'value', '--prebuilt': 'boolean' },
	'tunnel-relay': {},
	typecheck: {},
	upgrade: { '--dry-run': 'boolean', '--to': 'value', '--yes': 'boolean' },
	workspace: { '--no-tui': 'boolean' }
};

/** One line per command, as `absolute --help` lists them. `absolute
 *  <command> --help` prints only the lines that begin with that command:
 *  it used to print this whole list, so a command's own flags were hard to
 *  find and its help looked unreachable. */
export const COMMAND_USAGE: readonly string[] = [
	'dev [entry] [--port n] [--host] [--eager] [--no-mobile] [--android-device serial] [--ios-device identifier] Start web and configured mobile development (--port picks the port, --host listens on the network, --eager builds every page at boot instead of on first request)',
	'workspace dev [--no-tui] Start multi-service workspace dev',
	'build [--outdir dir] [--profile] Build production assets',
	'prepare [entry] [--outdir dir] Build production assets and server without launching',
	'start [entry] [--outdir dir] [--prebuilt] Start production server',
	'preview [entry] [--outdir dir] [--prebuilt] Build for production and serve it locally (the same as start)',
	'test [--dom] [bun test arguments] Run bun test with Svelte, Vue and stylesheet imports handled (--dom compiles for a browser DOM)',
	'resolve-stack --binary <file> --diagnostics <dir> --public-key <pem> [--stack <file>] Verify private dependency maps and optionally resolve stack frames offline',
	'run-aot --manifest <file> --sha256 <trusted digest> --runtime <bun path> Verify and start a shared AOT program on Linux',
	'compile [entry] [--outdir dir] [--outfile path] [--config file] [--target platform] [--jit | --aot [--aot-reuse-key file]] [--private-dependency-maps dir --signing-key pem] Compile standalone (JIT default). Experimental --aot also writes a shared program on Bun 1.5',
	'export [entry] [--to dir] [--outdir dir] [--flat] [--precompressed] [--json] Build, pre-render and assemble a directory for a static host',
	'mobile <init|sync|assets|inspect|ci|pair|remotes|doctor|test> Manage Capacitor apps and the experimental Expo hybrid shell',
	'config [--port n] Open the unified config UI (ESLint, tsconfig, Prettier)',
	'db <backup|restore|seed> Backup/restore (ORM-agnostic JSON, upsert by PK) PostgreSQL, CockroachDB, MySQL, MariaDB, SingleStore, SQLite, libSQL/Turso or SQL Server, or run the seed script',
	'doctor [--fix] [--production] [--dry-run] [--install] [--json] [--types] [--framework-only | --metadata-only | --list | --all | --package <name> | --auth | --blob | --commerce | --commerce-barcodes | --deploy | --secrets | --dispatch | --sync-pack-notifications | --voice | --ai | --wallet | --wallet-stripe | --billing | --policy | --outcomes | --agent-reputation | --sync | --discover | --engagement | --queue | --compute [--build]] Diagnose the project and installed packages. Use --evidence <file> with --deploy, --dispatch, --voice, --ai, --wallet, --wallet-stripe, --billing, --queue, --compute or --sync to review a recent local report, including deployment readiness, messaging delivery, Voice readiness, AI preflight, stream outcomes, Stripe settlement and Wallet funding policy. Use --observability --production to check managed capture and relay configuration. Add --probe-observability to --browser only on an isolated loopback test app to submit a synthetic error and replay. List doctor.browser journeys offline with --list-scenarios. Run --browser <origin> --scenario <name> (repeatable) or --scenario all. Use --browser <url> with project Playwright for live Chromium diagnostics. Add --ready <css> for startup and --navigate /path [--arrived <css>] for a same-document link. Run --framework-only --production after absolute build to check SSR, hydration and browser files. Use --production with a package or --all to review persistence, process-local buses and development flags. Recover interrupted installs with --fix. Preview local repairs with --fix --dry-run. Select a package to reconcile inherited aliases. Add --track-aliases to track matching entries even in a customized alias table. Use --fix --install to stage dependency repairs without lifecycle scripts. --types measures type-checking costs. Use --metadata-only to skip config and provider execution',
	'env [--check] [--json] Report env vars the app reads (getEnv) and which are missing',
	'add <framework> [--no-install] [--zone] Add a framework (deps, config, starter page); --zone sets up Angular with zone.js change detection',
	"analyze [--save] [--json] [--check] [--pages] [--modules] [--treemap FILE] Bundle sizes, a diff against a saved baseline, the size budgets in your config as a gate, every page's JavaScript following its imports, or which modules a bundle is made of",
	'bench [--save] [--json] [--check] Build time, bundle size and render throughput, against a committed baseline',
	'api [--open] [--json] Show the API surface or open the OpenAPI UI (@elysia/openapi)',
	'eslint        Run ESLint (cached)',
	'lint-proof <run|verify> -- <command> Record or verify an exact-source local lint pass',
	'proof <run|verify> -- <command> Record or verify a signed pass of any command (a test suite) on this exact tree and Bun',
	'generate <page|api|component> <name> [--framework <fw>] Scaffold a page, API plugin, or component',
	'htmx [version] Self-host htmx — report or install/upgrade the pinned copy',
	'info          Print system info for bug reports',
	'inspect [--json] Live request inspector for a running dev server',
	'islands [--sizes] [--json] List islands by framework, hydration, pages (cross-framework aware)',
	'remove <framework> [--prune] Remove a framework from config (keeps source)',
	"logs <name> [-f] [-n <lines>] Tail a running server's log by name",
	"ls [--sizes] [--budget <size>] [--json] List the project's pages by framework",
	'mem [--json] | mem diff <a> <b>  Memory report (RSS), or diff two heap snapshots',
	'ps [--watch] [--json] [--kill <pid|port>] [--kill-all] List/manage running servers',
	'fmt [--check] Format with bun fmt (Bun 1.4.4+; reads your Prettier config)',
	'prettier      Run Prettier check (cached)',
	'routes [--json] List every route (pages + API) of a running dev server',
	'typecheck     Run type checkers for all frameworks',
	'links [--config path] Report literal <a href="/…"> links no route serves (exits 1 on findings)',
	'content [paths…] [--url origin] [--min-words n] [--strict] [--json] Report what each page of a running server says to a crawler that runs no JavaScript (exits 1 on findings)',
	'upgrade [--to version] [--dry-run] Apply the migrations between the installed version and a newer one, and list the ones a person has to make',
	'migrate       Report what moving this project to AbsoluteJS involves',
	'migrate --replacements [--apply] Tools and rules AbsoluteJS replaces 1:1, checked before and after',
	'migrate --target next [--apply] Convert a Next.js app (Pages or App Router) to file routes',
	'bun-patch [status|install|remove|reset] Bun with the React Fast Refresh fix (oven-sh/bun#32919)',
	'scan          Check source exposure, dependencies and registry images',
	'telemetry     Manage anonymous telemetry',
	'tunnel-relay  Run the public reverse-tunnel relay (for webhook dev)'
];

/* Named here because nine commands read `--config` and the command lines
 * mention it on only some of them, which made an accepted flag look like
 * an unknown one. */
const GLOBAL_FLAG_USAGE: readonly string[] = [
	'  --config <path> Use this config instead of ./absolute.config.ts',
	'  --help, -h      Print help',
	'  --version, -v   Print the installed @absolutejs/absolute version'
];

/** The full help: every command, then the global flags. */
export const HELP_FLAGS = new Set(['--help', '-h', 'help']);
export const VERSION_FLAGS = new Set(['--version', '-v']);
export const commandUsageLines = (command: string) => {
	const own = COMMAND_USAGE.filter(
		(line) => line === command || line.startsWith(`${command} `)
	);
	if (own.length === 0) return null;

	return [
		'Usage:',
		...own.map((line) => `  absolute ${line}`),
		'',
		'Global flags:',
		...GLOBAL_FLAG_USAGE
	];
};
export const usageLines = () => [
	'Usage: absolute <command>',
	'Commands:',
	...COMMAND_USAGE.map((line) => `  ${line}`),
	'',
	'Global flags:',
	...GLOBAL_FLAG_USAGE
];
/** Whether this command's flags are checked. False for a command that
 *  forwards its arguments to something else. */
export const validatesFlags = (command: string) =>
	Object.hasOwn(COMMAND_FLAGS, command);

export type FlagProblem = { message: string };

const problemFor = (
	command: string,
	flag: string,
	value: string | undefined,
	known: Readonly<Record<string, 'boolean' | 'value'>>
) => {
	const kind = known[flag];
	if (kind === undefined) {
		const suggestion = nearestName(flag, Object.keys(known));
		const unknown: FlagProblem = {
			message: `Unknown flag for \`absolute ${command}\`: ${flag}${suggestion ? `. Did you mean ${suggestion}?` : ''}`
		};

		return unknown;
	}
	/* A value flag whose value is missing, or is itself a flag. The
	 * dispatcher read `args[idx + 1]` and got `undefined`, which every
	 * caller treated as "not given" — so `--config` at the end of the line
	 * silently used the default config. */
	if (kind !== 'value') return null;
	if (value !== undefined && !value.startsWith('-')) return null;
	const missing: FlagProblem = {
		message: `${flag} needs a value after it.`
	};

	return missing;
};

/** The first thing wrong with this command's flags, or null.
 *
 *  Reports an unknown flag and a flag that needs a value and did not get
 *  one. A positional argument is not checked here: `dev [entry]` and
 *  `db <backup|restore|seed>` take them, and which ones are valid is the
 *  command's own business. */
export const validateCommandFlags = (
	command: string,
	args: readonly string[]
) => {
	if (
		command === 'compile' &&
		args.includes('--aot') &&
		args.includes('--jit')
	)
		return { message: 'Choose either --aot or --jit.' };
	if (
		command === 'compile' &&
		args.includes('--aot-reuse-key') &&
		!args.includes('--aot')
	)
		return { message: '--aot-reuse-key requires --aot.' };
	if (command === 'compile') {
		const invalid = ['--private-dependency-maps', '--signing-key'].find(
			(flag) =>
				args.includes(flag) &&
				(args.indexOf(flag) !== args.lastIndexOf(flag) ||
					args[args.indexOf(flag) + 1] === '')
		);
		if (invalid)
			return {
				message: `Provide a single nonempty value for ${invalid}.`
			};
		const maps = args.includes('--private-dependency-maps');
		if (maps !== args.includes('--signing-key'))
			return {
				message:
					'Use --private-dependency-maps and --signing-key together.'
			};
		if (maps && args.includes('--aot'))
			return { message: 'Private dependency maps require JIT.' };
	}
	const own = COMMAND_FLAGS[command];
	if (!own) return null;
	const known: Readonly<Record<string, 'boolean' | 'value'>> = {
		...GLOBAL_FLAGS,
		...own
	};
	for (const [index, arg] of args.entries()) {
		if (!arg.startsWith('-')) continue;
		const problem = problemFor(command, arg, args[index + 1], known);
		if (problem) return problem;
	}

	return null;
};

const readPackageVersion = (candidate: string) => {
	if (!existsSync(candidate)) return undefined;
	try {
		const parsed: unknown = JSON.parse(readFileSync(candidate, 'utf-8'));
		if (
			typeof parsed !== 'object' ||
			parsed === null ||
			!('name' in parsed) ||
			parsed.name !== '@absolutejs/absolute' ||
			!('version' in parsed) ||
			typeof parsed.version !== 'string'
		)
			return undefined;

		return parsed.version;
	} catch {
		// Unreadable or not JSON.
		return undefined;
	}
};

/** The version of the installed `@absolutejs/absolute`, for `--version`.
 *
 *  Resolved from the package the CLI itself was loaded from, not from the
 *  project's `node_modules`, so the answer is the version that is running
 *  rather than one installed somewhere nearby. */
export const absoluteCliVersion = () => {
	const candidates = [
		resolve(import.meta.dir, '..', '..', 'package.json'),
		resolve(import.meta.dir, '..', '..', '..', 'package.json')
	];
	for (const candidate of candidates) {
		const version = readPackageVersion(candidate);
		if (version !== undefined) return version;
	}

	return undefined;
};
