import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

type AotReuse = {
	hit: () => Promise<boolean>;
	record: (hashes: string[]) => Promise<void>;
};

type AotArtifact = { file: string; sha256: string };
export type AotManifest = {
	arch: string;
	mode: 'aot';
	platform: string;
	runtime: {
		modules: string;
		revision: string;
		sha256: string;
		version: string;
	};
	schemaVersion: 2;
	shared: AotArtifact;
	standalone: AotArtifact;
};

/** One generated entry and one payload directory stay alive across both
 * native builds. Stage next to the output so a compiler error leaves the
 * previous pair intact. The manifest is the last file to be replaced. */
export const buildAotPair = async (
	outfile: string,
	build: (options: {
		aot: true;
		outfile: string;
		runtime: boolean;
	}) => Promise<Bun.BuildOutput>,
	reuse?: AotReuse
) => {
	if (await reuse?.hit()) {
		console.log(' Reusing verified AOT pair');

		return { logs: [], outputs: [], success: true };
	}
	const stage = await mkdtemp(join(dirname(outfile), '.absolute-aot-'));
	const standalone = join(stage, basename(outfile));
	const shared = `${standalone}.aot`;
	const manifest = `${shared}.json`;
	let hashes: string[];
	let result: Bun.BuildOutput;
	try {
		const first = await build({
			aot: true,
			outfile: standalone,
			runtime: true
		});
		if (!first.success) return first;
		Bun.gc(true);
		const second = await build({
			aot: true,
			outfile: shared,
			runtime: false
		});
		if (!second.success) return second;
		const metadata: AotManifest = {
			arch: process.arch,
			mode: 'aot',
			platform: process.platform,
			runtime: {
				modules: process.versions.modules,
				revision: Bun.revision,
				sha256: await digest(process.execPath),
				version: Bun.version
			},
			schemaVersion: 2,
			shared: { file: basename(shared), sha256: await digest(shared) },
			standalone: {
				file: basename(standalone),
				sha256: await digest(standalone)
			}
		};
		const manifestBytes = `${JSON.stringify(metadata, null, 2)}\n`;
		await writeFile(manifest, manifestBytes);
		await rename(standalone, outfile);
		await rename(shared, `${outfile}.aot`);
		await rename(manifest, `${outfile}.aot.json`);

		hashes = [
			metadata.standalone.sha256,
			metadata.shared.sha256,
			createHash('sha256').update(manifestBytes).digest('hex')
		];
		result = second;
	} finally {
		await rm(stage, { force: true, recursive: true });
	}
	await reuse
		?.record(hashes)
		.catch((error: unknown) =>
			console.warn('AOT receipt was not saved', error)
		);

	return result;
};
export const digest = async (path: string) => {
	const hash = createHash('sha256');
	for await (const block of createReadStream(path)) hash.update(block);

	return hash.digest('hex');
};
