import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash, createPublicKey, X509Certificate } from 'node:crypto';
import type { MobileConfig, MobilePlatform } from '../../types/build';
import { isInsideDirectory } from '../utils/isInsideDirectory';

export type NormalizedAbsoluteMobileConfig = {
	appId: string;
	appName: string;
	branding?: {
		android: {
			backgroundImage?: string;
			backgroundColor: string;
			foreground?: string;
			monochrome?: string;
		};
		icon: string;
		ios: { darkIcon?: string; tintedIcon?: string };
		splash: {
			backgroundColor: string;
			darkBackgroundColor: string;
			darkImage?: string;
			image?: string;
			logoScale: number;
		};
	};
	androidCertificateFingerprints: string[];
	appleAppIdPrefix?: string;
	bundleDirectory: string;
	compatibilityStore?: { modulePath: string; prefix?: string };
	deepLinkHosts: string[];
	deepLinkScheme?: string;
	engine: 'capacitor' | 'expo';
	entry: string;
	expoNativeRoutes: Record<string, string>;
	expoSdkVersion?: 57;
	iosVersion?: string;
	nativeProjectDirectory: string;
	observability?: {
		endpoint: string;
		environment?: string;
		project: string;
		sampleRate: number;
	};
	platforms: MobilePlatform[];
	productionOrigin: string;
	pushAndroidGoogleServicesFile: string;
	releaseCertification: {
		channels: Record<
			string,
			{
				android?: 'installed';
				ios?: 'device' | 'simulator' | 'store';
			}
		>;
		googlePlayTracks: Record<string, 'installed'>;
	};
	updates?: {
		bootTimeoutMs: number;
		channel: string;
		manifestUrl: string;
		publicKeys: Record<string, string>;
		expoCodeSigning?: {
			algorithm: 'rsa-v1_5-sha256';
			certificatePem: string;
			certificateSha256: string;
			keyId: string;
		};
	};
	updateServer?: {
		autoMount: boolean;
		health?: {
			failureRate: number;
			minimumReports: number;
			secretEnv: string;
		};
		rollout?: {
			automatic: boolean;
			stages: {
				maximumFailureRate: number;
				minimumReports: number;
				observationMs: number;
				rollout: number;
			}[];
		};
		expoCodeSigningKeys: Record<
			string,
			{
				certificatePem: string;
				privateKeyEnv: string;
			}
		>;
		registryModule: string;
	};
};

const APP_ID_PATTERN = /^[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)+$/;
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*$/;
const APPLE_APP_ID_PREFIX_PATTERN = /^[A-Z0-9]{10}$/;
const CERTIFICATE_FINGERPRINT_PATTERN = /^[0-9A-F]{64}$/;
const UPDATE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const RELEASE_TARGET_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const UPDATE_PUBLIC_KEY_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u;
const ENVIRONMENT_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const COLOR_PATTERN = /^#[0-9A-F]{6}$/u;
const DEFAULT_UPDATE_BOOT_TIMEOUT_MS = 20_000;
const DEFAULT_UPDATE_HEALTH_FAILURE_RATE = 0.2;
const DEFAULT_UPDATE_HEALTH_MINIMUM_REPORTS = 20;
const DEFAULT_UPDATE_ROLLOUT_FAILURE_RATE = 0.05;
const DEFAULT_UPDATE_ROLLOUT_OBSERVATION_MINUTES = 60;
const MINUTE_MS = 60 * 1000;
const DEFAULT_UPDATE_ROLLOUT_STAGES: readonly {
	maximumFailureRate?: number;
	minimumReports?: number;
	observationMinutes?: number;
	rollout: number;
}[] = [
	{ minimumReports: 20, observationMinutes: 60, rollout: 0.05 },
	{ minimumReports: 100, observationMinutes: 360, rollout: 0.25 },
	{ minimumReports: 100, observationMinutes: 0, rollout: 1 }
] as const;
const MINIMUM_UPDATE_BOOT_TIMEOUT_MS = 5_000;
const MAXIMUM_UPDATE_BOOT_TIMEOUT_MS = 120_000;
const HOSTNAME_PATTERN =
	/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/;
const EXPO_RESERVED_ROUTE_PREFIXES = new Set([
	'_expo',
	'_flight',
	'_sitemap',
	'assets',
	'expo-dev-plugins',
	'inspector',
	'manifest',
	'public'
]);

const resolveProjectPath = (
	projectRoot: string,
	value: string,
	field: string
) => {
	const root = resolve(projectRoot);
	const path = resolve(root, value);
	if (!isInsideDirectory(root, path)) {
		throw new TypeError(`${field} must remain inside the project root.`);
	}

	return path;
};

