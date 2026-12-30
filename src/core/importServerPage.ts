const key = Symbol.for('absolutejs.aot.pages');

/** Non-AOT servers keep using Bun's ordinary module loader. An AOT
 * executable may only load server pages discovered during compilation. */
export const importServerPage = async (specifier: string) => {
	const registry: unknown = Reflect.get(globalThis, key);
	if (!(registry instanceof Map)) return import(specifier);
	const load: unknown = registry.get(specifier.replace(/\?t=[^/]*$/, ''));
	if (typeof load !== 'function')
		throw new Error('Server page missing from the compiled AOT manifest.');

	return load();
};
