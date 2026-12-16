import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "Node's global `Buffer` now works in browser code, as Next's client bundle provides it. A client output that names a free `Buffer` imports `/absolute/buffer.js`, which sets `globalThis.Buffer` from Bun's `node:buffer` polyfill. The file is built only when an output needs it, in production builds and in the development dependency vendor. Libraries written for both server and browser (`@hapi/hoek`, Mantine's dependencies) threw `Buffer is not defined` before.",
	kind: 'added',
	summary: "Node's `Buffer` global works in the browser"
};
