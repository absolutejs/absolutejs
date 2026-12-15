/* `@next/third-parties/google` for a converted app: the same components,
 * over the framework's `Script`. */

import { createElement, Fragment } from 'react';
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
export const YouTubeEmbed = ({
	height,
	params,
	playlabel,
	videoid,
	width
}: {
	height?: number;
	params?: string;
	playlabel?: string;
	style?: string;
	videoid: string;
	width?: number;
}) =>
	createElement('iframe', {
		allow: 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture',
		allowFullScreen: true,
		height: height ?? 315,
		loading: 'lazy',
		src: `https://www.youtube-nocookie.com/embed/${encodeURIComponent(videoid)}${params ? `?${params}` : ''}`,
		style: { border: 0, maxWidth: '100%' },
		title: playlabel ?? 'YouTube video',
		width: width ?? 560
	});
