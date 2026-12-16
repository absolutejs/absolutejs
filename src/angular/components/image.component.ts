import { Component, computed, input, signal } from '@angular/core';
import { NgStyle } from '@angular/common';
import {
	DEFAULT_QUALITY,
	blurPlaceholderFor,
	buildOptimizedUrl,
	generateBlurSvg,
	generateSrcSet,
	servedAsIs
} from '../../utils/imageProcessing';

/** Resolve the blur background CSS value from placeholder config */
const resolveBlurBg = (
	placeholderValue: string,
	blurDataUrl: string | undefined,
	src: string | undefined
) => {
	if (
		typeof placeholderValue === 'string' &&
		placeholderValue !== 'blur' &&
		placeholderValue.startsWith('data:')
	) {
		return generateBlurSvg(placeholderValue);
	}

	if (blurDataUrl) return generateBlurSvg(blurDataUrl);

	/* The generated placeholder for a build-time image. Without this,
	 * `placeholder="blur"` on its own resolved to nothing and the input
	 * silently did nothing. */
	const generated = blurPlaceholderFor(src);

	return generated === undefined ? undefined : generateBlurSvg(generated);
};

@Component({
	imports: [NgStyle],
	selector: 'abs-image',
	standalone: true,
	template: `
		@if (fill()) {
			<span
				style="position:relative;overflow:hidden;display:block;width:100%;height:100%"
			>
				<img
					[alt]="alt()"
					[src]="resolvedSrc()"
					[attr.srcset]="resolvedSrcSet()"
					[attr.sizes]="resolvedSizes()"
					[loading]="resolvedLoading()"
					[class]="className()"
					[ngStyle]="imgStyle()"
					[attr.crossorigin]="resolvedCrossOrigin()"
					[attr.referrerpolicy]="resolvedReferrerPolicy()"
					[attr.fetchpriority]="resolvedFetchPriority()"
					decoding="async"
					(load)="handleLoad($event)"
					(error)="handleError($event)"
				/>
			</span>
		} @else {
			<img
				[alt]="alt()"
				[src]="resolvedSrc()"
				[attr.srcset]="resolvedSrcSet()"
				[attr.sizes]="resolvedSizes()"
				[width]="width()"
				[height]="height()"
				[loading]="resolvedLoading()"
				[class]="className()"
				[ngStyle]="imgStyle()"
				[attr.crossorigin]="resolvedCrossOrigin()"
				[attr.referrerpolicy]="resolvedReferrerPolicy()"
				[attr.fetchpriority]="resolvedFetchPriority()"
				decoding="async"
				(load)="handleLoad($event)"
				(error)="handleError($event)"
			/>
		}
	`
})
export class ImageComponent {
	// ── Inputs ──────────────────────────────────────────────────
	readonly alt = input.required<string>();
	readonly blurDataURL = input<string>();
	readonly className = input<string>();
	readonly crossOrigin = input<'anonymous' | 'use-credentials' | ''>();
	readonly fetchPriority = input<'high' | 'low' | 'auto'>();
	readonly fill = input(false);
	readonly height = input<number>();
	readonly loader =
		input<
			(params: { src: string; width: number; quality: number }) => string
		>();
	readonly loading = input<'lazy' | 'eager'>('lazy');
	readonly onError = input<(event: Event) => void>();
	readonly onLoad = input<(event: Event) => void>();
	readonly overrideSrc = input<string>();
	readonly placeholder = input<'blur' | 'empty' | string>('empty');
	readonly priority = input(false);
	readonly quality = input(DEFAULT_QUALITY);
	readonly referrerPolicy = input<string>();
	readonly sizes = input<string>();
	readonly src = input.required<string>();
	readonly style = input<Record<string, string | number>>();
	readonly unoptimized = input(false);
	readonly width = input<number>();

	// ── Internal state ──────────────────────────────────────────
	private readonly blurRemoved = signal(false);

	// ── Computed ────────────────────────────────────────────────
	readonly resolvedSrc = computed(() => {
		const override = this.overrideSrc();

		if (override) return override;

		if (servedAsIs(this.src(), this.unoptimized())) return this.src();

		const loaderFn = this.loader();

		if (loaderFn)
			return loaderFn({
				quality: this.quality(),
				src: this.src(),
				width: this.width() ?? 0
			});

		const currentWidth = this.width();

		if (!currentWidth)
			return buildOptimizedUrl(this.src(), 0, this.quality());

		return buildOptimizedUrl(this.src(), currentWidth, this.quality());
	});

	readonly srcSet = computed(() =>
		servedAsIs(this.src(), this.unoptimized())
			? null
			: (generateSrcSet(
					this.src(),
					this.width(),
					this.sizes(),
					{ quality: this.quality() },
					this.loader() ?? undefined
				) ?? null)
	);

	readonly resolvedSrcSet = computed(() => this.srcSet() ?? null);

	readonly resolvedSizes = computed(
		() => this.sizes() ?? (this.fill() ? '100vw' : null)
	);

	readonly resolvedCrossOrigin = computed(() => this.crossOrigin() ?? null);

	readonly resolvedReferrerPolicy = computed(
		() => this.referrerPolicy() ?? null
	);

	readonly resolvedLoading = computed(() =>
		this.priority() ? ('eager' as const) : this.loading()
	);

	readonly resolvedFetchPriority = computed(() =>
		this.priority() ? 'high' : (this.fetchPriority() ?? null)
	);

	readonly imgStyle = computed(() => {
		const base: Record<string, string | number> = {
			...(this.style() ?? {}),
			color: 'transparent'
		};

		const hasBlur =
			!this.blurRemoved() &&
			(this.placeholder() === 'blur' ||
				(typeof this.placeholder() === 'string' &&
					this.placeholder() !== 'empty' &&
					(this.placeholder() ?? '').startsWith('data:')));

		const blurValue = hasBlur
			? resolveBlurBg(this.placeholder(), this.blurDataURL(), this.src())
			: undefined;

		if (blurValue) {
			base['background-image'] = blurValue;
			base['background-position'] = 'center';
			base['background-repeat'] = 'no-repeat';
			base['background-size'] = 'cover';
		}

		if (this.fill()) {
			base.height = '100%';
			base.inset = '0';
			base['object-fit'] = 'cover';
			base.position = 'absolute';
			base.width = '100%';
		}

		return base;
	});

	// ── Event handlers ──────────────────────────────────────────
	handleLoad(event: Event) {
		this.blurRemoved.set(true);

		const callback = this.onLoad();

		if (callback) callback(event);
	}

	handleError(event: Event) {
		const callback = this.onError();

		if (callback) callback(event);
	}
}
