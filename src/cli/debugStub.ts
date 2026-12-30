import type { BunPlugin } from 'bun';

// Only replace bare package imports. A path filter also rewrites opaque
// file imports such as node_modules/debug/LICENSE and unrelated packages.
// Keep .default for CommonJS consumers such as @node-saml.
export const registerDebugStub: BunPlugin['setup'] = (builder) => {
	const filter = /^debug$/;
	const namespace = 'absolute-debug-stub';
	builder.onResolve({ filter }, () => ({ namespace, path: 'debug' }));
	builder.onLoad({ filter, namespace }, () => ({
		contents:
			'module.exports = () => { const noop = () => {}; noop.enabled = false; return noop; }; module.exports.enable = () => {}; module.exports.disable = () => {}; module.exports.enabled = () => false; module.exports.default = module.exports;',
		loader: 'js'
	}));
};
