import { defineComponent, h, onMounted } from 'vue';
import type { ScriptProps } from '../../../types/script';
import { mountScript } from '../../client/scriptLoader';
import { readCspNonce } from '../../utils/cspNonceRef';
import { pageHydrates } from '../../utils/scriptHydrationRef';
import { lazyBootstrap, scriptAttributes } from '../../utils/scriptAttributes';

/** A third-party script, with a loading strategy, an identity and events,
 *  as React's `<Script>`:
 *
 *    <Script src="https://widget.example/chat.js" strategy="lazyOnload" @ready="openChat" />
 *
 *  On a page that hydrates it runs in the browser once the component has
 *  mounted, once per identity (`id`, or `src`) across soft navigations,
 *  and emits `load` (once, when it loads), `ready` (then, and on every
 *  later mount) and `error`. On a page that does not hydrate it is sent
 *  live. Given the `src` or `id` of a script in the page's head metadata,
 *  it finds that tag and tells about it. */
export const Script = defineComponent({
	emits: {
		error: (event: Event) => event instanceof Event,
		load: (event: Event) => event instanceof Event,
		ready: () => true
	},
	name: 'AbsoluteScript',
	props: {
		async: { default: undefined, type: Boolean },
		code: { default: undefined, type: String },
		crossOrigin: { default: undefined, type: String },
		data: { default: undefined, type: Object },
		id: { default: undefined, type: String },
		integrity: { default: undefined, type: String },
		referrerPolicy: { default: undefined, type: String },
		src: { default: undefined, type: String },
		strategy: { default: undefined, type: String },
		type: { default: undefined, type: String }
	},
	setup(props: ScriptProps, { emit }) {
		const script = (): ScriptProps => ({ ...props });
		onMounted(() => {
			mountScript(
				script(),
				{
					onError: (event) => emit('error', event),
					onLoad: (event) => emit('load', event),
					onReady: () => emit('ready')
				},
				readCspNonce()
			);
		});
		const live = typeof document === 'undefined' && !pageHydrates();

		return () => {
			if (!live) return null;
			const attributes = scriptAttributes(script());
			if (attributes === undefined)
				return h('script', {
					innerHTML: lazyBootstrap(script()),
					nonce: readCspNonce()
				});

			return h('script', {
				...attributes,
				innerHTML: props.code,
				nonce: readCspNonce()
			});
		};
	}
});