const normalizeBrandingColor = (
	value: string | undefined,
	fallback: string,
	field: string
) => {
	const normalized = (value ?? fallback).trim().toUpperCase();
	if (!COLOR_PATTERN.test(normalized))
		throw new TypeError(`${field} must use #RRGGBB hexadecimal notation.`);

	return normalized;
};

const normalizeBrandingPath = (
	projectRoot: string,
	value: string,
	field: string
) => {
	const path = resolveProjectPath(
		projectRoot,
		requireText(value, field),
		field
	);
	if (!path.toLowerCase().endsWith('.png'))
		throw new TypeError(`${field} must reference a PNG file.`);

	return path;
};

const normalizeBranding = (
	config: MobileConfig,
	projectRoot: string
): NormalizedAbsoluteMobileConfig['branding'] => {
	const { branding } = config;
	if (!branding) return undefined;
	const darkIcon = branding.ios?.darkIcon
		? normalizeBrandingPath(
				projectRoot,
				branding.ios.darkIcon,
				'mobile.branding.ios.darkIcon'
			)
		: undefined;
	const tintedIcon = branding.ios?.tintedIcon
		? normalizeBrandingPath(
				projectRoot,
				branding.ios.tintedIcon,
				'mobile.branding.ios.tintedIcon'
			)
		: undefined;
	const logoScale = branding.splash?.logoScale ?? 0.2;
	if (!Number.isFinite(logoScale) || logoScale < 0.1 || logoScale > 0.4)
		throw new TypeError(
			'mobile.branding.splash.logoScale must be between 0.1 and 0.4.'
		);

	return {
		android: {
			backgroundColor: normalizeBrandingColor(
				branding.android?.backgroundColor,
				'#FFFFFF',
				'mobile.branding.android.backgroundColor'
			),
			...(branding.android?.backgroundImage
				? {
						backgroundImage: normalizeBrandingPath(
							projectRoot,
							branding.android.backgroundImage,
							'mobile.branding.android.backgroundImage'
						)
					}
				: {}),
			...(branding.android?.foreground
				? {
						foreground: normalizeBrandingPath(
							projectRoot,
							branding.android.foreground,
							'mobile.branding.android.foreground'
						)
					}
				: {}),
			...(branding.android?.monochrome
				? {
						monochrome: normalizeBrandingPath(
							projectRoot,
							branding.android.monochrome,
							'mobile.branding.android.monochrome'
						)
					}
				: {})
		},
		icon: normalizeBrandingPath(
			projectRoot,
			branding.icon,
			'mobile.branding.icon'
		),
		ios: {
			...(darkIcon ? { darkIcon } : {}),
			...(tintedIcon ? { tintedIcon } : {})
		},
		splash: {
			backgroundColor: normalizeBrandingColor(
				branding.splash?.backgroundColor,
				'#FFFFFF',
				'mobile.branding.splash.backgroundColor'
			),
			darkBackgroundColor: normalizeBrandingColor(
				branding.splash?.darkBackgroundColor,
				'#111111',
				'mobile.branding.splash.darkBackgroundColor'
			),
			...(branding.splash?.darkImage
				? {
						darkImage: normalizeBrandingPath(
							projectRoot,
							branding.splash.darkImage,
							'mobile.branding.splash.darkImage'
						)
					}
				: {}),
			...(branding.splash?.image
				? {
						image: normalizeBrandingPath(
							projectRoot,
							branding.splash.image,
							'mobile.branding.splash.image'
						)
					}
				: {}),
			logoScale
		}
	};
};

const requireText = (value: string, field: string) => {
	const normalized = value.trim();
	if (!normalized) throw new TypeError(`${field} must not be empty.`);

	return normalized;
};

const normalizeEntry = (entry: string | undefined) => {
	const normalized = requireText(entry ?? '/', 'mobile.entry');
	if (!normalized.startsWith('/') || normalized.startsWith('//')) {
		throw new TypeError(
			'mobile.entry must be an absolute application path.'
		);
	}

	return normalized;
};

const normalizeProductionOrigin = (value: string) => {
	const parsed = new URL(
		requireText(value, 'mobile.server.productionOrigin')
	);
	const isLoopbackHttp =
		parsed.protocol === 'http:' &&
		(parsed.hostname === 'localhost' ||
			parsed.hostname === '127.0.0.1' ||
			parsed.hostname === '[::1]');
	if (parsed.protocol !== 'https:' && !isLoopbackHttp) {
		throw new TypeError(
			'mobile.server.productionOrigin must use HTTPS, except for a loopback development origin.'
		);
	}
	if (
		parsed.username ||
		parsed.password ||
		parsed.pathname !== '/' ||
		parsed.search ||
		parsed.hash
	) {
		throw new TypeError(
			'mobile.server.productionOrigin must be an origin without credentials, path, query, or hash.'
		);
	}

	return parsed.origin;
};

