import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'Compiled JIT and AOT defer to the live application when a beforeHandle guard protects a page captured as public. The compiler also identifies generated POST actions by plugin, handler and declaration, including optional paths and named actions.',
	kind: 'fixed',
	summary:
		'Respect launch-time guards on compiled pages and match generated form actions'
};
