import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'Set compile.elysiaAot to true with --aot to evaluate your server during the build and embed Elysia route handlers. Requires elysia/plugin/aot/bun. Runtime compilation stays available for changed routes.',
	kind: 'added',
	summary: 'Opt in to Elysia route precompilation',
	symbols: ['CompileConfig']
};
