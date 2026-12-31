#!/usr/bin/env bun

import { sendTelemetryEvent } from './telemetryEvent';
import {
	CLI_ARGS_OFFSET,
	UNFOUND_INDEX,
	WORKSPACE_COMMAND_ARGS_OFFSET
} from '../constants';
import { DEFAULT_SERVER_ENTRY } from './utils';
import {
	absoluteCliVersion,
	commandUsageLines,
	HELP_FLAGS,
	validateCommandFlags,
	usageLines,
	validatesFlags,
	VERSION_FLAGS
} from './usage';
import { markBoot } from '../utils/bootTimeline';

// First statement of the CLI bundle's body: everything before it (Bun's own
// startup plus parsing/evaluating this bundle) is the gap between the boot
// origin and this mark.
markBoot('cli imports evaluated');

const [command] = process.argv.slice(2);
const [workspaceCommand] = process.argv.slice(WORKSPACE_COMMAND_ARGS_OFFSET);
const args = process.argv.slice(CLI_ARGS_OFFSET);

const parseNamedArg = (flag: string) => {
	const idx = args.indexOf(flag);
	if (idx === UNFOUND_INDEX) return undefined;

	return args[idx + 1];
};

const stripNamedArgs = (...flags: string[]) =>
	args.filter((_, idx) =>
		flags.every((flag) => {
			const flagIdx = args.indexOf(flag);
			if (flagIdx === UNFOUND_INDEX) return true;

			return idx !== flagIdx && idx !== flagIdx + 1;
		})
	);

const MAX_PORT = 65_535;

/** `--port`'s value as a port number. Absent is fine; present and not a
 *  port is an error, said before anything is started. */
const parseDevPort = (value: string | undefined, given: boolean) => {
	if (!given) return undefined;
	const port = Number(value);
	if (!Number.isInteger(port) || port < 1 || port > MAX_PORT) {
		/* Said the way every other flag problem is, and not thrown: a
		 * throw here printed the message under six lines of this file's
		 * source and a stack trace, as if the CLI had crashed. */
		console.error(
			`--port needs a port number between 1 and ${MAX_PORT}, got ${value === undefined ? 'nothing' : `"${value}"`}.`
		);
		console.error(`Run \`absolute --help\` for the list of commands.`);
		process.exit(1);
	}

	return port;
};

const printUsage = (write: (line: string) => void) => {
	for (const line of usageLines()) write(line);
};

/* Help and version first, so neither is treated as a command name. Both
 * answer on STDOUT and exit 0: `absolute --help` used to print
 * `Unknown command: --help`, send the list to stderr and exit 1. */
if (command !== undefined && HELP_FLAGS.has(command)) {
	printUsage(console.log);
	process.exit(0);
}
if (command !== undefined && VERSION_FLAGS.has(command)) {
	const version = absoluteCliVersion();
	if (version === undefined) {
		console.error('Could not read the version of @absolutejs/absolute.');
		process.exit(1);
	}
	console.log(version);
	process.exit(0);
}
/* `absolute <command> --help` is the command's own help request, not an
 * argument for it to parse. */
if (
	command !== undefined &&
	command !== 'scan' &&
	args.some((arg) => HELP_FLAGS.has(arg))
) {
	for (const line of commandUsageLines(command) ?? usageLines())
		console.log(line);
	process.exit(0);
}
/* A flag no command reads was ignored in silence, and so was a flag whose
 * value was missing. Only commands whose flags this file reads in full are
 * checked — see usage.ts for why the other 25 are not. */
if (command !== undefined && validatesFlags(command)) {
	const problem = validateCommandFlags(command, args);
	if (problem) {
		console.error(problem.message);
		console.error(`Run \`absolute --help\` for the list of commands.`);
		process.exit(1);
	}
}

