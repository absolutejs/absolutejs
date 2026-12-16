import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: 'added',
	summary:
		'Live pages: with `live: true` in the config, `revalidateTag()` and `revalidatePath()` refresh every open page that read the tag (`cacheTag()`) or is at the path, in every browser, in place (React, Svelte, Vue, Angular with `usePageData()`, islands, regions, and pages with no framework), over one Server-Sent Events connection per browser. Topics are signed with `ABSOLUTE_SECRET`, so a browser can only listen for topics a page it was served read. `setLiveHub(liveHubOver(bus))` shares events between instances over a Postgres or Redis channel bus; `publishLiveTags()` and `publishLivePath()` publish without revalidating.',
	symbols: [
		'AbsoluteRequestStore',
		'BaseBuildConfig',
		'liveHubOver',
		'publishLivePath',
		'publishLiveTags',
		'setLiveHub'
	]
};
