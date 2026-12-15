import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const COMPUTE_DIRECTORY = '.absolute-compute/server';
export const nativeDirectory = /^[\w-][\w.-]*\.native$/;
export const nativeLibrary = /^[\w-][\w.+-]*\.(?:node|so(?:\.\d+)*|dylib|dll)$/;
export const digest = (bytes: string | Uint8Array) =>
	createHash('sha256').update(bytes).digest('hex');
const moduleName =
	/^[a-f0-9]{24}(?:\.mjs|\/(?:index\.mjs|thread\.js|task\.mjs))$/;

const checkLibrary = (
	name: string,
	files: Record<string, string>,
	directory: string,
	checked: Set<string>
) => {
	const [id, folder, file] = name.split('/');
	if (
		!id ||
		!folder ||
		!file ||
		name !== `${id}/${folder}/${file}` ||
		!nativeDirectory.test(folder) ||
		!nativeLibrary.test(file) ||
		!/^[a-f0-9]{24}$/.test(id) ||
		!Object.hasOwn(files, `${id}/task.mjs`)
	)
		throw new Error(`Invalid Compute artifact: ${name}`);
	const key = `${id}/${folder}`;
	if (checked.has(key)) return;
	const path = join(directory, key);
	// The loader can resolve dependencies beside the addon. Check the
	// entire directory, even when all recorded file digests still match.
	if (
		!lstatSync(join(directory, id), {
			throwIfNoEntry: false
		})?.isDirectory() ||
		!lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ||
		readdirSync(path).some(
			(child) => !Object.hasOwn(files, `${key}/${child}`)
		)
	)
		throw new Error(`Compute artifact mismatch: ${key}`);
	checked.add(key);
};

export const verifyComputeFiles = (
	root: string,
	files: Record<string, string>
) => {
	const directory = join(root, COMPUTE_DIRECTORY);
	const checked = new Set<string>();
	for (const [name, expected] of Object.entries(files)) {
		if (!moduleName.test(name))
			checkLibrary(name, files, directory, checked);
		const path = join(directory, name);
		if (
			!lstatSync(path, { throwIfNoEntry: false })?.isFile() ||
			digest(readFileSync(path)) !== expected
		)
			throw new Error(`Compute artifact mismatch: ${name}`);
	}
};
