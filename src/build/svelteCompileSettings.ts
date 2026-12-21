/* Svelte compiler settings from the config, read by every place that
 * compiles a `.svelte` file: the build's compile pass, the dev module
 * server and the dev server-module compiler. Kept on `globalThis` so the
 * copies of this module bundled into the build and the dev server agree.
 * Set once per build and per `prepare()`; a config change restarts the
 * server, so nothing compiled under the old setting is reused. */

type SvelteCompileSettings = { async: boolean };

const SETTINGS_KEY = Symbol.for('absolutejs.svelteCompileSettings');

const isSettings = (value: unknown): value is SvelteCompileSettings =>
	typeof value === 'object' &&
	value !== null &&
	'async' in value &&
	typeof value.async === 'boolean';

/** Records the config's `svelte` settings for this process. */
export const configureSvelteCompile = (svelte?: { async?: boolean }) => {
	const settings: SvelteCompileSettings = { async: svelte?.async === true };
	Reflect.set(globalThis, SETTINGS_KEY, settings);
};

/** Whether the app asked for Svelte's async mode for every component. */
export const svelteAsyncEnabled = () => {
	const settings: unknown = Reflect.get(globalThis, SETTINGS_KEY);

	return isSettings(settings) && settings.async;
};
