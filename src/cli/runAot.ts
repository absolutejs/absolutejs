import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';
import { realpath, readFile, lstat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { AotManifest } from './compileAot';

const hashPattern = /^[a-f0-9]{64}$/;

// The launcher verifies both files before starting the server. Avoid stream
// scheduling on this startup path only. Build-time hashing stays asynchronous.
const HASH_BLOCK_BYTES = 1_048_576;
const hashDescriptor = (descriptor: number) => {
	const hash = createHash('sha256');
	const buffer = Buffer.allocUnsafe(HASH_BLOCK_BYTES);

	for (;;) {
		const count = readSync(descriptor, buffer, 0, buffer.length, null);
		if (!count) break;
		hash.update(buffer.subarray(0, count));
	}

	return hash.digest('hex');
};

const startupDigest = (path: string) => {
	const descriptor = openSync(path, 'r');
	try {
		return hashDescriptor(descriptor);
	} finally {
		closeSync(descriptor);
	}
};

const checkFile = async (path: string, expected: string, label: string) => {
	if (
		!hashPattern.test(expected) ||
		!(await lstat(path)).isFile() ||
		startupDigest(path) !== expected
	)
		throw new Error(`AOT ${label} SHA-256 mismatch or invalid file`);
};

export const runAot = async (args: string[]) => {
	const flags = ['--manifest', '--sha256', '--runtime'];
	if (
		args.length !== flags.length * 2 ||
		!flags.every((flag) =>
			args.some((value, index) => index % 2 === 0 && value === flag)
		)
	)
		throw new Error(
			'Use run-aot --manifest site.aot.json --sha256 <trusted digest> --runtime /path/to/bun'
		);
	const value = (flag: string) => args[args.indexOf(flag) + 1] ?? '';
	const { executable, program } = await verifyAot(
		value('--manifest'),
		value('--sha256'),
		value('--runtime')
	);
	if (!process.execve)
		throw new Error('This launcher requires process.execve');
	process.execve(
		executable,
		[executable, '--aot-program-file', program],
		process.env
	);
};
// Resolve a release pointer once. Deployment directories and runtime files
// must remain immutable through exec, even when the active pointer moves.
export const verifyAot = async (
	manifest: string,
	pin: string,
	runtime: string
) => {
	if (process.platform !== 'linux')
		throw new Error('Verified AOT launch requires Linux');
	if (!hashPattern.test(pin))
		throw new Error('Expected a trusted manifest SHA-256');
	const path = await realpath(manifest);
	const bytes = await readFile(path);
	if (Bun.SHA256.hash(bytes, 'hex') !== pin)
		throw new Error('AOT manifest SHA-256 mismatch');
	const data: AotManifest = JSON.parse(bytes.toString('utf8'));
	if (
		data?.schemaVersion !== 2 ||
		data.mode !== 'aot' ||
		!data.shared ||
		!data.runtime
	)
		throw new Error('Unsupported AOT manifest. Recompile with --aot.');
	if (data.platform !== process.platform || data.arch !== process.arch)
		throw new Error('AOT platform or architecture mismatch');
	const { file } = data.shared;
	if (
		typeof file !== 'string' ||
		!file.endsWith('.aot') ||
		basename(file) !== file ||
		file.includes('\\') ||
		basename(path) !== `${file}.json`
	)
		throw new Error('Invalid AOT program filename');
	const program = join(dirname(path), file);
	const executable = await realpath(runtime);
	await checkFile(executable, data.runtime.sha256, 'runtime');
	await checkFile(program, data.shared.sha256, 'program');
	// Only query the pinned executable, never a name resolved by PATH.
	const probe = Bun.spawnSync(
		[
			executable,
			'--no-env-file',
			'-e',
			'console.log(JSON.stringify([Bun.version,Bun.revision,process.versions.modules,process.platform,process.arch]))'
		],
		{ env: {}, stderr: 'pipe' }
	);
	const expected = JSON.stringify([
		data.runtime.version,
		data.runtime.revision,
		data.runtime.modules,
		data.platform,
		data.arch
	]);
	if (probe.exitCode !== 0 || probe.stdout.toString().trim() !== expected)
		throw new Error('AOT runtime version, revision or module ABI mismatch');

	return { executable, program };
};
