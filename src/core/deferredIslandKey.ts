import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { logWarn } from '../utils/logger';
import { isProductionRuntime } from '../utils/runtimeMode';

/* The key a deferred island's token is signed with
 * (docs/DEFERRED_ISLANDS_PLAN.md, "Tokens").
 *
 * A token is signed by whatever renders the page and checked by the server
 * that answers the island request, and those are not always one process:
 * an HTML page's placeholders are written by the build, and a pre-rendered
 * page's by the pre-render process, long before the server that checks
 * them starts. So the key has to be one both can reach.
 *
 * - A build made without `ABSOLUTE_SECRET` writes a random key into the
 *   build directory, server-only (serverOnlyStaticFiles.ts), and keeps it
 *   from one build to the next. Every process that serves that directory
 *   reads it, so a deploy of one build needs nothing configured.
 * - A build made with `ABSOLUTE_SECRET` writes none, and the secret signs.
 *   That is the setting for instances built separately, which would each
 *   have written a key of their own.
 *
 * The file wins over the secret when both are there: a build that signed
 * its pages with the file must be checked with it, even on a server whose
 * environment has a secret the build never saw. */

export const DEFERRED_ISLAND_KEY_FILE = 'island-signing-key';

const SECRET_ENV = 'ABSOLUTE_SECRET';
const KEY_BYTES = 32;
const CACHE_KEY = Symbol.for('absolutejs.deferredIslandKey');
// Set by prepare(), through setCurrentIslandManifest (islandPageContext.ts).
const BUILD_DIR_KEY = Symbol.for('absolutejs.islandManifestBuildDir');

const cached = () => {
	const value: unknown = Reflect.get(globalThis, CACHE_KEY);

	return typeof value === 'string' ? value : undefined;
};

const remember = (key: string) => {
	Reflect.set(globalThis, CACHE_KEY, key);

	return key;
};

const readKeyFile = (buildDir: string) => {
	const path = join(buildDir, DEFERRED_ISLAND_KEY_FILE);
	if (!existsSync(path)) return undefined;
	const key = readFileSync(path, 'utf-8').trim();

	return key.length > 0 ? key : undefined;
};

/** Called by the build before it writes any page: makes sure the build
 *  directory holds the key, or none when `ABSOLUTE_SECRET` is set. */
export const ensureDeferredIslandKey = (buildDir: string) => {
	const path = join(buildDir, DEFERRED_ISLAND_KEY_FILE);
	if (process.env[SECRET_ENV]) {
		rmSync(path, { force: true });
		Reflect.deleteProperty(globalThis, CACHE_KEY);

		return;
	}
	const existing = readKeyFile(buildDir);
	if (existing) {
		remember(existing);

		return;
	}
	const key = randomBytes(KEY_BYTES).toString('hex');
	writeFileSync(path, `${key}\n`, { mode: 0o600 });
	remember(key);
};

let warnedEphemeral = false;

const ephemeralKey = () => {
	if (isProductionRuntime() && !warnedEphemeral) {
		warnedEphemeral = true;
		logWarn(
			`Deferred islands are signing with a key of this process only: the build directory has no ${DEFERRED_ISLAND_KEY_FILE} and ${SECRET_ENV} is not set. Pages rendered by another process or before a restart will reload once and then show their fallbacks. Rebuild, or set ${SECRET_ENV}.`
		);
	}

	return remember(randomBytes(KEY_BYTES).toString('hex'));
};

/** The key tokens are signed and checked with. */
export const deferredIslandKey = () => {
	const known = cached();
	if (known) return known;
	const buildDir: unknown = Reflect.get(globalThis, BUILD_DIR_KEY);
	const fromFile =
		typeof buildDir === 'string' ? readKeyFile(buildDir) : undefined;
	if (fromFile) return remember(fromFile);
	const secret = process.env[SECRET_ENV];
	if (secret) return remember(secret);

	return ephemeralKey();
};
