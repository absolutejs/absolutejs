import { expect, test } from 'bun:test';
import { TraceMap, decodedMappings } from '@jridgewell/trace-mapping';
import { remapGeneratedEdits } from '../../../src/build/chainInlineSourcemaps';

const decode = (mappings: string) =>
	decodedMappings(
		new TraceMap({
			mappings,
			names: ['named'],
			sources: ['original.ts'],
			version: 3
		})
	);

test('generated edits retain names, unmapped boundaries, and UTF-16 columns across CRLF lines', () => {
	const before = 'a😀b\r\nxyz';
	const after = 'along😀b\r\nxyz';
	const original = 'AAAAA,CAAC,E,CAACA;AACF,CAAC';
	const mapped = decode(
		remapGeneratedEdits(original, before, after, [
			{ end: 1, start: 1, value: 'long' }
		])
	);
	expect(mapped).toEqual([
		[[0, 0, 0, 0, 0], [5, 0, 0, 1], [7], [8, 0, 0, 2, 0]],
		[
			[0, 0, 1, 0],
			[1, 0, 1, 1]
		]
	]);
});

test('generated edits move following mappings across inserted lines', () => {
	expect(
		decode(
			remapGeneratedEdits('AAAA,CAAC,CAAC', 'abc', 'a\nxxbc', [
				{ end: 1, start: 1, value: '\nxx' }
			])
		)
	).toEqual([
		[[0, 0, 0, 0]],
		[
			[2, 0, 0, 1],
			[3, 0, 0, 2]
		]
	]);
});

test('invalid generated edits fail instead of producing misleading attribution', () => {
	for (const edit of [
		{ end: 1, start: -1, value: '' },
		{ end: 1, start: 0.5, value: '' },
		{ end: 4, start: 0, value: '' }
	]) {
		expect(() => remapGeneratedEdits('AAAA', 'abc', '', [edit])).toThrow(
			'Invalid generated source edit'
		);
	}
});
