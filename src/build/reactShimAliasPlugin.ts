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
		build.onResolve({ filter: /^rehackt$/ }, (args) => {
			// The importer's React, else the project's.
			for (const from of [args.importer, process.cwd()]) {
				const path = resolveReactFrom(from);
				if (path) return { path };
			}

			return undefined;
		});
	}
});