const normalizePlatforms = (
	platforms: readonly MobilePlatform[] | undefined
) => {
	const normalized: MobilePlatform[] = [
		...new Set<MobilePlatform>(platforms ?? ['ios', 'android'])
	];
	if (normalized.length === 0) {
		throw new TypeError(
			'mobile.platforms must contain at least one platform.'
		);
	}

	return normalized;
};

const normalizeAndroidCertificationPolicy = (
	value: false | 'installed' | undefined
) => {
	if (value === false || value === undefined) return undefined;
	if (value !== 'installed')
		throw new TypeError(
			'mobile.release.certification channel Android policy must be installed or false.'
		);

	return value;
};

const normalizeIosCertificationPolicy = (
	value: false | 'device' | 'simulator' | 'store' | undefined
) => {
	if (value === false || value === undefined) return undefined;
	if (!['simulator', 'device', 'store'].includes(value))
		throw new TypeError(
			'mobile.release.certification channel iOS policy must be simulator, device, store, or false.'
		);

	return value;
};

const normalizeReleaseCertification = (
	config: MobileConfig
): NormalizedAbsoluteMobileConfig['releaseCertification'] => {
	const configured = config.release?.certification;
	if (configured === false) return { channels: {}, googlePlayTracks: {} };
	const channels: NormalizedAbsoluteMobileConfig['releaseCertification']['channels'] =
		{
			production: { android: 'installed', ios: 'store' }
		};
	const googlePlayTracks: NormalizedAbsoluteMobileConfig['releaseCertification']['googlePlayTracks'] =
		{
			production: 'installed'
		};
	for (const [name, policy] of Object.entries(configured?.channels ?? {})) {
		if (!RELEASE_TARGET_PATTERN.test(name))
			throw new TypeError(
				'mobile.release.certification.channels contains an invalid channel.'
			);
		const normalized: (typeof channels)[string] = {};
		const android = normalizeAndroidCertificationPolicy(policy.android);
		const ios = normalizeIosCertificationPolicy(policy.ios);
		if (android) normalized.android = android;
		if (ios) normalized.ios = ios;
		channels[name] = normalized;
	}
	for (const [name, requirement] of Object.entries(
		configured?.googlePlayTracks ?? {}
	)) {
		if (!RELEASE_TARGET_PATTERN.test(name))
			throw new TypeError(
				'mobile.release.certification.googlePlayTracks contains an invalid track.'
			);
		if (requirement === false) delete googlePlayTracks[name];
		else if (requirement === 'installed')
			googlePlayTracks[name] = requirement;
		else
			throw new TypeError(
				'mobile.release.certification Google Play policy must be installed or false.'
			);
	}

	return {
		channels: Object.fromEntries(
			Object.entries(channels).sort(([left], [right]) =>
				left.localeCompare(right)
			)
		),
		googlePlayTracks: Object.fromEntries(
			Object.entries(googlePlayTracks).sort(([left], [right]) =>
				left.localeCompare(right)
			)
		)
	};
};

const normalizeHosts = (
	hosts: readonly string[] | undefined,
	productionOrigin: string
) => {
	const normalizeHostname = (host: string) => {
		const value = requireText(host, 'mobile.deepLinks.hosts').toLowerCase();
		if (!HOSTNAME_PATTERN.test(value)) {
			throw new TypeError(
				'mobile.deepLinks.hosts entries must be valid hostnames without ports, wildcards, or paths.'
			);
		}

		return value;
	};
	const productionHostname = new URL(productionOrigin).hostname;
	// IPv6 loopback is valid for a local backend preview but cannot be an
	// Android App Link or Apple Universal Link hostname.
	const normalized = new Set<string>(
		productionHostname === '[::1]'
			? []
			: [normalizeHostname(productionHostname)]
	);
	for (const host of hosts ?? []) {
		normalized.add(normalizeHostname(host));
	}

	return [...normalized].sort();
};

const normalizeAppleAppIdPrefix = (value: string | undefined) => {
	if (value === undefined) return undefined;
	const normalized = requireText(
		value,
		'mobile.deepLinks.apple.appIdPrefix'
	).toUpperCase();
	if (!APPLE_APP_ID_PREFIX_PATTERN.test(normalized)) {
		throw new TypeError(
			'mobile.deepLinks.apple.appIdPrefix must contain ten letters or digits.'
		);
	}

	return normalized;
};

const normalizeIosVersion = (value: string | undefined) => {
	if (value === undefined) return undefined;
	const normalized = requireText(value, 'mobile.ios.version');
	if (!/^\d+(?:\.\d+){0,2}$/u.test(normalized)) {
		throw new TypeError(
			'mobile.ios.version must contain one to three dot-separated integer components, for example 1.4.0.'
		);
	}

	return normalized;
};

