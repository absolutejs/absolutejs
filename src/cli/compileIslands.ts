import { dirname } from 'node:path';
import type { loadIslandRegistryBuildInfo } from '../build/islandEntries';
import { compileAngularServerModule } from '../core/angularServerModule';
import { compileSvelteServerModule } from '../core/svelteServerModule';
import { compileVueServerModule } from '../core/vueServerModule';

type Registry = Awaited<ReturnType<typeof loadIslandRegistryBuildInfo>>;

// A compiled app has neither the source registry nor a compiler cache.
// Bundle server components alongside their renderer so they share runtimes.
const serverModule = (framework: string, path: string) => {
	if (framework === 'angular') return compileAngularServerModule(path);
	if (path.endsWith('.vue')) return compileVueServerModule(path);
	if (path.endsWith('.svelte')) return compileSvelteServerModule(path);

	return path;
};

export const compileIslands = async (info: Registry) => {
	const imports = await Promise.all(
		info.definitions.map(
			async ({ framework, component, buildReference }, index) => {
				if (!buildReference)
					throw new Error(
						`Cannot compile island ${framework}.${component}. Use a direct component import in the island registry.`
					);
				const path = Bun.resolveSync(
					buildReference.source,
					dirname(info.resolvedRegistryPath)
				);
				const source = await serverModule(framework, path);
				const name = buildReference.export ?? 'default';

				return `import { ${JSON.stringify(name)} as component${index} } from ${JSON.stringify(source)};
(registry[${JSON.stringify(framework)}] ??= Object.create(null))[${JSON.stringify(component)}] = component${index};`;
			}
		)
	);

	return `${info.definitions.some((entry) => entry.framework === 'angular') ? "import '@angular/compiler';" : ''}
const registry=Object.create(null);
${imports.join('\n')}
Reflect.set(globalThis, Symbol.for("absolutejs.compiled.islands"), registry);`;
};
