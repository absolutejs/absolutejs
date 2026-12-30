type Rows = Record<number, [number, string, number, number][]>;
const key = Symbol.for('absolutejs.aot.locations');
type Tables = Map<string, string | Rows>;
const lookup = (tables: Tables, stack: string) => {
	for (const match of stack.matchAll(
		/^\s*at [^\n]*?(\.\/[^\n()]+):(\d+):(\d+)\)?$/gm
	)) {
		const [, file, line, column] = match;
		if (!file || !line || !column) continue;
		const table = tables.get(file);
		if (!table) continue;
		const rows: Rows =
			typeof table === 'string' ? JSON.parse(table) : table;
		if (typeof table === 'string') tables.set(file, rows);
		const frame = rows[Number(line)]?.findLast(
			([position]) => position <= Number(column)
		);
		if (frame) return frame.slice(1).join(':');
	}

	return undefined;
};
// Keep Bun's normal error rendering and application stack formatters intact.
export const projectFrame = (error: unknown) => {
	const tables: Tables | undefined = Reflect.get(globalThis, key);
	if (!tables || !(error instanceof Error)) return undefined;
	try {
		const { stack } = error;

		return typeof stack === 'string' ? lookup(tables, stack) : undefined;
	} catch {
		// A user-defined stack getter may throw. Always log the original error.
		return undefined;
	}
};
