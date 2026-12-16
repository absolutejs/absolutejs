import '@angular/compiler';
import { afterEach, describe, expect, test } from 'bun:test';
import { Component, provideZonelessChangeDetection } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import {
	provideServerRendering,
	renderApplication
} from '@angular/platform-server';
import { AbsoluteLinkDirective } from '../../../src/angular/components/link.directive';

@Component({
	imports: [AbsoluteLinkDirective],
	selector: 'app-root',
	standalone: true,
	template:
		'<a absLink href="/about">About</a><a absLink href="https://example.com/">Elsewhere</a>'
})
class HostComponent {}

const saved = process.env.ABSOLUTE_BASE_PATH;
afterEach(() => {
	if (saved === undefined) delete process.env.ABSOLUTE_BASE_PATH;
	else process.env.ABSOLUTE_BASE_PATH = saved;
});

const render = () =>
	renderApplication(
		(context) =>
			bootstrapApplication(
				HostComponent,
				{
					providers: [
						provideServerRendering(),
						provideZonelessChangeDetection()
					]
				},
				context
			),
		{
			document:
				'<html><head></head><body><app-root></app-root></body></html>'
		}
	);

describe('Angular absLink under basePath', () => {
	test('sends the browser to the route under the prefix', async () => {
		process.env.ABSOLUTE_BASE_PATH = '/docs';
		const html = await render();
		expect(html).toContain('href="/docs/about"');
		expect(html).toContain('href="https://example.com/"');
	});

	test('leaves the href as written without one', async () => {
		delete process.env.ABSOLUTE_BASE_PATH;
		expect(await render()).toContain('href="/about"');
	});
});
