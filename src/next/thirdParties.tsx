/* `@next/third-parties/google` for a converted app: the same components,
 * over the framework's `Script`. */

import { createElement, Fragment, type MouseEvent, useState } from 'react';
import { Script } from '../react/components/Script';

export const GoogleAnalytics = ({
	dataLayerName = 'dataLayer',
	gaId
}: {
	dataLayerName?: string;
	debugMode?: boolean;
	gaId: string;
	nonce?: string;
}) =>
	createElement(
		Fragment,
		null,
		createElement(
			Script,
			{ id: '_next-ga-init', strategy: 'afterInteractive' },
			`window['${dataLayerName}']=window['${dataLayerName}']||[];function gtag(){window['${dataLayerName}'].push(arguments);}gtag('js',new Date());gtag('config','${gaId}');`
		),
		createElement(Script, {
			id: '_next-ga',
			src: `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(gaId)}`,
			strategy: 'afterInteractive'
		})
	);
export const GoogleMapsEmbed = ({
	allowfullscreen,
	apiKey,
	height,
	loading = 'lazy',
	mode,
	q: place,
	width,
	...rest
}: {
	allowfullscreen?: boolean;
	apiKey: string;
	center?: string;
	height?: number | string;
	language?: string;
	loading?: 'eager' | 'lazy';
	mode: string;
	q?: string;
	region?: string;
	style?: string;
	width?: number | string;
	zoom?: string;
}) => {
	const query = new URLSearchParams({
		key: apiKey,
		...(place ? { q: place } : {})
	});
	for (const name of ['center', 'zoom', 'language', 'region'] as const) {
		const value = rest[name];
		if (value) query.set(name, value);
	}

	return createElement('iframe', {
		allowFullScreen: allowfullscreen,
		height,
		loading,
		referrerPolicy: 'no-referrer-when-downgrade',
		src: `https://www.google.com/maps/embed/v1/${mode}?${query}`,
		style: { border: 0 },
		title: 'Google Maps',
		width
	});
};
export const GoogleTagManager = ({
	dataLayerName = 'dataLayer',
	gtmId
}: {
	auth?: string;
	dataLayer?: Record<string, unknown>;
	dataLayerName?: string;
	gtmId: string;
	preview?: string;
}) =>
	createElement(
		Fragment,
		null,
		createElement(
			Script,
			{ id: '_next-gtm-init', strategy: 'afterInteractive' },
			`(function(w,l){w[l]=w[l]||[];w[l].push({'gtm.start':new Date().getTime(),event:'gtm.js'});})(window,'${dataLayerName}');`
		),
		createElement(Script, {
			id: '_next-gtm',
			src: `https://www.googletagmanager.com/gtm.js?id=${encodeURIComponent(gtmId)}${dataLayerName === 'dataLayer' ? '' : `&l=${dataLayerName}`}`,
			strategy: 'afterInteractive'
		})
	);
export const sendGAEvent = (...args: unknown[]) => {
	const layer: unknown = Reflect.get(globalThis, 'dataLayer');
	if (Array.isArray(layer)) layer.push(args.length === 1 ? args[0] : args);
};
export const sendGTMEvent = (
	data: Record<string, unknown>,
	dataLayerName = 'dataLayer'
) => {
	const layer: unknown = Reflect.get(globalThis, dataLayerName);
	if (Array.isArray(layer)) layer.push(data);
};
/* YouTube's play button, as `lite-youtube-embed` (what Next's
 * `YouTubeEmbed` renders) draws it. */
const PLAY_BUTTON =
	'M66.52,7.74c-0.78-2.93-2.49-5.41-5.42-6.19C55.79,.13,34,0,34,0S12.21,.13,6.9,1.55C3.97,2.33,2.27,4.81,1.48,7.74C0.06,13.05,0,24,0,24s0.06,10.95,1.48,16.26c0.78,2.93,2.49,5.41,5.42,6.19C12.21,47.87,34,48,34,48s21.79-0.13,27.1-1.55c2.93-0.78,4.64-3.26,5.42-6.19C67.94,34.95,68,24,68,24S67.94,13.05,66.52,7.74z';
const YOUTUBE_ORIGIN = 'https://www.youtube-nocookie.com';

/* Next takes `style` as a CSS string. */
const styleObject = (css: string | undefined) =>
	Object.fromEntries(
		(css ?? '')
			.split(';')
			.map((declaration) => declaration.split(':'))
			.filter(([property, value]) => property?.trim() && value?.trim())
			.map(([property = '', ...value]) => [
				property
					.trim()
					.replace(/-([a-z])/g, (_match, letter: string) =>
						letter.toUpperCase()
					),
				value.join(':').trim()
			])
	);

/** Next's `YouTubeEmbed`: a facade until it is clicked, as
 *  `lite-youtube-embed` is. The video's thumbnail and YouTube's play
 *  button, as a link to the video (so it works on a page that never
 *  hydrates); a click swaps in the player, playing. Hovering it warms the
 *  connection to YouTube first. Nothing from YouTube loads before that
 *  but the thumbnail. */
export const YouTubeEmbed = ({
	height,
	params,
	playlabel = 'Play',
	style,
	videoid,
	width
}: {
	height?: number;
	params?: string;
	playlabel?: string;
	style?: string;
	videoid: string;
	width?: number;
}) => {
	const [playing, setPlaying] = useState(false);
	const [warm, setWarm] = useState(false);
	const id = encodeURIComponent(videoid);
	const box: Record<string, string | number> = {
		...(height === undefined ? { aspectRatio: '16 / 9' } : { height }),
		display: 'block',
		maxWidth: '100%',
		position: 'relative',
		width: width ?? 720,
		...styleObject(style)
	};
	if (playing) {
		const query = new URLSearchParams(params);
		query.set('autoplay', '1');

		return createElement('iframe', {
			allow: 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture',
			allowFullScreen: true,
			src: `${YOUTUBE_ORIGIN}/embed/${id}?${query}`,
			style: { ...box, border: 0 },
			title: playlabel
		});
	}

	return createElement(
		'a',
		{
			'aria-label': playlabel,
			href: `https://www.youtube.com/watch?v=${id}`,
			style: {
				...box,
				backgroundImage: `url(https://i.ytimg.com/vi/${id}/hqdefault.jpg)`,
				backgroundPosition: 'center',
				backgroundSize: 'cover',
				cursor: 'pointer'
			},
			onClick: (event: MouseEvent) => {
				event.preventDefault();
				setPlaying(true);
			},
			onPointerEnter: () => setWarm(true)
		},
		warm &&
			createElement(
				Fragment,
				null,
				createElement('link', {
					href: YOUTUBE_ORIGIN,
					rel: 'preconnect'
				}),
				createElement('link', {
					href: 'https://www.google.com',
					rel: 'preconnect'
				})
			),
		createElement(
			'svg',
			{
				'aria-hidden': true,
				height: 48,
				style: {
					inset: 0,
					margin: 'auto',
					position: 'absolute'
				},
				viewBox: '0 0 68 48',
				width: 68
			},
			createElement('path', { d: PLAY_BUTTON, fill: '#f00' }),
			createElement('path', { d: 'M 45,24 27,14 27,34', fill: '#fff' })
		)
	);
};
