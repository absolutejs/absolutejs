import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/** One of the package's ambient declaration files (`types/*.d.ts`), as an
 *  app's install has it or as this checkout does. */
export const resolveAbsoluteTypeFile = (fileName: string) => {
	const installed = resolve(
		'node_modules/@absolutejs/absolute/dist/types',
		fileName
	);
	const candidates = [
		installed,
		resolve(import.meta.dir, '../types', fileName),
		resolve(import.meta.dir, '../../types', fileName),
		resolve(import.meta.dir, '../../../types', fileName)
	];

	return candidates.find((candidate) => existsSync(candidate)) ?? installed;
};
