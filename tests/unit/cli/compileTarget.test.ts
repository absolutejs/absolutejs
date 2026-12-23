import { describe, expect, test } from 'bun:test';
import {
	compileOutfileFor,
	crossCompileNativeWarning,
	hostCompilePlatform,
	isCrossCompile,
	parseCompileTarget
} from '../../../src/cli/compileTarget';

/* `absolute compile --target` and `compile.target`: which spellings name
 * a platform, where the executable lands, and the warning a cross-compile
 * gives for native addons built for this machine. */

describe('parseCompileTarget', () => {
	test('takes the short form and Bun’s own, in any case', () => {
		expect(parseCompileTarget('linux-x64')).toEqual({
			arch: 'x64',
			bun: 'bun-linux-x64',
			os: 'linux'
		});
		expect(parseCompileTarget('bun-linux-arm64')?.bun).toBe(
			'bun-linux-arm64'
		);
		expect(parseCompileTarget(' Darwin-ARM64 ')?.bun).toBe(
			'bun-darwin-arm64'
		);
	});

	test('keeps the musl, baseline and modern variants', () => {
		expect(parseCompileTarget('linux-x64-musl')?.bun).toBe(
			'bun-linux-x64-musl'
		);
		expect(parseCompileTarget('linux-x64-baseline')?.bun).toBe(
			'bun-linux-x64-baseline'
		);
		expect(parseCompileTarget('linux-x64-baseline-musl')?.bun).toBe(
			'bun-linux-x64-baseline-musl'
		);
		expect(parseCompileTarget('windows-x64-modern')?.os).toBe('windows');
		expect(parseCompileTarget('linux-aarch64')?.bun).toBe(
			'bun-linux-arm64'
		);
	});

	test('names no platform for anything else', () => {
		for (const value of [
			'',
			'linux',
			'x64',
			'win-x64',
			'linux-ia32',
			'linux-x64-musl-baseline',
			'darwin-arm64-musl',
			'windows-arm64-baseline',
			'bun-',
			'linux-x64;rm'
		])
			expect(parseCompileTarget(value)).toBeUndefined();
	});
});

describe('isCrossCompile', () => {
	test('no target, or this machine, is not a cross-compile', () => {
		const host = hostCompilePlatform();
		expect(isCrossCompile(undefined)).toBe(false);
		expect(
			isCrossCompile(parseCompileTarget(`${host.os}-${host.arch}`))
		).toBe(false);
	});

	test('another operating system or architecture is', () => {
		const host = hostCompilePlatform();
		const otherOs = host.os === 'linux' ? 'darwin' : 'linux';
		const otherArch = host.arch === 'x64' ? 'arm64' : 'x64';
		expect(
			isCrossCompile(parseCompileTarget(`${otherOs}-${host.arch}`))
		).toBe(true);
		expect(
			isCrossCompile(parseCompileTarget(`${host.os}-${otherArch}`))
		).toBe(true);
	});
});

describe('compileOutfileFor', () => {
	test('a Windows executable ends in .exe, once', () => {
		const windows = parseCompileTarget('windows-x64');
		expect(compileOutfileFor('/out/server', windows)).toBe(
			'/out/server.exe'
		);
		expect(compileOutfileFor('/out/server.EXE', windows)).toBe(
			'/out/server.EXE'
		);
	});

	test('any other target, or none, keeps the name', () => {
		expect(compileOutfileFor('/out/server', undefined)).toBe('/out/server');
		expect(
			compileOutfileFor('/out/server', parseCompileTarget('linux-x64'))
		).toBe('/out/server');
	});
});

describe('crossCompileNativeWarning', () => {
	const target = parseCompileTarget('linux-arm64');
	if (!target) throw new Error('fixture target');

	test('nothing native, nothing to say', () => {
		expect(crossCompileNativeWarning(target, [], [])).toEqual([]);
	});

	test('Tailwind’s compiler, which only a build loads, is not named', () => {
		expect(
			crossCompileNativeWarning(
				target,
				[
					'tailwindcss-oxide.darwin-arm64-m4azj13v.node',
					'chunks/tailwindcss-oxide.darwin-arm64.node'
				],
				[]
			)
		).toEqual([]);
	});

	test('names each addon, where it came from, and what to do', () => {
		const lines = crossCompileNativeWarning(
			target,
			['node_modules/sharp/build/sharp.node'],
			['@scope/native-darwin-arm64/native.node']
		);
		expect(lines[0]).toContain('Compiling for linux-arm64 on');
		expect(lines).toContain(
			'  node_modules/sharp/build/sharp.node (in the build)'
		);
		expect(lines).toContain(
			'  @scope/native-darwin-arm64/native.node (compile.nativeAssets)'
		);
		expect(lines.at(-1)).toContain('linux-arm64 build of each package');
	});
});
