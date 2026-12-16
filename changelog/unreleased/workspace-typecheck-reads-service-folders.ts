import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'fixed',
	summary:
		"`absolute typecheck` in a workspace reads each service as `absolute workspace dev` runs it: a service's own config file (`config`) is loaded, and its directories and island registry are found in its folder (`cwd`), not the workspace root. Before, a service kept in its own folder had no pages for the check — `asset(manifest, …)` accepted any key — and its Svelte and Angular directories were looked for in the wrong place."
};
