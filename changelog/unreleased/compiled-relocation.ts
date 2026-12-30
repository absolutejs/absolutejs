import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'Compiled apps can resolve settings from ABSOLUTE_LAUNCH_DIR. Initialization errors now return an uncached 503 on runtime routes. Both AOT outputs allow trusted external modules only when compile.aotAllowCodeFromDisk is true.',
	kind: 'added',
	summary: 'Support launch-relative settings and optional AOT disk plugins',
	symbols: ['CompileConfig']
};
