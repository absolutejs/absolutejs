import { describe, expect, test } from 'bun:test';
import { buildOptimizedUrl } from '../../../src/utils/imageClient';

describe('buildOptimizedUrl with an imported image', () => {
	test('a path relative to the chunk names the file at the build root', () => {
		expect(buildOptimizedUrl('./hero-x1.jpg', 640, 75)).toBe(
			'/_absolute/image?url=%2Fhero-x1.jpg&w=640&q=75'
		);
		expect(buildOptimizedUrl('../../hero-x1.jpg', 640, 75)).toBe(
			'/_absolute/image?url=%2Fhero-x1.jpg&w=640&q=75'
		);
	});

	test('app paths and remote URLs pass through', () => {
		expect(buildOptimizedUrl('/public/a.jpg', 640, 75)).toBe(
			'/_absolute/image?url=%2Fpublic%2Fa.jpg&w=640&q=75'
		);
		expect(buildOptimizedUrl('https://x.dev/a.jpg', 640, 75)).toContain(
			'url=https%3A%2F%2Fx.dev%2Fa.jpg'
		);
	});
});
