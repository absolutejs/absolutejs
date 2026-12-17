/**
 * Centralized logger utility for AbsoluteJS
 * Provides formatted output with ANSI colors and timestamps
 */

import { isDevelopmentRuntime } from './runtimeMode';
import { formatTimestamp, startupBanner } from './startupBanner';
import type {
	HMRApplyKind,
	HMRApplyOutcome,
	HMRClientTarget
} from '../../types/messages';

export { formatTimestamp };

// ANSI color codes
const colors = {
	blue: '\x1b[34m',
	bold: '\x1b[1m',
	// Core colors
	cyan: '\x1b[36m',
	dim: '\x1b[2m',
	green: '\x1b[32m',
	magenta: '\x1b[35m',
	red: '\x1b[31m',
	reset: '\x1b[0m',
	white: '\x1b[37m',
	yellow: '\x1b[33m'
} as const;

// Framework color mapping
const frameworkColors: Record<string, string> = {
	angular: colors.magenta,
	assets: colors.dim,
	css: colors.cyan,
	html: colors.white,
	htmx: colors.white,
	react: colors.blue,
	svelte: colors.yellow,
	vue: colors.green
};

/**
 * The line prefix. `[hmr]` belongs to the dev server's log stream; a
 * production server or build has no HMR, so its warnings and errors (a
 * shadowed file route, a manifest problem) say `[absolutejs]` instead.
 */
const logTag = () => (isDevelopmentRuntime() ? '[hmr]' : '[absolutejs]');

/**
 * Format a file path for display (relative, clean)
 */
const formatPath = (filePath: string) => {
	const cwd = process.cwd();
	let relative = filePath.startsWith(cwd)
		? filePath.slice(cwd.length + 1)
		: filePath;
	// Normalize slashes
	relative = relative.replace(/\\/g, '/');
	// Ensure it starts with /
	if (!relative.startsWith('/')) {
		relative = `/${relative}`;
	}

	return relative;
};

/**
 * Get color for a framework
 */
const getFrameworkColor = (framework: string) =>
	frameworkColors[framework] || colors.white;

/**
 * Core logging function
 */
const log = (
	action: string,
	options?: {
		framework?: string;
		detail?: string;
		duration?: number;
		path?: string;
		color?: string;
	}
) => {
	const timestamp = `${colors.dim}${formatTimestamp()}${colors.reset}`;
	const tag = `${colors.cyan}${logTag()}${colors.reset}`;

	let message = action;

	// Apply framework color to path if present
	if (options?.path) {
		const pathColor = options.framework
			? getFrameworkColor(options.framework)
			: colors.white;
		message += ` ${pathColor}${formatPath(options.path)}${colors.reset}`;
	}

	if (options?.detail) message += ` ${options.detail}`;

	// Add duration if present
	if (options?.duration !== undefined) {
		message += ` ${colors.dim}(${options.duration}ms)${colors.reset}`;
	}

	console.log(`${timestamp} ${tag} ${message}`);
};

/**
 * Startup banner
 */
export const logReady = startupBanner;

/**
 * CSS update message
 * Format: "10:30:45 AM [hmr] css update /styles/main.css (125ms)"
 */
export const logCssUpdate = (
	path: string,
	framework?: string,
	duration?: number
) => {
	log('css update', { duration, framework: framework ?? 'css', path });
};

/**
 * Build error
 * Format: "10:30:45 AM [hmr] error Build failed: ..." (`[absolutejs]`
 * outside dev)
 */
export const logError = (message: string, error?: Error | string) => {
	const timestamp = `${colors.dim}${formatTimestamp()}${colors.reset}`;
	const tag = `${colors.red}${logTag()}${colors.reset}`;
	const errorMsg = error instanceof Error ? error.message : error;
	const fullMessage = `${colors.red}error${colors.reset} ${message}${errorMsg ? `: ${errorMsg}` : ''}`;
	console.error(`${timestamp} ${tag} ${fullMessage}`);
};

