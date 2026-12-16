import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "An import of a name its module does not export no longer fails the build. As with webpack, the name is `undefined` there and the build warns, naming the import and the module. A Next app or one of its dependencies can carry such an import for years, because webpack only ever warned: `next-seo`'s moved `DefaultSeo`, or a package importing a `default` that zustand dropped. Bun failed the whole build on it. A pass that fails only with such errors runs once more, with those imports pointed at a stand-in that re-exports the module and adds each missing name as `undefined`. A build that fails for any other reason still fails, and a build without missing exports is untouched.",
	kind: 'changed',
	summary:
		'An import of a name its module does not export warns, as webpack does, rather than failing the build'
};
