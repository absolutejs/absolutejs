import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: 'The image optimizer now optimizes an image a route serves (`<Image src="/image-api/frog.png">`), not only a file in the build directory, as Next\'s optimizer does. A local URL that is no file is asked of the app in-process, carrying only `Accept`, with no cookie or authorization, since the result is cached for everyone who asks for that URL. A response marked `private` or `no-store` is optimized but not cached. Another origin, the optimizer\'s own endpoint, dot-segments and bytes that are not an image are refused.',
	kind: 'added',
	summary: 'The image optimizer serves images that a route serves'
};
