import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "Git keeps no empty folders, so an app whose asset folders held nothing arrived in a fresh clone without its `assetsDirectory`, and the production build failed with ENOENT copying it. A configured `assetsDirectory` or `publicDirectory` that isn't on disk now builds with nothing copied.",
	kind: 'fixed',
	summary: 'A missing assets or public folder no longer fails the build'
};