const normalizeObservability = (
	config: MobileConfig,
	productionOrigin: string
): NormalizedAbsoluteMobileConfig['observability'] => {
	if (!config.observability) return undefined;
	const project = requireText(
		config.observability.project,
		'mobile.observability.project'
	);
	if (project.length > 255)
		throw new TypeError(
			'mobile.observability.project must not exceed 255 characters.'
		);
	const environment = config.observability.environment?.trim();
	if (environment !== undefined && (!environment || environment.length > 64))
		throw new TypeError(
			'mobile.observability.environment must contain 1 through 64 characters.'
		);
	const sampleRate = config.observability.sampleRate ?? 1;
	if (!Number.isFinite(sampleRate) || sampleRate < 0 || sampleRate > 1)
		throw new TypeError(
			'mobile.observability.sampleRate must be between 0 and 1.'
		);
	const route = config.observability.route ?? '/api/observability/errors';
	if (!route.startsWith('/') || route.startsWith('//'))
		throw new TypeError(
			'mobile.observability.route must be a root-relative trusted-server path.'
		);
	const endpoint = new URL(route, `${productionOrigin}/`);
	if (
		endpoint.origin !== productionOrigin ||
		endpoint.username ||
		endpoint.password ||
		endpoint.hash ||
		endpoint.search
	)
		throw new TypeError(
			'mobile.observability.route must remain on productionOrigin and cannot contain credentials, a query, or a fragment.'
		);

	return {
		endpoint: endpoint.href,
		...(environment ? { environment } : {}),
		project,
		sampleRate
	};
};

const normalizeCertificateFingerprints = (
	values: readonly string[] | undefined
) =>
	[
		...new Set(
			(values ?? [])
				.map((value) =>
					requireText(
						value,
						'mobile.deepLinks.android.sha256CertificateFingerprints'
					)
						.replaceAll(':', '')
						.toUpperCase()
				)
				.map((value) => {
					if (!CERTIFICATE_FINGERPRINT_PATTERN.test(value)) {
						throw new TypeError(
							'mobile.deepLinks.android.sha256CertificateFingerprints entries must be SHA-256 certificate fingerprints.'
						);
					}

					return value.match(/.{2}/g)?.join(':') ?? value;
				})
		)
	].sort();

const readExpoCodeSigningCertificate = (certificatePath: string) => {
	try {
		const certificateSource = readFileSync(certificatePath, 'utf8');
		const certificatePem = certificateSource.endsWith('\n')
			? certificateSource
			: `${certificateSource}\n`;

		return {
			certificate: new X509Certificate(certificatePem),
			certificatePem
		};
	} catch (error) {
		throw new TypeError(
			'mobile.updates.expoCodeSigning.certificatePath must reference a readable PEM X.509 certificate.',
			{ cause: error }
		);
	}
};

