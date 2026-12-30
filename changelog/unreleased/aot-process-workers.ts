import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'Standalone AOT servers start Compute processes from bundled worker code. This keeps native tasks working when Bun omits its command line. Servers without Compute keep their existing entry point.',
	kind: 'fixed',
	summary: 'Run Compute processes inside standalone AOT executables'
};
