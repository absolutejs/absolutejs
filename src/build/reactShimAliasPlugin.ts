import type { BunPlugin } from 'bun';

/* `rehackt` (Apollo Client 3.8+, and others that must load under React
 * Server Components) is React itself outside a `react-server` build: its
 * index does `Object.assign(module.exports, require('react'))`. Bun's
 * bundler can't see names added that way, so `import * as React from
 * 'rehackt'` compiled `React.createContext` to `undefined` and every
 * `<ApolloProvider>` threw on render. Resolve it to `react` instead. A
 * `react-server` pass keeps rehackt's own RSC entry. */
const resolveReactFrom = (from: string | undefined) => {
	if (!from) return undefined;
	try {
		return Bun.resolveSync('react', from);
	} catch {
		// Not resolvable from here; try the next.
		return undefined;
	}
};

export const createReactShimAliasPlugin = (): BunPlugin => ({
	name: 'absolute-react-shim-alias',
	setup(build) {
		const { conditions } = build.config;
		const list =
			typeof conditions === 'string' ? [conditions] : (conditions ?? []);
		if (list.includes('react-server')) return;
		// A build that keeps React external (the browser build, which loads
		// it from the vendor file) must keep it external through this alias
		// too: an absolute path to react's index no longer matches the
		// external, so the page bundled a second React and every hook threw
		// "Cannot read properties of null (reading 'useContext')".
		const reactIsExternal = (build.config.external ?? []).includes('react');
		build.onResolve({ filter: /^rehackt$/ }, (args) => {
			if (reactIsExternal) return { external: true, path: 'react' };
			// The importer's React, else the project's.
			for (const from of [args.importer, process.cwd()]) {
				const path = resolveReactFrom(from);
				if (path) return { path };
			}

			return undefined;
		});
	}
});
