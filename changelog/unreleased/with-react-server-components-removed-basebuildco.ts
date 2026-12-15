import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'changed',
	summary:
		"With React Server Components removed, BaseBuildConfig no longer has reactServerComponentsDirectory, FileRouteFramework no longer includes 'react-server', and ConventionsMap no longer has a 'react-server' entry. See docs/WHY_NO_RSC.md",
	symbols: ['BaseBuildConfig', 'FileRouteFramework', 'ConventionsMap']
};