const normalizeUpdates = (
	config: MobileConfig,
	productionOrigin: string,
	projectRoot: string
): NormalizedAbsoluteMobileConfig['updates'] => {
	if (!config.updates) return undefined;
	const bootTimeoutMs =
		config.updates.bootTimeoutMs ?? DEFAULT_UPDATE_BOOT_TIMEOUT_MS;
	if (
		!Number.isSafeInteger(bootTimeoutMs) ||
		bootTimeoutMs < MINIMUM_UPDATE_BOOT_TIMEOUT_MS ||
		bootTimeoutMs > MAXIMUM_UPDATE_BOOT_TIMEOUT_MS
	)
		throw new TypeError(
			'mobile.updates.bootTimeoutMs must be an integer from 5000 through 120000.'
		);
	const channel = requireText(
		config.updates.channel ?? 'production',
		'mobile.updates.channel'
	);
	if (!UPDATE_NAME_PATTERN.test(channel))
		throw new TypeError(
			'mobile.updates.channel contains unsupported characters.'
		);
	const manifestUrl = new URL(
		config.updates.manifestUrl ??
			`/__absolute/mobile/updates/${encodeURIComponent(channel)}/update.json`,
		`${productionOrigin}/`
	);
	const loopback =
		manifestUrl.hostname === 'localhost' ||
		manifestUrl.hostname === '127.0.0.1' ||
		manifestUrl.hostname === '[::1]';
	if (manifestUrl.protocol !== 'https:' && !loopback)
		throw new TypeError(
			'mobile.updates.manifestUrl must use HTTPS outside loopback development.'
		);
	if (manifestUrl.username || manifestUrl.password || manifestUrl.hash)
		throw new TypeError(
			'mobile.updates.manifestUrl cannot contain credentials or a fragment.'
		);
	const entries = Object.entries(config.updates.publicKeys).sort(
		([left], [right]) => left.localeCompare(right)
	);
	if (entries.length === 0)
		throw new TypeError(
			'mobile.updates.publicKeys must contain at least one key.'
		);
	const publicKeys = Object.fromEntries(
		entries.map(([keyId, key]) => {
			if (!UPDATE_NAME_PATTERN.test(keyId))
				throw new TypeError(
					'mobile.updates.publicKeys contains an invalid key ID.'
				);
			const normalized = requireText(
				key,
				`mobile.updates.publicKeys.${keyId}`
			);
			if (!UPDATE_PUBLIC_KEY_PATTERN.test(normalized))
				throw new TypeError(
					`mobile.updates.publicKeys.${keyId} must be base64-encoded ECDSA P-256 SPKI DER.`
				);
			let decoded: Buffer;
			try {
				decoded = Buffer.from(normalized, 'base64');
			} catch {
				throw new TypeError(
					`mobile.updates.publicKeys.${keyId} must be canonical base64.`
				);
			}
			let keyType: string | undefined;
			let namedCurve: string | undefined;
			try {
				const publicKey = createPublicKey({
					format: 'der',
					key: decoded,
					type: 'spki'
				});
				keyType = publicKey.asymmetricKeyType;
				namedCurve = publicKey.asymmetricKeyDetails?.namedCurve;
			} catch {
				keyType = undefined;
			}
			if (
				decoded.toString('base64') !== normalized ||
				keyType !== 'ec' ||
				namedCurve !== 'prime256v1'
			)
				throw new TypeError(
					`mobile.updates.publicKeys.${keyId} is not an ECDSA P-256 SPKI public key.`
				);

			return [keyId, normalized];
		})
	);
	let expoCodeSigning:
		| NonNullable<
				NormalizedAbsoluteMobileConfig['updates']
		  >['expoCodeSigning']
		| undefined;
	if (config.updates.expoCodeSigning) {
		if ((config.engine ?? 'capacitor') !== 'expo')
			throw new TypeError(
				'mobile.updates.expoCodeSigning is available only with mobile.engine: expo.'
			);
		const keyId = requireText(
			config.updates.expoCodeSigning.keyId ?? 'main',
			'mobile.updates.expoCodeSigning.keyId'
		);
		if (!UPDATE_NAME_PATTERN.test(keyId))
			throw new TypeError(
				'mobile.updates.expoCodeSigning.keyId contains unsupported characters.'
			);
		const certificatePath = resolveProjectPath(
			projectRoot,
			requireText(
				config.updates.expoCodeSigning.certificatePath,
				'mobile.updates.expoCodeSigning.certificatePath'
			),
			'mobile.updates.expoCodeSigning.certificatePath'
		);
		const { certificate, certificatePem } =
			readExpoCodeSigningCertificate(certificatePath);
		if (
			certificate.publicKey.asymmetricKeyType !== 'rsa' ||
			certificate.issuer !== certificate.subject ||
			!certificate.verify(certificate.publicKey)
		)
			throw new TypeError(
				'mobile.updates.expoCodeSigning certificate must be a self-signed RSA root.'
			);
		const now = Date.now();
		if (
			now < Date.parse(certificate.validFrom) ||
			now > Date.parse(certificate.validTo)
		)
			throw new TypeError(
				'mobile.updates.expoCodeSigning certificate is not currently valid.'
			);
		expoCodeSigning = {
			algorithm: 'rsa-v1_5-sha256',
			certificatePem,
			certificateSha256: createHash('sha256')
				.update(certificate.raw)
				.digest('hex'),
			keyId
		};
	}

	return {
		bootTimeoutMs,
		channel,
		manifestUrl: manifestUrl.href,
		publicKeys,
		...(expoCodeSigning ? { expoCodeSigning } : {})
	};
};

