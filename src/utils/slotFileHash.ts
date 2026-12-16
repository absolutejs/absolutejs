import { projectRoot } from './projectRoot';

/* A short, stable id for the file a lowered streaming slot was written in,
 * folded into the slot's id so two components that each lower one slot do
 * not both produce `…-0`. A slot id is how a streamed patch, and a partial
 * shell's hole, finds its placeholder, so a collision puts one component's
 * content in another's place.
 *
 * Hashed RELATIVE TO THE PROJECT ROOT, separators normalised, so the same
 * source gives the same ids in any checkout and builds stay reproducible.
 * Deterministic, because the server and the client both compute it. */
const FILE_HASH_LENGTH = 6;

export const slotFileHash = (filePath: string | undefined) => {
	if (filePath === undefined) return 'anon';
	const normalized = filePath.replaceAll('\\', '/');
	const rootPath = projectRoot.replaceAll('\\', '/');
	const withinProject = normalized.startsWith(`${rootPath}/`)
		? normalized.slice(rootPath.length + 1)
		: normalized;
	const hasher = new Bun.CryptoHasher('sha256');
	hasher.update(withinProject);

	return hasher.digest('hex').slice(0, FILE_HASH_LENGTH);
};