if (command === 'dev') {
	sendTelemetryEvent('cli:command', { command });
	const configPath = parseNamedArg('--config');
	const androidDevice = parseNamedArg('--android-device');
	const iosDevice = parseNamedArg('--ios-device');
	if (args.includes('--android-device') && !androidDevice) {
		throw new TypeError('--android-device requires an ADB device serial.');
	}
	if (androidDevice && args.includes('--no-mobile')) {
		throw new TypeError(
			'--android-device cannot be combined with --no-mobile.'
		);
	}
	if (args.includes('--ios-device') && !iosDevice) {
		throw new TypeError(
			'--ios-device requires an Xcode device identifier or name.'
		);
	}
	if (iosDevice && args.includes('--no-mobile')) {
		throw new TypeError(
			'--ios-device cannot be combined with --no-mobile.'
		);
	}
	/* The flag most people try first. It was never read: before the CLI
	 * rejected unknown flags it was silently ignored, and the server came
	 * up on the default port whatever was asked for. */
	const port = parseDevPort(parseNamedArg('--port'), args.includes('--port'));
	const positionalArgs = stripNamedArgs(
		'--config',
		'--android-device',
		'--ios-device',
		'--port'
	).filter(
		(arg) => arg !== '--no-mobile' && arg !== '--eager' && arg !== '--host'
	);
	const serverEntry = positionalArgs[0] ?? DEFAULT_SERVER_ENTRY;
	const { dev } = await import('./scripts/dev');
	await dev(serverEntry, configPath, {
		androidDevice,
		eager: args.includes('--eager'),
		host: args.includes('--host'),
		iosDevice,
		mobile: !args.includes('--no-mobile'),
		port
	});
} else if (command === 'bun-patch') {
	// BUN-REACT-REFRESH-LEGACY: manages AbsoluteJS's patched Bun (./patchedBun.ts).
	const { bunPatch } = await import('./patchedBun');
	bunPatch(args);
} else if (command === 'start' || command === 'preview') {
	/* `preview` is `start` under the name Vite, Nuxt and SvelteKit give
	 * it: build for production and serve that build locally. */
	sendTelemetryEvent('cli:command', { command });
	const outdir = parseNamedArg('--outdir');
	const configPath = parseNamedArg('--config');
	const positionalArgs = stripNamedArgs('--outdir', '--config').filter(
		(arg) => arg !== '--prebuilt'
	);
	const serverEntry = positionalArgs[0] ?? DEFAULT_SERVER_ENTRY;
	const { start } = await import('./scripts/start');
	await start(serverEntry, outdir, configPath, {
		prebuilt: args.includes('--prebuilt')
	});
} else if (command === 'test') {
	sendTelemetryEvent('cli:command', { command });
	const { test } = await import('./scripts/test');
	await test(args);
} else if (command === 'prepare') {
	sendTelemetryEvent('cli:command', { command });
	const outdir = parseNamedArg('--outdir');
	const configPath = parseNamedArg('--config');
	const positionalArgs = stripNamedArgs('--outdir', '--config');
	const serverEntry = positionalArgs[0] ?? DEFAULT_SERVER_ENTRY;
	const { start } = await import('./scripts/start');
	await start(serverEntry, outdir, configPath, { prepareOnly: true });
} else if (command === 'export') {
	sendTelemetryEvent('cli:command', { command });
	const { runExport } = await import('./scripts/export');
	await runExport(args);
} else if (command === 'build') {
	sendTelemetryEvent('cli:command', { command });
	const outdir = parseNamedArg('--outdir');
	const configPath = parseNamedArg('--config');
	const { build } = await import('./scripts/build');
	await build(outdir, configPath, args.includes('--profile'));
} else if (command === 'workspace') {
	sendTelemetryEvent('cli:command', {
		command: `workspace:${workspaceCommand ?? 'unknown'}`
	});
	const configPath = parseNamedArg('--config');
	const { workspace } = await import('./scripts/workspace');
	await workspace(workspaceCommand, {
		configPath,
		noTui: args.includes('--no-tui')
	});
} else if (command === 'config') {
	sendTelemetryEvent('cli:command', { command: 'config' });
	// Resolved at runtime (not a static literal) so the bundler keeps the
	// React-carrying config server out of the lean main CLI chunk. Resolves
	// to `config/server.ts` from source and `config/server.js` from dist.
	const configServerModule = `${import.meta.dir}/config/server`;
	const { launchConfig } = await import(configServerModule);
	await launchConfig(args);
} else if (command === 'eslint') {
	sendTelemetryEvent('cli:command', { command });
	const { eslint } = await import('./scripts/eslint');
	await eslint(args);
} else if (command === 'lint-proof') {
	sendTelemetryEvent('cli:command', { command });
	const { runLintProof } = await import('./scripts/lintProof');
	process.exitCode = await runLintProof(args);
} else if (command === 'proof') {
	sendTelemetryEvent('cli:command', { command });
	const { runCommandProof } = await import('./scripts/commandProof');
	process.exitCode = await runCommandProof(args);
} else if (command === 'fmt') {
	sendTelemetryEvent('cli:command', { command });
	const { fmt } = await import('./scripts/fmt');
	await fmt(args);
} else if (command === 'prettier') {
	sendTelemetryEvent('cli:command', { command });
	const { prettier } = await import('./scripts/prettier');
	await prettier(args);
} else if (command === 'ls') {
	sendTelemetryEvent('cli:command', { command: 'ls' });
	const { runLs } = await import('./scripts/ls');
	await runLs(args);
} else if (command === 'ps') {
	sendTelemetryEvent('cli:command', { command: 'ps' });
	const { runPs } = await import('./scripts/ps');
	await runPs(args);
} else if (command === 'mem') {
	sendTelemetryEvent('cli:command', { command: 'mem' });
	const { runMem } = await import('./scripts/mem');
	await runMem(args);
} else if (command === 'generate' || command === 'g') {
	sendTelemetryEvent('cli:command', { command: 'generate' });
	const { runGenerate } = await import('./scripts/generate');
	await runGenerate(args);
} else if (command === 'add') {
	sendTelemetryEvent('cli:command', { command: 'add' });
	const { runAdd } = await import('./scripts/add');
	await runAdd(args);
} else if (command === 'bench') {
	sendTelemetryEvent('cli:command', { command });
	const { runBench } = await import('./scripts/bench');
	await runBench(args);
} else if (command === 'analyze') {
	sendTelemetryEvent('cli:command', { command: 'analyze' });
	const { runAnalyze } = await import('./scripts/analyze');
	await runAnalyze(args);
} else if (command === 'api') {
	sendTelemetryEvent('cli:command', { command: 'api' });
	const { runApi } = await import('./scripts/api');
	await runApi(args);
} else if (command === 'remove') {
	sendTelemetryEvent('cli:command', { command: 'remove' });
	const { runRemove } = await import('./scripts/remove');
	await runRemove(args);
} else if (command === 'htmx') {
	sendTelemetryEvent('cli:command', { command: 'htmx' });
	const { runHtmx } = await import('./scripts/htmx');
	await runHtmx(args);
} else if (command === 'env') {
	sendTelemetryEvent('cli:command', { command: 'env' });
	const { runEnv } = await import('./scripts/env');
	await runEnv(args);
} else if (command === 'db') {
	sendTelemetryEvent('cli:command', {
		command: `db:${workspaceCommand ?? 'unknown'}`
	});
	const { runDb } = await import('./scripts/db');
	try {
		await runDb(args);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
} else if (command === 'logs') {
	sendTelemetryEvent('cli:command', { command: 'logs' });
	const { runLogs } = await import('./scripts/logs');
	await runLogs(args);
} else if (command === 'doctor') {
	sendTelemetryEvent('cli:command', { command: 'doctor' });
	const { runDoctor } = await import('./scripts/doctor');
	await runDoctor(args);
} else if (command === 'routes') {
	sendTelemetryEvent('cli:command', { command: 'routes' });
	const { runRoutes } = await import('./scripts/routes');
	await runRoutes(args);
} else if (command === 'inspect') {
	sendTelemetryEvent('cli:command', { command: 'inspect' });
	const { runInspect } = await import('./scripts/inspect');
	await runInspect(args);
} else if (command === 'islands') {
	sendTelemetryEvent('cli:command', { command: 'islands' });
	const { runIslands } = await import('./scripts/islands');
	await runIslands(args);
} else if (command === 'info') {
	sendTelemetryEvent('cli:command', { command });
	const { info } = await import('./scripts/info');
	info();
} else if (command === 'telemetry') {
	sendTelemetryEvent('cli:command', { command });
	const { telemetry } = await import('./scripts/telemetry');
	telemetry(args);
} else if (command === 'resolve-stack') {
	try {
		const { runResolveStack } = await import('./dependencyMaps');
		await runResolveStack(args);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
} else if (command === 'run-aot') {
	try {
		const { runAot } = await import('./runAot');
		await runAot(args);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
} else if (command === 'compile') {
	sendTelemetryEvent('cli:command', { command });
	const outdir = parseNamedArg('--outdir');
	const outfile = parseNamedArg('--outfile');
	const configPath = parseNamedArg('--config');
	const target = parseNamedArg('--target');
	const directory = parseNamedArg('--private-dependency-maps');
	const signingKey = parseNamedArg('--signing-key');
	const positionalArgs = stripNamedArgs(
		'--outdir',
		'--outfile',
		'--config',
		'--aot-reuse-key',
		'--private-dependency-maps',
		'--signing-key',
		'--target'
	).filter((arg) => arg !== '--aot' && arg !== '--jit');
	const serverEntry = positionalArgs[0] ?? DEFAULT_SERVER_ENTRY;
	const { compile } = await import('./scripts/compile');
	await compile(
		serverEntry,
		outdir,
		outfile,
		configPath,
		target,
		args.includes('--aot'),
		parseNamedArg('--aot-reuse-key'),
		directory && signingKey ? { directory, signingKey } : undefined
	);
} else if (command === 'mobile') {
	sendTelemetryEvent('cli:command', {
		command: `mobile:${workspaceCommand ?? 'unknown'}`
	});
	const { runMobile } = await import('./scripts/mobile');
	try {
		await runMobile(args);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
} else if (command === 'i18n') {
	sendTelemetryEvent('cli:command', { command });
	const [subcommand, ...rest] = args;
	if (subcommand === 'extract' && rest.includes('--angular')) {
		const { i18nExtractAngular } = await import(
			'./scripts/i18nExtractAngular'
		);
		await i18nExtractAngular(rest);
	} else if (subcommand === 'extract') {
		const { i18nExtract } = await import('./scripts/i18nExtract');
		await i18nExtract(rest);
	} else if (subcommand === 'check') {
		const { i18nCheck } = await import('./scripts/i18nCheck');
		await i18nCheck(rest);
	} else {
		console.error(
			'Usage: absolute i18n check [default-catalog] [locale-catalog…] [--unused] [--json]\n       absolute i18n extract [default-catalog] [locale-catalog…] [--write] [--json]\n       absolute i18n extract --angular [--format xlf|xlf2|xmb|json|arb] [--out <file>] [--json]'
		);
		process.exit(1);
	}
} else if (command === 'typecheck') {
	sendTelemetryEvent('cli:command', { command });
	const configPath = parseNamedArg('--config');
	const { typecheck } = await import('./scripts/typecheck');
	await typecheck(configPath);
} else if (command === 'upgrade') {
	sendTelemetryEvent('cli:command', { command });
	const { upgrade } = await import('./scripts/upgrade');
	await upgrade(args);
} else if (command === 'links') {
	sendTelemetryEvent('cli:command', { command });
	const { links } = await import('./scripts/links');
	await links(parseNamedArg('--config'));
} else if (command === 'content') {
	sendTelemetryEvent('cli:command', { command });
	const { content } = await import('./scripts/content');
	await content(args);
} else if (command === 'scan') {
	const { runScanCli } = await import('@absolutejs/vulnerabilities/scan/cli');
	process.exitCode = await runScanCli(args);
} else if (command === 'migrate') {
	sendTelemetryEvent('cli:command', { command });
	const { migrate } = await import('./scripts/migrate');
	const target = parseNamedArg('--target');
	if (args.includes('--replacements')) {
		const { runReplacements } = await import('./scripts/replacements');
		await runReplacements(args, parseNamedArg('--path') ?? process.cwd());
	} else if (target === 'elysia-2') {
		const { migrateElysia2 } = await import('./scripts/migrateElysia2');
		migrateElysia2(parseNamedArg('--path') ?? process.cwd(), args);
	} else if (target === 'next') {
		const { migrateNext } = await import('./scripts/migrateNext');
		migrateNext(parseNamedArg('--path') ?? process.cwd(), args);
	} else if (target || args.includes('--json') || args.includes('--check')) {
		console.error(
			'Supported migration targets: --target elysia-2 [--check] [--json] [--apply], --target next [--json] [--apply]'
		);
		process.exitCode = 2;
	} else migrate(parseNamedArg('--path'), args.includes('--apply'));
} else if (command === 'mkcert') {
	sendTelemetryEvent('cli:command', { command });
	const { setupMkcert } = await import('../dev/devCert');
	setupMkcert();
} else if (command === 'tunnel-relay') {
	sendTelemetryEvent('cli:command', { command });
	const { tunnelRelay } = await import('./scripts/tunnelRelay');
	tunnelRelay();
} else {
	/* An unknown command still reports on stderr and exits 1; an explicit
	 * help request goes to stdout and exits 0, and is handled before the
	 * dispatch above ever sees it. */
	console.error(
		command ? `Unknown command: ${command}` : 'No command specified'
	);
	printUsage(console.error);
	process.exit(1);
}