/** An HMR update as a client applied it: where it ran (the browser, a
 *  simulator, a device), what it did, and how long the server and the
 *  client took. */
export const logHmrClientUpdate = (
	path: string,
	framework: string | undefined,
	duration: number,
	target: HMRClientTarget,
	serverMs?: number,
	clientMs?: number,
	outcome: HMRApplyOutcome = 'applied',
	kind?: HMRApplyKind
) => {
	const timestamp = `${colors.dim}${formatTimestamp()}${colors.reset}`;
	const targetLabel = target.startsWith('capacitor-')
		? target.slice('capacitor-'.length)
		: target;
	const tag = `${colors.cyan}[hmr:${targetLabel}]${colors.reset}`;
	const pathColor = framework ? getFrameworkColor(framework) : colors.white;
	const breakdown =
		serverMs === undefined || clientMs === undefined
			? ''
			: `; server ${serverMs}ms, client ${clientMs}ms`;
	let action = 'failed after';
	if (outcome === 'applied') action = 'applied in';
	else if (outcome === 'reloaded') action = 'falling back to reload after';
	const kindLabel = kind ? `${kind} ` : '';
	console.log(
		`${timestamp} ${tag} ${framework ?? 'update'} ${kindLabel}${pathColor}${formatPath(path)}${colors.reset} ${colors.dim}${action} ${duration}ms${breakdown}${colors.reset}`
	);
};

/**
 * HMR update message
 * Format: "10:30:45 AM [hmr] hmr update /pages/App.tsx"
 */
export const logHmrUpdate = (
	path: string,
	framework?: string,
	duration?: number
) => {
	log('hmr update', { duration, framework, path });
};

/**
 * Generic info message
 */
export const logInfo = (message: string) => {
	log(message);
};

/**
 * Dev on-demand page build (first request for a page bundles it)
 * Format: "10:30:45 AM [hmr] page build vue/pages/Home.vue (1250ms)"
 */
export const logPageBuild = (
	path: string,
	framework?: string,
	duration?: number
) => {
	log('page build', { duration, framework, path });
};

/**
 * Page reload message
 * Format: "10:30:45 AM [hmr] page reload /src/App.tsx (125ms)"
 */
export const logPageReload = (
	path: string,
	framework?: string,
	duration?: number
) => {
	log('page reload', { duration, framework, path });
};

/**
 * A page's client-side route table changed
 * Format: "10:30:45 AM [hmr] routes update /pages/Shell.vue +/app/three -/app/two"
 */
export const logRoutesUpdate = (
	path: string,
	framework: string,
	added: string[],
	removed: string[]
) => {
	const changes = [
		...added.map((route) => `${colors.green}+${route}${colors.reset}`),
		...removed.map((route) => `${colors.red}-${route}${colors.reset}`)
	];
	log('routes update', {
		detail: changes.length > 0 ? changes.join(' ') : undefined,
		framework,
		path
	});
};

/**
 * Script update message
 * Format: "10:30:45 AM [hmr] script update /scripts/counter.ts (125ms)"
 */
export const logScriptUpdate = (
	path: string,
	framework?: string,
	duration?: number
) => {
	log('script update', { duration, framework, path });
};

/**
 * Server module reloaded (Bun --hot triggered a server-side change)
 */
export const logServerReload = () => {
	log(`${colors.cyan}server module reloaded${colors.reset}`);
};

/**
 * Warning message
 * Format: "10:30:45 AM [hmr] warning ..." (`[absolutejs]` outside dev)
 */
export const logWarn = (message: string) => {
	const timestamp = `${colors.dim}${formatTimestamp()}${colors.reset}`;
	const tag = `${colors.yellow}${logTag()}${colors.reset}`;
	console.log(
		`${timestamp} ${tag} ${colors.yellow}warning ${message}${colors.reset}`
	);
};
