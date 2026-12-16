import {
	type AfterViewInit,
	ChangeDetectionStrategy,
	Component,
	ElementRef,
	EventEmitter,
	inject,
	Input,
	type OnInit,
	Output,
	PLATFORM_ID,
	Renderer2
} from '@angular/core';
import { isPlatformServer } from '@angular/common';
import { mountScript } from '../../client/scriptLoader';
import { readCspNonce } from '../../utils/cspNonceRef';
import { pageHydrates } from '../../utils/scriptHydrationRef';
import { lazyBootstrap, scriptAttributes } from '../../utils/scriptAttributes';

/* The package's `ScriptProps`, spelled out: this directory is compiled
 * apart from the rest of the package, where `types/` cannot be found. */
type ScriptStrategy = 'afterInteractive' | 'beforeInteractive' | 'lazyOnload';
type CrossOrigin = 'anonymous' | 'use-credentials';

/** A third-party script, with a loading strategy, an identity and events,
 *  as React's `<Script>`:
 *
 *    <absolute-script src="https://widget.example/chat.js" strategy="lazyOnload" (ready)="openChat()" />
 *
 *  Angular's template compiler drops a `<script>` written in a template,
 *  so this is the way to have one in a component. On a page that hydrates
 *  it runs in the browser once the view is ready, once per identity (`id`,
 *  or `src`) across soft navigations, and emits `loaded` (once, when it
 *  loads), `ready` (then, and on every later mount) and `failed`. On a page
 *  that does not hydrate it is sent live. Given the `src` or `id` of a
 *  script in the page's head metadata, it finds that tag and tells about
 *  it. */
@Component({
	changeDetection: ChangeDetectionStrategy.OnPush,
	selector: 'absolute-script',
	standalone: true,
	template: ''
})
export class ScriptComponent implements AfterViewInit, OnInit {
	@Input() async?: boolean;

	@Input() code?: string;

	@Input() crossOrigin?: CrossOrigin;

	@Input() data?: Record<string, string>;

	/* Not `error` or `load`: those are the DOM's own events, and an
	 * output by that name would be confused with them. */
	@Output() readonly failed = new EventEmitter<Event>();

	@Input() id?: string;

	@Input() integrity?: string;

	@Output() readonly loaded = new EventEmitter<Event>();

	@Output() readonly ready = new EventEmitter<void>();

	@Input() referrerPolicy?: ReferrerPolicy;

	@Input() src?: string;

	@Input() strategy?: ScriptStrategy;

	@Input() type?: string;

	private readonly host: ElementRef<HTMLElement> = inject(ElementRef);

	private readonly isServer = isPlatformServer(inject(PLATFORM_ID));

	private readonly renderer = inject(Renderer2);

	ngAfterViewInit() {
		if (this.isServer) return;
		mountScript(
			this.script(),
			{
				onError: (event) => this.failed.emit(event),
				onLoad: (event) => this.loaded.emit(event),
				onReady: () => this.ready.emit()
			},
			readCspNonce()
		);
	}

	/* A page that does not hydrate is sent the script itself, made by hand
	 * inside this component's element. */
	ngOnInit() {
		if (!this.isServer || pageHydrates()) return;
		const props = this.script();
		const attributes = scriptAttributes(props);
		const script: HTMLScriptElement = this.renderer.createElement('script');
		Object.entries(attributes ?? {}).forEach(([name, value]) =>
			this.renderer.setAttribute(script, name, value)
		);
		const nonce = readCspNonce();
		if (nonce !== undefined)
			this.renderer.setAttribute(script, 'nonce', nonce);
		const text =
			attributes === undefined
				? lazyBootstrap(props)
				: (props.code ?? '');
		if (text !== '')
			this.renderer.appendChild(script, this.renderer.createText(text));
		this.renderer.appendChild(this.host.nativeElement, script);
	}

	private script() {
		return {
			async: this.async,
			code: this.code,
			crossOrigin: this.crossOrigin,
			data: this.data,
			id: this.id,
			integrity: this.integrity,
			referrerPolicy: this.referrerPolicy,
			src: this.src,
			strategy: this.strategy,
			type: this.type
		};
	}
}