const normalizeUpdateServer = (
	config: MobileConfig,
	productionOrigin: string,
	projectRoot: string,
	updates: NormalizedAbsoluteMobileConfig['updates']
): NormalizedAbsoluteMobileConfig['updateServer'] => {
	if (!updates || !config.updates) return undefined;
	const registryModule = requireText(
		config.updates.server?.registry ?? 'mobile.update.ts',
		'mobile.updates.server.registry'
	);
	resolveProjectPath(
		projectRoot,
		registryModule,
		'mobile.updates.server.registry'
	);
	const expoPrivateKeyEnv = requireText(
		config.updates.server?.expoPrivateKeyEnv ??
			'ABSOLUTE_EXPO_UPDATE_PRIVATE_KEY',
		'mobile.updates.server.expoPrivateKeyEnv'
	);
	if (!ENVIRONMENT_NAME_PATTERN.test(expoPrivateKeyEnv))
		throw new TypeError(
			'mobile.updates.server.expoPrivateKeyEnv must be a valid environment variable name.'
		);
	const autoMount = config.updates.server?.autoMount ?? true;
	const configuredHealth = config.updates.server?.health;
	let health: NonNullable<
		NormalizedAbsoluteMobileConfig['updateServer']
	>['health'];
	if (configuredHealth !== false) {
		const failureRate =
			configuredHealth?.failureRate ?? DEFAULT_UPDATE_HEALTH_FAILURE_RATE;
		const minimumReports =
			configuredHealth?.minimumReports ??
			DEFAULT_UPDATE_HEALTH_MINIMUM_REPORTS;
		const secretEnv = requireText(
			configuredHealth?.secretEnv ??
				'ABSOLUTE_MOBILE_UPDATE_HEALTH_SECRET',
			'mobile.updates.server.health.secretEnv'
		);
		if (
			!Number.isFinite(failureRate) ||
			failureRate <= 0 ||
			failureRate > 1
		)
			throw new TypeError(
				'mobile.updates.server.health.failureRate must be greater than 0 and at most 1.'
			);
		if (!Number.isSafeInteger(minimumReports) || minimumReports < 1)
			throw new TypeError(
				'mobile.updates.server.health.minimumReports must be a positive integer.'
			);
		if (!ENVIRONMENT_NAME_PATTERN.test(secretEnv))
			throw new TypeError(
				'mobile.updates.server.health.secretEnv must be a valid environment variable name.'
			);
		health = { failureRate, minimumReports, secretEnv };
	}
	const configuredRollout = config.updates.server?.rollout;
	let rollout: NonNullable<
		NormalizedAbsoluteMobileConfig['updateServer']
	>['rollout'];
	if (configuredRollout !== undefined && configuredRollout !== false) {
		if (!health)
			throw new TypeError(
				'mobile.updates.server.rollout requires fleet health to be enabled.'
			);
		if (
			configuredRollout.automatic !== undefined &&
			typeof configuredRollout.automatic !== 'boolean'
		)
			throw new TypeError(
				'mobile.updates.server.rollout.automatic must be boolean.'
			);
		const configuredStages =
			configuredRollout.stages ?? DEFAULT_UPDATE_ROLLOUT_STAGES;
		const stages = configuredStages.map((stage, index) => {
			const previousStage = configuredStages[index - 1];
			const maximumFailureRate =
				stage.maximumFailureRate ?? DEFAULT_UPDATE_ROLLOUT_FAILURE_RATE;
			const minimumReports =
				stage.minimumReports ?? DEFAULT_UPDATE_HEALTH_MINIMUM_REPORTS;
			const observationMinutes =
				stage.observationMinutes ??
				DEFAULT_UPDATE_ROLLOUT_OBSERVATION_MINUTES;
			const observationMs = observationMinutes * MINUTE_MS;
			if (
				!Number.isFinite(stage.rollout) ||
				stage.rollout <= 0 ||
				stage.rollout > 1 ||
				(previousStage !== undefined &&
					stage.rollout <= previousStage.rollout)
			)
				throw new TypeError(
					'mobile.updates.server.rollout stages must be strictly increasing fractions greater than 0 and at most 1.'
				);
			if (
				!Number.isFinite(maximumFailureRate) ||
				maximumFailureRate < 0 ||
				maximumFailureRate >= health.failureRate
			)
				throw new TypeError(
					'mobile.updates.server.rollout maximumFailureRate must be non-negative and lower than the fleet-health pause rate.'
				);
			if (
				!Number.isSafeInteger(minimumReports) ||
				minimumReports < health.minimumReports
			)
				throw new TypeError(
					'mobile.updates.server.rollout minimumReports must be an integer at least as large as the fleet-health minimumReports.'
				);
			if (
				!Number.isFinite(observationMinutes) ||
				observationMinutes < 0 ||
				!Number.isSafeInteger(observationMs)
			)
				throw new TypeError(
					'mobile.updates.server.rollout observationMinutes must produce a non-negative whole number of milliseconds.'
				);

			return {
				maximumFailureRate,
				minimumReports,
				observationMs,
				rollout: stage.rollout
			};
		});
		if (stages.length === 0 || stages.at(-1)?.rollout !== 1)
			throw new TypeError(
				'mobile.updates.server.rollout stages must end at rollout 1.'
			);
		rollout = {
			automatic: configuredRollout.automatic ?? false,
			stages
		};
	}
	if (autoMount) {
		const manifest = new URL(updates.manifestUrl);
		if (manifest.origin !== productionOrigin)
			throw new TypeError(
				'mobile.updates.manifestUrl must use mobile.server.productionOrigin while mobile.updates.server.autoMount is enabled.'
			);
		if (!manifest.pathname.endsWith('/update.json'))
			throw new TypeError(
				'mobile.updates.manifestUrl must end in /update.json while mobile.updates.server.autoMount is enabled.'
			);
	}

	const expoCodeSigningKeys: NonNullable<
		NormalizedAbsoluteMobileConfig['updateServer']
	>['expoCodeSigningKeys'] = {};
	if (updates.expoCodeSigning)
		expoCodeSigningKeys[updates.expoCodeSigning.keyId] = {
			certificatePem: updates.expoCodeSigning.certificatePem,
			privateKeyEnv: expoPrivateKeyEnv
		};
	for (const [keyId, key] of Object.entries(
		config.updates.server?.expoCodeSigningKeys ?? {}
	).sort(([left], [right]) => left.localeCompare(right))) {
		if (!updates.expoCodeSigning)
			throw new TypeError(
				'mobile.updates.server.expoCodeSigningKeys requires the Expo engine and expoCodeSigning.'
			);
		if (!UPDATE_NAME_PATTERN.test(keyId))
			throw new TypeError(
				'mobile.updates.server.expoCodeSigningKeys contains an invalid key ID.'
			);
		if (expoCodeSigningKeys[keyId])
			throw new TypeError(
				`mobile.updates.server.expoCodeSigningKeys.${keyId} duplicates the active Expo key.`
			);
		const privateKeyEnv = requireText(
			key.privateKeyEnv,
			`mobile.updates.server.expoCodeSigningKeys.${keyId}.privateKeyEnv`
		);
		if (!ENVIRONMENT_NAME_PATTERN.test(privateKeyEnv))
			throw new TypeError(
				`mobile.updates.server.expoCodeSigningKeys.${keyId}.privateKeyEnv must be a valid environment variable name.`
			);
		const certificatePath = resolveProjectPath(
			projectRoot,
			requireText(
				key.certificatePath,
				`mobile.updates.server.expoCodeSigningKeys.${keyId}.certificatePath`
			),
			`mobile.updates.server.expoCodeSigningKeys.${keyId}.certificatePath`
		);
		const { certificate, certificatePem } =
			readExpoCodeSigningCertificate(certificatePath);
		if (
			certificate.publicKey.asymmetricKeyType !== 'rsa' ||
			certificate.issuer !== certificate.subject ||
			!certificate.verify(certificate.publicKey)
		)
			throw new TypeError(
				`mobile.updates.server.expoCodeSigningKeys.${keyId} certificate must be a self-signed RSA root.`
			);
		const now = Date.now();
		if (
			now < Date.parse(certificate.validFrom) ||
			now > Date.parse(certificate.validTo)
		)
			throw new TypeError(
				`mobile.updates.server.expoCodeSigningKeys.${keyId} certificate is not currently valid.`
			);
		expoCodeSigningKeys[keyId] = { certificatePem, privateKeyEnv };
	}

	return {
		autoMount,
		expoCodeSigningKeys,
		...(health ? { health } : {}),
		...(rollout ? { rollout } : {}),
		registryModule
	};
};

