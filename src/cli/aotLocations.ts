import {
	TraceMap,
	eachMapping,
	originalPositionFor
} from '@jridgewell/trace-mapping';
import { dirname, relative, resolve, isAbsolute } from 'node:path';

// The AOT loader rewrites import.meta after bundling. Compose the two
// maps here and retain only project locations, never sourcesContent.
export const locationHeader = (
	path: string,
	source: string,
	transform: string,
	offset: number
) => {
	const marker = 'sourceMappingURL=data:application/json';
	const start = source.lastIndexOf(marker);
	if (start < 0) return '';
	const encoded = source
		.slice(start)
		.match(
			/^sourceMappingURL=data:application\/json[^,]*;base64,([\w+/=]+)\s*$/
		)?.[1];
	if (!encoded) return '';
	const original = new TraceMap(Buffer.from(encoded, 'base64').toString());
	const paths = new Map<string, string>();
	for (const name of original.resolvedSources) {
		const file = relative(
			process.cwd(),
			resolve(dirname(path), name)
		).replaceAll('\\', '/');
		if (
			!isAbsolute(file) &&
			!file.startsWith('../') &&
			!file.split('/').includes('node_modules') &&
			!file.includes('.absolutejs-server-entry/')
		)
			paths.set(name, file);
	}
	if (!paths.size) return '';
	const rows: Record<number, [number, string, number, number][]> = {};
	eachMapping(
		new TraceMap(transform),
		({ generatedLine, generatedColumn, originalLine, originalColumn }) => {
			if (originalLine === null || originalColumn === null) return;
			const pos = originalPositionFor(original, {
				column: originalColumn,
				line: originalLine
			});
			if (pos.source === null) return;
			const file = paths.get(pos.source);
			if (file)
				(rows[generatedLine + offset] ??= []).push([
					generatedColumn + 1,
					file,
					pos.line,
					pos.column + 1
				]);
		}
	);
	const key = `./${relative(process.cwd(), path).replaceAll('\\', '/')}`;

	return `(globalThis[Symbol.for("absolutejs.aot.locations")]??=new Map()).set(${JSON.stringify(
		key
	)},${JSON.stringify(JSON.stringify(rows))});`;
};
