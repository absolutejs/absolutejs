import { describe, expect, test } from 'bun:test';
import { addAngularSignalMetadata } from '../../../src/build/angularSignalJit';

/* Under JIT, Angular knows a component's inputs only from decorator
 * metadata, so `label = input('')` was not an input at all. The transform
 * adds the metadata Angular's own JIT transform writes, on lines that
 * already exist. */

const COMPONENT = `import { Component, Input, input, model, output } from '@angular/core';

@Component({ selector: 'x-count', standalone: true, template: '{{ label() }}' })
export class Count {
	@Input() legacy = '';
	label = input('');
	need = input.required<number>();
	value = model(0);
	changed = output<string>();
}
`;

describe('signal APIs under JIT', () => {
	test('every input and output is declared to Angular, lines unchanged', async () => {
		const result = await addAngularSignalMetadata(
			'/app/count.ts',
			COMPONENT
		);

		expect(result.split('\n').length).toBe(COMPONENT.split('\n').length);
		expect(result).toContain('static propDecorators');
		expect(result).toContain(
			'isSignal: true, alias: "label", required: false'
		);
		expect(result).toContain(
			'isSignal: true, alias: "need", required: true'
		);
		expect(result).toContain('"valueChange"');
		expect(result).toContain('"changed"');
		// Once propDecorators exists Angular reads only it, so a
		// decorated input has to be in it too.
		expect(result).toMatch(/legacy: \[\{ type: (?:\w+\.)?Input \}/);
		// What the author wrote is still there, where it was.
		expect(result).toContain("\tlabel = input('');\n");
	});

	test('a file without signal APIs is left exactly as it is', async () => {
		const source = `import { Component, Input } from '@angular/core';\n@Component({ selector: 'x', template: '' })\nexport class X { @Input() a = ''; }\n`;

		expect(await addAngularSignalMetadata('/app/x.ts', source)).toBe(
			source
		);
	});

	test('a function named input that is not Angular is left alone', async () => {
		const source = `const input = (value: string) => value;\nexport const read = () => input('x');\n`;

		expect(await addAngularSignalMetadata('/app/y.ts', source)).toBe(
			source
		);
	});
});