const validateExpoNativeRouteSegment = (
	path: string,
	segment: string,
	index: number,
	count: number,
	parameters: Set<string>
) => {
	if (segment === '*' && (index !== count - 1 || count === 1)) {
		throw new TypeError(
			`mobile.routes.native route ${path} must use * once, as the final segment after a static or parameterized prefix.`
		);
	}
	if (segment === '*') return;
	if (
		!segment.startsWith(':') &&
		(segment.includes('*') || segment.includes(':'))
	) {
		throw new TypeError(
			`mobile.routes.native route ${path} contains invalid segment ${segment}.`
		);
	}
	if (!segment.startsWith(':')) return;
	const name = segment.slice(1);
	if (!/^[A-Za-z][A-Za-z0-9_]*$/u.test(name)) {
		throw new TypeError(
			`mobile.routes.native route ${path} has invalid parameter ${segment}.`
		);
	}
	if (parameters.has(name)) {
		throw new TypeError(
			`mobile.routes.native route ${path} repeats parameter ${segment}.`
		);
	}
	parameters.add(name);
};

const normalizeExpoNativeRoutes = (
	config: MobileConfig,
	projectRoot: string
) => {
	if (config.engine !== 'expo') return {};
	const routes = config.routes?.native ?? {};
	const normalized: Record<string, string> = {};
	const ownership = new Map<string, string>();
	for (const [route, module] of Object.entries(routes)) {
		const path = normalizeEntry(route);
		if (
			path.includes('?') ||
			path.includes('#') ||
			(path !== '/' && path.endsWith('/'))
		) {
			throw new TypeError(
				`mobile.routes.native route ${path} must be a canonical path without a query, fragment, or trailing slash.`
			);
		}
		if (path === '/__absolute/native') {
			throw new TypeError(
				'mobile.routes.native reserves /__absolute/native for the Expo diagnostic screen.'
			);
		}
		const segments = path.split('/').filter(Boolean);
		if (segments[0] && EXPO_RESERVED_ROUTE_PREFIXES.has(segments[0])) {
			throw new TypeError(
				`mobile.routes.native route ${path} conflicts with an Expo Router or Metro reserved path.`
			);
		}
		const parameters = new Set<string>();
		segments.forEach((segment, index) =>
			validateExpoNativeRouteSegment(
				path,
				segment,
				index,
				segments.length,
				parameters
			)
		);
		const signature = segments
			.map((segment) => (segment.startsWith(':') ? ':' : segment))
			.join('/');
		const existing = ownership.get(signature);
		if (existing) {
			throw new TypeError(
				`mobile.routes.native routes ${existing} and ${path} claim the same Expo route pattern.`
			);
		}
		ownership.set(signature, path);
		normalized[path] = resolveProjectPath(
			projectRoot,
			requireText(module, `mobile.routes.native[${path}]`),
			`mobile.routes.native[${path}]`
		);
	}

	return Object.fromEntries(
		Object.entries(normalized).sort(([left], [right]) =>
			left.localeCompare(right)
		)
	);
};

