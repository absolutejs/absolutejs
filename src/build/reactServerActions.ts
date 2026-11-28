import { createHash, createHmac } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { extname, relative } from 'node:path';
import { type BunPlugin, Glob, Transpiler } from 'bun';
import { REACT_SERVER_ACTION_PATH } from '../react/serverComponents/constants';

/* Server Actions, at build time (Phase 2 of
 * docs/REACT_SERVER_COMPONENTS_PLAN.md).
 *
 * A module that starts with `'use server'` is a set of functions the
 * browser may call. In the react-server build it keeps its code, and each
 * exported function is registered under an id. Everywhere else — the SSR
 * build and the browser build, where client components import it — it is
 * replaced by stubs that call the server with that id.
 *
 * Every action module has to be in the react-server build that the pages
 * are in. A second copy, in a build of its own, would have module state of
 * its own: an action would increment a counter the pages never read. So
 * the set is found before the build, by scanning the server-components
 * directory, and an action module found anywhere else stops the build. */

/** A `'use server'` module and the id of each of its exports. */
export type ServerActionModule = {
	/** Export name → action id. */
	ids: Record<string, string>;
	path: string;
};

const ID_LENGTH = 32;
const USE_SERVER_PATTERN =
	/^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*(['"])use server\1/;
const ACTION_SOURCE = '**/*.{ts,tsx,js,jsx,mts,mjs,cts,cjs}';

const loaderFor = (path: string) => {
	const extension = extname(path);
	if (extension === '.tsx') return 'tsx';
	if (extension === '.ts' || extension === '.mts' || extension === '.cts')
		return 'ts';
	if (extension === '.jsx') return 'jsx';

	return 'js';
};

/** Whether a module's source opens with `'use server'`. */
export const isServerActionSource = (source: string) =>
	USE_SERVER_PATTERN.test(source);

/** An action's id: a hash of the module's path within the project and the
 *  export's name, keyed by `ABSOLUTE_ACTION_SECRET` when it is set.
 *
 *  No secret by default, so every server built from the same code agrees
 *  on every id, whether or not they share a build directory. What a secret
 *  would hide is not secret: an exported action is a public endpoint, and
 *  any page that uses one hands its id to every visitor. */
export const serverActionId = (
	projectRoot: string,
	path: string,
	exportName: string,
	secret = process.env.ABSOLUTE_ACTION_SECRET
) => {
	const name = `${relative(projectRoot, path).replace(/\\/g, '/')}#${exportName}`;
	const digest = secret
		? createHmac('sha256', secret).update(name).digest('hex')
		: createHash('sha256').update(name).digest('hex');

	return digest.slice(0, ID_LENGTH);
};

const actionModuleOf = (projectRoot: string, path: string, source: string) => {
	const transpiler = new Transpiler({ loader: loaderFor(path) });
	const { exports } = transpiler.scan(source);
	const module: ServerActionModule = {
		ids: Object.fromEntries(
			exports.map((name) => [
				name,
				serverActionId(projectRoot, path, name)
			])
		),
		path
	};

	return module;
};

/** Every `'use server'` module under `directory`, by real path: the
 *  bundler names a module by its real path, so a project under a symlinked
 *  directory would otherwise find none of its actions in the map. */
export const scanServerActionModules = (
	directory: string,
	projectRoot: string
) => {
	const modules = new Map<string, ServerActionModule>();
	const realRoot = realpathSync(projectRoot);
	for (const found of new Glob(ACTION_SOURCE).scanSync({
		absolute: true,
		cwd: realpathSync(directory)
	})) {
		if (found.includes('/node_modules/')) continue;
		const path = realpathSync(found);
		const source = readFileSync(path, 'utf8');
		if (isServerActionSource(source))
			modules.set(path, actionModuleOf(realRoot, path, source));
	}

	return modules;
};

/* In the react-server build: the module as it is, and each exported
 * function registered under its id. The module imports itself to reach
 * its own exports, which covers a default export and a renamed one; a
 * module's namespace is complete by the time its last statement runs. */
const registeredSource = (
	source: string,
	module: ServerActionModule,
	flightServer: string
) => {
	const registrations = Object.entries(module.ids).map(
		([name, id]) =>
			`if (typeof __absoluteSelf[${JSON.stringify(name)}] === 'function') __absoluteRegister(__absoluteSelf[${JSON.stringify(name)}], ${JSON.stringify(id)}, null);`
	);

	return `${source}
import * as __absoluteSelf from ${JSON.stringify(module.path)};
import { registerServerReference as __absoluteRegister } from ${JSON.stringify(flightServer)};
${registrations.join('\n')}
`;
};

/** Where client builds read the stubs' `callServer` from. */
export type CallServerSource =
	{ kind: 'browser'; module: string } | { kind: 'server' };

/* Outside the react-server build: a stub per export, which asks the server
 * to run the action. During the server render there is no browser to ask
 * from: React's edge client ignores a callServer and makes calling one
 * there throw, saying why, so the SSR stubs pass none. */
const stubSource = (
	module: ServerActionModule,
	flightClient: string,
	callServer: CallServerSource
) => {
	const browser = callServer.kind === 'browser';
	const header = browser
		? `import { callServer } from ${JSON.stringify(callServer.module)};`
		: '';
	const call = browser ? ', callServer' : '';
	const exports = Object.entries(module.ids).map(([name, id]) =>
		name === 'default'
			? `export default createServerReference(${JSON.stringify(id)}${call});`
			: `export const ${name} = createServerReference(${JSON.stringify(id)}${call});`
	);

	return `import { createServerReference } from ${JSON.stringify(flightClient)};
${header}
${exports.join('\n')}
`;
};

const SOURCE_FILTER = /\.[cm]?[jt]sx?$/;

const outsideDirectoryError = (path: string, directory: string) =>
	new Error(
		`${path} is a 'use server' module outside ${directory}. Move it into that directory: every server action module has to be built with the server-component pages, or its module state would exist twice and its actions would change a copy the pages never read. It can still import its helpers from anywhere.`
	);

/** What both action plugins need: where action modules may live, and
 *  the ones found there. */
export type ActionPluginOptions = {
	directory: string;
	modules: Map<string, ServerActionModule>;
};

/** The react-server entry the action endpoint loads: every action by id,
 *  and the Flight functions it needs, from the same React the pages use. */
export const actionsEntrySource = (
	modules: ServerActionModule[],
	manifestSpecifier: string
) => {
	const imports = modules.map(
		(module, index) =>
			`import * as actions${index} from ${JSON.stringify(module.path)};`
	);
	const entries = modules.flatMap((module, index) =>
		Object.entries(module.ids).map(
			([name, id]) =>
				`\t${JSON.stringify(id)}: actions${index}[${JSON.stringify(name)}]`
		)
	);

	return `import './asyncLocalStorage';
${imports.join('\n')}
export { decodeReply, renderToReadableStream } from 'react-server-dom-webpack/server.edge';
export { clientManifest } from ${JSON.stringify(manifestSpecifier)};

export const actions = {
${entries.join(',\n')}
};
`;
};

/** The browser's `callServer`: posts an action's arguments to the
 *  endpoint and reads its answer as Flight. */
export const callServerSource = () =>
	`import { createFromFetch, encodeReply } from 'react-server-dom-webpack/client.browser';

const ACTION_PATH = ${JSON.stringify(REACT_SERVER_ACTION_PATH)};

const failed = async (response) => {
	if (response.headers.get('x-absolute-action-missing') === '1')
		return new Error('This server action no longer exists on the server, which usually means the app was deployed again while this page was open. Reload the page.');
	const text = await response.text().catch(() => '');

	return new Error('The server action failed (' + response.status + ')' + (text ? ': ' + text : ''));
};

export const callServer = async (id, args) => {
	const response = await fetch(ACTION_PATH, {
		body: await encodeReply(args),
		credentials: 'same-origin',
		headers: { accept: 'text/x-component', 'x-absolute-action': id },
		method: 'POST'
	});
	if (!response.ok) throw await failed(response);

	return createFromFetch(Promise.resolve(response), { callServer });
};
`;

/** For the react-server build: action modules registered under their ids. */
export const serverActionRegistrationPlugin = ({
	directory,
	flightServer,
	modules
}: ActionPluginOptions & { flightServer: string }) => {
	const plugin: BunPlugin = {
		name: 'absolute-react-server-actions',
		setup(builder) {
			builder.onLoad({ filter: SOURCE_FILTER }, (args) => {
				if (args.path.includes('/node_modules/')) return undefined;
				const source = readFileSync(args.path, 'utf8');
				if (!isServerActionSource(source)) return undefined;
				const module = modules.get(args.path);
				if (!module) throw outsideDirectoryError(args.path, directory);

				return {
					contents: registeredSource(source, module, flightServer),
					loader: loaderFor(args.path)
				};
			});
		}
	};

	return plugin;
};

/** For the SSR and browser builds: action modules replaced by stubs. */
export const serverActionStubPlugin = ({
	callServer,
	directory,
	flightClient,
	modules
}: ActionPluginOptions & {
	callServer: CallServerSource;
	flightClient: string;
}) => {
	const plugin: BunPlugin = {
		name: 'absolute-react-server-action-stubs',
		setup(builder) {
			builder.onLoad({ filter: SOURCE_FILTER }, (args) => {
				if (args.path.includes('/node_modules/')) return undefined;
				const source = readFileSync(args.path, 'utf8');
				if (!isServerActionSource(source)) return undefined;
				const module = modules.get(args.path);
				if (!module) throw outsideDirectoryError(args.path, directory);

				return {
					contents: stubSource(module, flightClient, callServer),
					loader: 'js'
				};
			});
		}
	};

	return plugin;
};
