/* `absolute compile --target`: build the standalone executable for another
 * platform than the one running the command.
 *
 * Bun does the cross-compiling (`Bun.build({ compile: { target } })`): it
 * downloads the runtime for the target once, caches it, and writes the
 * executable for that platform. Measured: an executable compiled on macOS
 * arm64 for `bun-linux-x64` and `bun-linux-arm64` ran in a Linux container
 * of each architecture. Its runtime is the stock Bun release of the same
 * version, which is what production should run anyway.
 *
 * What Bun cannot carry across is a native addon. A `.node` file is a
 * library built for one platform, and the build directory holds the ones
 * the installed packages brought for THIS machine; `compile.nativeAssets`
 * names files the same way. An executable for another platform embeds them
 * and fails the moment code loads one, so a cross-compile names each of
 * them before it starts rather than shipping a binary that breaks on its
 * first request that needs one. */

const OPERATING_SYSTEMS = ['darwin', 'linux', 'windows'] as const;
const ARCHITECTURES = ['arm64', 'x64'] as const;
const SIMD = ['baseline', 'modern'] as const;
const LIBC = ['glibc', 'musl'] as const;

type OperatingSystem = (typeof OPERATING_SYSTEMS)[number];
type Architecture = (typeof ARCHITECTURES)[number];

/* Every target Bun compiles for, in its own order: the CPU variant before
 * the C library, a C library only on Linux, and a CPU variant on Windows
 * only for x64 (Bun.Build.CompileTarget). */
const suffixesFor = (system: OperatingSystem, arch: Architecture) => {
	const simd = system === 'windows' && arch !== 'x64' ? [] : [...SIMD];
	const libc = system === 'linux' ? [...LIBC] : [];

	return [
		'',
		...simd.map((variant) => `-${variant}`),
		...libc.map((variant) => `-${variant}`),
		...simd.flatMap((variant) => libc.map((lib) => `-${variant}-${lib}`))
	];
};

const BUN_TARGETS = new Set(
	OPERATING_SYSTEMS.flatMap((system) =>
		ARCHITECTURES.flatMap((arch) =>
			suffixesFor(system, arch).map(
				(suffix) => `bun-${system}-${arch}${suffix}`
			)
		)
	)
);

const isBunCompileTarget = (value: string): value is Bun.Build.CompileTarget =>
	BUN_TARGETS.has(value);

const isOperatingSystem = (
	value: string | undefined
): value is OperatingSystem =>
	OPERATING_SYSTEMS.some((candidate) => candidate === value);

const isArchitecture = (value: string | undefined): value is Architecture =>
	ARCHITECTURES.some((candidate) => candidate === value);

export type CompileTarget = {
	arch: Architecture;
	/** As Bun takes it: `bun-linux-x64`, `bun-linux-arm64-musl`, … */
	bun: Bun.Build.CompileTarget;
	os: OperatingSystem;
};

/** The accepted spellings, for an error message. */
export const COMPILE_TARGET_EXAMPLES =
	'linux-x64, linux-arm64, linux-x64-musl, darwin-arm64, darwin-x64, windows-x64';
/** Where the executable ends up: Windows needs `.exe`, and Bun adds it. */
export const compileOutfileFor = (
	outfile: string,
	target: CompileTarget | undefined
) =>
	target?.os === 'windows' && !outfile.toLowerCase().endsWith('.exe')
		? `${outfile}.exe`
		: outfile;
/* Native addons every build carries that the running server never loads.
 * Tailwind's compiler is one: the server bundle references it, so Bun
 * embeds it in every executable, Tailwind or not, but it only runs while
 * a build compiles CSS. Measured: a linux-arm64 executable compiled on
 * macOS, carrying the macOS copy, started and served its page and API in
 * a Linux container. Naming it would put a warning on every
 * cross-compile, which teaches people to skip the one that matters. */
const BUILD_TIME_ADDONS = [/(?:^|\/)tailwindcss-oxide\.[^/]*\.node$/];

const loadsAtRuntime = (file: string) =>
	!BUILD_TIME_ADDONS.some((pattern) => pattern.test(file));

/** The native addons an executable for `target` would embed but could not
 *  load, as the lines of a warning. Empty when nothing is in the way. */
export const crossCompileNativeWarning = (
	target: CompileTarget,
	embeddedNativeFiles: string[],
	nativeAssetImports: string[]
) => {
	const host = hostCompilePlatform();
	const lines = [
		...embeddedNativeFiles
			.filter(loadsAtRuntime)
			.map((file) => `  ${file} (in the build)`),
		...nativeAssetImports.map(
			(specifier) => `  ${specifier} (compile.nativeAssets)`
		)
	];
	if (lines.length === 0) return [];

	return [
		`Compiling for ${target.os}-${target.arch} on ${host.os}-${host.arch}: these native addons were built for this machine, and the executable will fail if it loads one:`,
		...lines,
		`Install the ${target.os}-${target.arch} build of each package, or point compile.nativeAssets at it, or compile on a ${target.os}-${target.arch} machine.`
	];
};
/** The platform this process runs on, in the same terms. */
export const hostCompilePlatform = () => ({
	arch: process.arch,
	os: process.platform === 'win32' ? 'windows' : process.platform
});
export const isCrossCompile = (target: CompileTarget | undefined) => {
	if (!target) return false;
	const host = hostCompilePlatform();

	return target.os !== host.os || target.arch !== host.arch;
};
/** A target as given on the command line or in `compile.target`, with or
 *  without Bun's `bun-` prefix, `aarch64` read as `arm64`. Undefined when
 *  it names no platform Bun builds for. */
export const parseCompileTarget = (value: string) => {
	const trimmed = value.trim().toLowerCase().replace('-aarch64', '-arm64');
	const bun = trimmed.startsWith('bun-') ? trimmed : `bun-${trimmed}`;
	if (!isBunCompileTarget(bun)) return undefined;
	const [, osName, arch] = bun.split('-');
	if (!isOperatingSystem(osName) || !isArchitecture(arch)) return undefined;
	const target: CompileTarget = { arch, bun, os: osName };

	return target;
};