/** Whether the project asked for verified HTTPS deep links. A custom `scheme`
 * alone needs no association files. */
export const configuresAbsoluteMobileDeepLinks = ({
	deepLinks
}: Pick<MobileConfig, 'deepLinks'>) =>
	(deepLinks?.hosts?.length ?? 0) > 0 ||
	deepLinks?.android !== undefined ||
	deepLinks?.apple !== undefined;

export const normalizeAbsoluteMobileConfig = (
	config: MobileConfig,
	projectRoot: string
): NormalizedAbsoluteMobileConfig => {
	const appId = requireText(config.appId, 'mobile.appId');
	if (!APP_ID_PATTERN.test(appId)) {
		throw new TypeError(
			'mobile.appId must use reverse-domain notation, for example com.example.app.'
		);
	}
	const productionOrigin = normalizeProductionOrigin(
		config.server.productionOrigin
	);
	const deepLinkScheme = (config.deepLinks?.scheme ?? appId)
		.trim()
		.toLowerCase();
	if (deepLinkScheme && !SCHEME_PATTERN.test(deepLinkScheme)) {
		throw new TypeError(
			'mobile.deepLinks.scheme is not a valid URL scheme.'
		);
	}
	const updates = normalizeUpdates(config, productionOrigin, projectRoot);
	const updateServer = normalizeUpdateServer(
		config,
		productionOrigin,
		projectRoot,
		updates
	);
	const observability = normalizeObservability(config, productionOrigin);
	const branding = normalizeBranding(config, projectRoot);

	return {
		androidCertificateFingerprints: normalizeCertificateFingerprints(
			config.deepLinks?.android?.sha256CertificateFingerprints
		),
		appId,
		appleAppIdPrefix: normalizeAppleAppIdPrefix(
			config.deepLinks?.apple?.appIdPrefix
		),
		appName: requireText(config.appName, 'mobile.appName'),
		...(branding ? { branding } : {}),
		bundleDirectory: resolveProjectPath(
			projectRoot,
			config.bundleDirectory ?? '.absolutejs/mobile/web',
			'mobile.bundleDirectory'
		),
		...(config.compatibility
			? {
					compatibilityStore: {
						modulePath: resolveProjectPath(
							projectRoot,
							requireText(
								config.compatibility.store,
								'mobile.compatibility.store'
							),
							'mobile.compatibility.store'
						),
						...(config.compatibility.prefix === undefined
							? {}
							: {
									prefix: requireText(
										config.compatibility.prefix,
										'mobile.compatibility.prefix'
									)
								})
					}
				}
			: {}),
		deepLinkHosts: normalizeHosts(
			config.deepLinks?.hosts,
			productionOrigin
		),
		deepLinkScheme,
		engine: config.engine ?? 'capacitor',
		entry: normalizeEntry(config.entry),
		expoNativeRoutes: normalizeExpoNativeRoutes(config, projectRoot),
		...(config.engine === 'expo'
			? { expoSdkVersion: config.expo?.sdkVersion ?? 57 }
			: {}),
		iosVersion: normalizeIosVersion(config.ios?.version),
		nativeProjectDirectory: resolveProjectPath(
			projectRoot,
			config.nativeProject?.directory ??
				(config.engine === 'expo'
					? '.absolutejs/mobile/expo'
					: 'mobile'),
			'mobile.nativeProject.directory'
		),
		...(observability ? { observability } : {}),
		platforms: normalizePlatforms(config.platforms),
		productionOrigin,
		pushAndroidGoogleServicesFile: resolveProjectPath(
			projectRoot,
			config.pushNotifications?.android?.googleServicesFile ??
				'google-services.json',
			'mobile.pushNotifications.android.googleServicesFile'
		),
		releaseCertification: normalizeReleaseCertification(config),
		...(updates ? { updates } : {}),
		...(updateServer ? { updateServer } : {})
	};
};
