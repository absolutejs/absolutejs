import type { BuildConfig } from '../../types/build';

// Bun 1.5 defaults browser bundles to production even under NODE_ENV=development.
// Fast Refresh requires the top-level flag in addition to JSX development mode.
export const resolveBrowserBuildMode = (
	development: boolean,
	refresh = false
) => ({
	development: development || refresh,
	...(refresh ? { reactFastRefresh: true } : {})
});

export const resolveBuildDevelopmentMode = (
	mode: BuildConfig['mode'],
	nodeEnv: string | undefined
) =>
	mode === 'development' || (mode === undefined && nodeEnv === 'development');

export const resolveClientDefine = (
	development: boolean,
	define: Record<string, string> = {}
) =>
	development
		? define
		: { ...define, 'process.env.NODE_ENV': '"production"' };
export const resolveProductionServerDefine = (
	buildConfig: Pick<BuildConfig, 'vueDirectory'>
) => ({
	'process.env.NODE_ENV': '"production"',
	...(buildConfig.vueDirectory ? resolveVueFeatureFlags(false) : {})
});
/** `process.env` as browser code sees it under `publicEnv`: the variables
 *  with a public prefix, by value. Unset when there is no prefix. */
export const resolvePublicEnvDefine = (
	prefixes: string | readonly string[] | undefined,
	env: Record<string, string | undefined> = process.env,
	always: Record<string, string> = {}
): Record<string, string> => {
	const list = (
		typeof prefixes === 'string' ? [prefixes] : (prefixes ?? [])
	).filter(Boolean);
	if (list.length === 0) return {};
	const visible = Object.fromEntries(
		Object.entries(env)
			.filter(
				([name, value]) =>
					value !== undefined &&
					list.some((prefix) => name.startsWith(prefix))
			)
			.sort(([left], [right]) => left.localeCompare(right))
	);

	return { 'process.env': JSON.stringify({ ...visible, ...always }) };
};
export const resolveVueFeatureFlags = (development: boolean) => ({
	__VUE_OPTIONS_API__: 'true',
	__VUE_PROD_DEVTOOLS__: development ? 'true' : 'false',
	__VUE_PROD_HYDRATION_MISMATCH_DETAILS__: development ? 'true' : 'false'
});
