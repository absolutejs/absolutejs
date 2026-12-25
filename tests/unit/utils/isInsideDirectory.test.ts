import { describe, expect, test } from 'bun:test';
import { posix, win32 } from 'node:path';
import {
	isInsideDirectory,
	isStrictlyInsideDirectory
} from '../../../src/utils/isInsideDirectory';

describe('isInsideDirectory', () => {
	test.each([
		['/project', '/project', true],
		['/project', '/project/src/index.ts', true],
		['/project', '/project/../project/src', true],
		['/project', '/project-other/x', false],
		['/project', '/x', false],
		['/project', '/project/../x', false],
		['/project', '/project/..foo/x', true]
	])('posix: %s holds %s → %p', (directory, path, expected) => {
		expect(isInsideDirectory(directory, path, posix)).toBe(expected);
	});

	test.each([
		['D:\\project', 'D:\\project', true],
		['D:\\project', 'D:\\project\\src\\index.ts', true],
		['D:\\project', 'D:/project/src/index.ts', true],
		['D:\\project', 'd:\\PROJECT\\src', true],
		['D:\\project', 'D:\\project-other\\x', false],
		['D:\\project', 'D:\\project\\..\\x', false],
		['D:\\project', 'C:\\project\\x', false]
	])('windows: %s holds %s → %p', (directory, path, expected) => {
		expect(isInsideDirectory(directory, path, win32)).toBe(expected);
	});

	test('the strict form leaves out the directory itself', () => {
		expect(isStrictlyInsideDirectory('/project', '/project', posix)).toBe(
			false
		);
		expect(isStrictlyInsideDirectory('/project', '/project/a', posix)).toBe(
			true
		);
		expect(
			isStrictlyInsideDirectory('D:\\project', 'D:\\project', win32)
		).toBe(false);
		expect(
			isStrictlyInsideDirectory('D:\\project', 'D:\\project\\a', win32)
		).toBe(true);
	});
});
