import { dirname } from 'node:path';

/* What `bun run typecheck` checks: this repository holds many apps, not one.
 * The example app, and every fixture and benchmark app with a config of its
 * own, is a workspace service read from its own folder — so its pages,
 * islands and manifest keys are its own, and `asset(manifest, 'Key')` in
 * a fixture is checked against that fixture's keys, not the example's. A
 * new fixture with an absolute.config.ts joins without being listed. */

const ownConfigs = ['tests/fixtures', 'benchmarks']
	.flatMap((parent) => [
		...new Bun.Glob(`${parent}/*/absolute.config.ts`).scanSync('.')
	])
	.sort();

const services = Object.fromEntries(
	ownConfigs.map((configPath) => {
		const cwd = dirname(configPath);

		return [cwd, { config: 'absolute.config.ts', cwd, entry: 'server.ts' }];
	})
);

export default {
	example: {
		config: 'example/absolute.config.ts',
		entry: 'example/server.ts'
	},
	...services
};
