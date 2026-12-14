import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const COMPUTE_DIRECTORY = '.absolute-compute/server';
export const digest = (bytes: string | Uint8Array) =>
	createHash('sha256').update(bytes).digest('hex');

export const verifyComputeFiles = (
	root: string,
	files: Record<string, string>
) => {
	for (const [name, expected] of Object.entries(files)) {
		if (
			!/^[a-f0-9]{24}(?:\.mjs|\/(?:index\.mjs|thread\.js))$/.test(name) ||
			digest(readFileSync(join(root, COMPUTE_DIRECTORY, name))) !==
				expected
		)
			throw new Error(`Compute artifact mismatch: ${name}`);
	}
};
