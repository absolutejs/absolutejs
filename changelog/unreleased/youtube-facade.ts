import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "`YouTubeEmbed` (`@next/third-parties/google` in a converted app) is now a facade until it is clicked, as Next's (`lite-youtube-embed`) is. It renders the video's thumbnail and YouTube's play button as a link to the video, so it still works on a page that never hydrates. A click swaps in the player, playing, and hovering warms the connection to YouTube first. Nothing from YouTube loads before then except the thumbnail. Before this it rendered the player iframe straight away. Next's `style` string is honoured.",
	kind: 'changed',
	summary:
		'`YouTubeEmbed` loads the player only when clicked, as Next’s does',
	symbols: ['YouTubeEmbed']
};
