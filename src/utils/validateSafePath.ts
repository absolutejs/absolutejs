import { resolve } from 'node:path';
import { isInsideDirectory } from './isInsideDirectory';

export const validateSafePath = (targetPath: string, baseDirectory: string) => {
	const absoluteTarget = resolve(baseDirectory, targetPath);

	if (!isInsideDirectory(baseDirectory, absoluteTarget)) {
		throw new Error(`Unsafe path: ${targetPath}`);
	}

	return absoluteTarget;
};
