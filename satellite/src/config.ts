import Conf, { Schema } from 'conf'
import type { AppInfo } from './appInfo.js'
import path from 'path'
import os from 'os'
import { customAlphabet } from 'nanoid'
import { SomeConnectionDetails } from './client/socketImplementations.js'
import type { CompanionSatelliteClient, SatelliteSecurityOptions } from './client/client.js'
import { satelliteKeyPairFromSecret, type SatelliteKeyPair } from './client/noiseSession.js'
import { normaliseSatelliteKeyFingerprint } from '@companion-app/satellite-protocol/encryption'
import { assertNever, DEFAULT_TCP_PORT, DEFAULT_WS_PORT } from './lib.js'
import debounceFn from 'debounce-fn'
import { setMaxListeners } from 'events'
import { randomUUID } from 'crypto'

const nanoidHex = customAlphabet('0123456789abcdef')

/**
 * The config store, limited to the typed overloads of `get` and `set`.
 * Conf also accepts any other string as a key with any value, so a typo in a key name would quietly save junk
 */
export type SatelliteConfigInstance = Omit<Conf<SatelliteConfig>, 'get' | 'set'> & {
	get<Key extends keyof SatelliteConfig>(key: Key): SatelliteConfig[Key]
	set<Key extends keyof SatelliteConfig>(key: Key, value: SatelliteConfig[Key]): void
	set(values: Partial<SatelliteConfig>): void
}

export type BitmapCacheSize = 'off' | 'low' | 'medium' | 'high'

/**
 * The number of full size bitmaps to cache for each button of the connected surfaces, for each cache size
 */
const BITMAP_CACHE_BITMAPS_PER_BUTTON: Record<BitmapCacheSize, number> = {
	off: 0,
	low: 4,
	medium: 16,
	high: 64,
}

/** A Companion whose key is pinned */
export interface TrustedServer {
	/** The fingerprint its key must have */
	fingerprint: string
	/** How it was pinned: by the user or an api call, or on the first approved connection */
	source: 'manual' | 'first-use'
	/** When it was pinned, in ms */
	addedAt: number
	/** When an approved encrypted session with it was last established, in ms */
	lastConnectedAt: number | null
}

/** An account which can use the http api, see auth.ts */
export interface AuthAccountConfig {
	username: string
	/** The scrypt hash of the password, see hashPassword */
	passwordHash: string
	role: 'admin' | 'readonly'
}

export interface SatelliteConfig {
	remoteProtocol: 'tcp' | 'ws'
	remoteIp: string
	remotePort: number
	remoteWsAddress: string

	installationName: string

	restEnabled: boolean
	restPort: number
	restAllowAnyHost: boolean
	/** The accounts which can use the http api. While there are none (here or in an auth file), it needs no login */
	authAccounts: AuthAccountConfig[]

	mdnsEnabled: boolean

	bitmapCacheSize: BitmapCacheSize

	/** The secret half of this installation's key pair, which identifies it to Companion. Hex */
	clientSecretKey: string
	/** Never connect to Companion unencrypted */
	encryptionRequired: boolean
	/** Pin Companion's key on the first approved encrypted connection to each server */
	pinServerKeyOnFirstUse: boolean
	/** The Companions whose keys are pinned, by address (see getServerAddressKey) */
	trustedServers: Record<string, TrustedServer>

	surfacePluginsEnabled: Record<string, boolean>

	machineId: string
	detailedUsageEnabled: boolean
	dismissedUpdateVersion: string
	notifiedUpdateVersion: string
}

export const satelliteConfigSchema: Schema<SatelliteConfig> = {
	remoteProtocol: {
		type: 'string',
		enum: ['tcp', 'ws'],
		description: 'Protocol to use for connecting to Companion installation',
		default: 'tcp',
	},
	remoteIp: {
		type: 'string',
		description: 'Address of Companion installation',
		default: '127.0.0.1',
	},
	remotePort: {
		type: 'integer',
		description: 'Port number of Companion installation',
		minimum: 1,
		maximum: 65535,
		default: DEFAULT_TCP_PORT,
	},
	remoteWsAddress: {
		type: 'string',
		description: 'Websocket address of Companion installation',
		default: `ws://127.0.0.1:${DEFAULT_WS_PORT}`,
	},

	installationName: {
		type: 'string',
		description: 'Name for this Satellite installation',
		default: `Satellite ${os.hostname()} (${nanoidHex(8)})`,
	},

	restEnabled: {
		type: 'boolean',
		description: 'Enable HTTP api',
		default: true,
	},
	restPort: {
		type: 'integer',
		description: 'Port number to run HTTP server on',
		minimum: 1,
		maximum: 65535,
		default: 9999,
	},
	restAllowAnyHost: {
		type: 'boolean',
		description:
			'Allow the HTTP api to be used through any hostname, rather than only the IP addresses and names of this machine. Leaving this off protects against DNS rebinding',
		default: false,
	},
	authAccounts: {
		type: 'array',
		items: {
			type: 'object',
			properties: {
				username: { type: 'string', minLength: 1 },
				passwordHash: { type: 'string', minLength: 1 },
				role: { type: 'string', enum: ['admin', 'readonly'] },
			},
			required: ['username', 'passwordHash', 'role'],
		},
		description:
			'The accounts which can use the HTTP api, with scrypt password hashes. While there are none, the api needs no login',
		default: [],
	},
	mdnsEnabled: {
		type: 'boolean',
		description: 'Enable mDNS announcement',
		default: true,
	},

	bitmapCacheSize: {
		type: 'string',
		enum: ['off', 'low', 'medium', 'high'],
		description: 'Size of the cache of button bitmaps, so that Companion only has to send each one once',
		default: 'medium',
	},

	clientSecretKey: {
		type: 'string',
		description: 'The secret key which identifies this installation to Companion. Keep this private',
		default: '',
	},
	encryptionRequired: {
		type: 'boolean',
		description: 'Never connect to Companion unencrypted',
		default: false,
	},
	pinServerKeyOnFirstUse: {
		type: 'boolean',
		description: "Remember Companion's key on the first encrypted connection to it, and refuse any other",
		default: false,
	},
	trustedServers: {
		type: 'object',
		patternProperties: {
			'': {
				type: 'object',
				properties: {
					fingerprint: { type: 'string' },
					source: { type: 'string', enum: ['manual', 'first-use'] },
					addedAt: { type: 'number' },
					lastConnectedAt: { type: ['number', 'null'] },
				},
				required: ['fingerprint', 'source', 'addedAt', 'lastConnectedAt'],
			},
		},
		description: 'The Companions whose keys are pinned, by address',
		default: {},
	},

	surfacePluginsEnabled: {
		type: 'object',
		patternProperties: {
			'': {
				type: 'boolean',
			},
		},
		description: 'Enabled Surface Plugins',
		default: {
			'elgato-stream-deck': true,
			loupedeck: true,
			'idisplay-infinitton': true,
			'mirabox-stream-dock': true,
		},
	},

	machineId: {
		type: 'string',
		description: 'Unique identifier for this installation, used for update checks and usage statistics',
		default: randomUUID(),
	},
	detailedUsageEnabled: {
		type: 'boolean',
		description: 'Enable reporting of detailed usage statistics',
		default: true,
	},
	dismissedUpdateVersion: {
		type: 'string',
		description: 'The available update version whose notice was dismissed by the user',
		default: '',
	},
	notifiedUpdateVersion: {
		type: 'string',
		description: 'The available update version which the desktop app last showed a notification for',
		default: '',
	},
}

/**
 * Fill in any missing fields with their defaults
 * @param defaultOverrides Defaults to use instead of the ones from the schema
 */
export function ensureFieldsPopulated(
	store: SatelliteConfigInstance,
	defaultOverrides: Partial<SatelliteConfig> = {},
): void {
	// Note: This only does something for electron-store, which has no schema. Conf is populated with the schema defaults
	for (const [key, schema] of Object.entries<any>(satelliteConfigSchema)) {
		const typedKey = key as keyof SatelliteConfig
		const defaultValue = defaultOverrides[typedKey] ?? schema.default
		if (store.get(typedKey) === undefined && defaultValue !== undefined) {
			// Ensure values are written to disk
			store.set({ [typedKey]: defaultValue })
		}
	}

	// Translate renamed plugins
	const enabledPlugins = store.get('surfacePluginsEnabled') ?? {}
	const renamedIds: Record<string, string> = {
		'elgato-streamdeck': 'elgato-stream-deck',
		infinitton: 'idisplay-infinitton',
	}
	for (const [oldId, newId] of Object.entries(renamedIds)) {
		if (enabledPlugins[newId] === undefined && enabledPlugins[oldId] !== undefined) {
			store.set('surfacePluginsEnabled', {
				...store.get('surfacePluginsEnabled'),
				[newId]: !!enabledPlugins[oldId],
			})
		}
	}

	// Generate the key pair which identifies this installation, once
	if (!/^[0-9a-f]{64}$/i.test(store.get('clientSecretKey') ?? '')) {
		store.set('clientSecretKey', Buffer.from(satelliteKeyPairFromSecret(undefined).secretKey).toString('hex'))
	}

	// Ensure that the store with the filled in defaults is written to disk
	// eslint-disable-next-line no-self-assign
	store.store = store.store
}

export function openHeadlessConfig(rawConfigPath: string): SatelliteConfigInstance {
	const absoluteConfigPath = path.isAbsolute(rawConfigPath) ? rawConfigPath : path.join(process.cwd(), rawConfigPath)

	const appConfig = new Conf<SatelliteConfig>({
		schema: satelliteConfigSchema,
		configName: path.parse(absoluteConfigPath).name,
		projectName: 'companion-satellite',
		cwd: path.dirname(absoluteConfigPath),
		// The file holds this installation's private key
		configFileMode: 0o600,
	})
	setMaxListeners(0, appConfig.events)

	ensureFieldsPopulated(appConfig)
	return appConfig
}

export function getConnectionDetailsFromConfig(config: SatelliteConfigInstance): SomeConnectionDetails {
	const protocol = config.get('remoteProtocol')
	switch (protocol) {
		case 'tcp':
			return {
				mode: 'tcp',
				host: config.get('remoteIp') || '127.0.0.1',
				port: config.get('remotePort') || DEFAULT_TCP_PORT,
			}
		case 'ws':
			return {
				mode: 'ws',
				url: config.get('remoteWsAddress') || `ws://127.0.0.1:${DEFAULT_WS_PORT}`,
			}
		default:
			assertNever(protocol)
			return {
				mode: 'tcp',
				host: config.get('remoteIp'),
				port: config.get('remotePort'),
			}
	}
}

export function listenToConnectionConfigChanges(config: SatelliteConfigInstance, tryConnect: () => void): void {
	const debounceConnect = debounceFn(tryConnect, { wait: 50, after: true, before: false })

	config.onDidChange('remoteProtocol', debounceConnect)
	config.onDidChange('remoteIp', debounceConnect)
	config.onDidChange('remotePort', debounceConnect)
	config.onDidChange('remoteWsAddress', debounceConnect)
}

export function listenToBitmapCacheConfigChanges(
	config: SatelliteConfigInstance,
	client: CompanionSatelliteClient,
): void {
	const update = () =>
		client.setBitmapCacheBitmapsPerButton(BITMAP_CACHE_BITMAPS_PER_BUTTON[config.get('bitmapCacheSize')] ?? 0)

	config.onDidChange('bitmapCacheSize', update)
	update()
}

/** Tell Companion this installation's name, and which application and version it is */
export function listenToClientInfoConfigChanges(
	config: SatelliteConfigInstance,
	client: CompanionSatelliteClient,
	appInfo: AppInfo,
): void {
	const update = () =>
		client.setClientInfo({
			name: config.get('installationName'),
			appName: 'Companion Satellite',
			// Only an official build is the version in its package.json, else it has been changed since
			appVersion: appInfo.isOfficialBuild ? appInfo.build : 'dev',
		})

	config.onDidChange('installationName', update)
	update()
}

/** The key pair which identifies this installation to Companion */
export function getClientKeyPair(config: SatelliteConfigInstance): SatelliteKeyPair {
	return satelliteKeyPairFromSecret(config.get('clientSecretKey'))
}

/**
 * What a pinned key is stored under: the full address, as several Companions may share a host, on different ports or
 * behind one reverse proxy under different paths. TCP and WebSocket to the same Companion are pinned separately
 */
export function getServerAddressKey(details: SomeConnectionDetails): string {
	switch (details.mode) {
		case 'tcp': {
			const host = details.host
				.trim()
				.replace(/^\[(.*)\]$/, '$1')
				.toLowerCase()
			return `tcp://${host.includes(':') ? `[${host}]` : host}:${details.port}`
		}
		case 'ws':
			try {
				// Lower cases the scheme and host, and drops a default port
				const url = new URL(details.url.trim())
				const path = url.pathname === '/' ? '' : url.pathname.replace(/\/$/, '')
				return `${url.protocol}//${url.host}${path}${url.search}`
			} catch (_e) {
				return details.url.trim()
			}
		default:
			assertNever(details)
			return ''
	}
}

/** The fingerprint pinned for a server, if any */
export function getPinnedServerFingerprint(
	config: SatelliteConfigInstance,
	details: SomeConnectionDetails,
): string | null {
	const pinned = config.get('trustedServers')?.[getServerAddressKey(details)]?.fingerprint
	return (pinned && normaliseSatelliteKeyFingerprint(pinned)) || null
}

/**
 * Compute the trusted servers with one server's pin changed. Its other details are kept when the fingerprint is the
 * same
 * @param fingerprint - the new fingerprint, or null to remove it
 */
export function withPinnedServerFingerprint(
	servers: Record<string, TrustedServer> | undefined,
	details: SomeConnectionDetails,
	fingerprint: string | null,
	source: TrustedServer['source'],
): Record<string, TrustedServer> {
	const result = { ...servers }
	const key = getServerAddressKey(details)
	if (!fingerprint) {
		delete result[key]
	} else if (result[key]?.fingerprint !== fingerprint) {
		result[key] = { fingerprint, source, addedAt: Date.now(), lastConnectedAt: null }
	}
	return result
}

/** Forget a trusted server by its address key. Returns false when it wasn't known */
export function removeTrustedServer(config: SatelliteConfigInstance, address: string): boolean {
	const servers = { ...config.get('trustedServers') }
	if (!servers[address]) return false
	delete servers[address]
	config.set('trustedServers', servers)
	return true
}

export function getSecurityOptionsFromConfig(
	config: SatelliteConfigInstance,
	details: SomeConnectionDetails,
): SatelliteSecurityOptions {
	return {
		requireEncryption: !!config.get('encryptionRequired'),
		pinnedFingerprint: getPinnedServerFingerprint(config, details),
	}
}

/**
 * Keep the client's security options in step with the config. Pins Companion's key on the first approved session when
 * pinning on first use, and records when each trusted server was last connected to
 */
export function listenToSecurityConfigChanges(config: SatelliteConfigInstance, client: CompanionSatelliteClient): void {
	// Against the server currently connected to. A change of address applies its own options when it reconnects
	const update = debounceFn(
		() => client.setSecurityOptions(getSecurityOptionsFromConfig(config, client.connectionDetails)),
		{ wait: 50, after: true, before: false },
	)

	config.onDidChange('encryptionRequired', update)
	config.onDidChange('trustedServers', update)

	const recordSession = (fingerprint: string, connectionDetails: SomeConnectionDetails) => {
		const key = getServerAddressKey(connectionDetails)
		const servers = config.get('trustedServers') ?? {}
		const existing = servers[key]
		if (existing) {
			// A mismatch never gets this far, so this is the pinned key
			if (existing.fingerprint !== fingerprint) return
			config.set('trustedServers', { ...servers, [key]: { ...existing, lastConnectedAt: Date.now() } })
		} else if (config.get('pinServerKeyOnFirstUse')) {
			const now = Date.now()
			config.set('trustedServers', {
				...servers,
				[key]: { fingerprint, source: 'first-use', addedAt: now, lastConnectedAt: now },
			})
		}
	}

	client.on('encryptedSession', ({ fingerprint, approved, connectionDetails }) => {
		if (approved) recordSession(fingerprint, connectionDetails)
	})

	// Turning on pinning on first use pins the Companion connected to now
	config.onDidChange('pinServerKeyOnFirstUse', (enabled) => {
		const fingerprint = client.serverFingerprint
		if (enabled && fingerprint && client.encryptionState === 'encrypted' && client.approved) {
			recordSession(fingerprint, client.connectionDetails)
		}
	})
}

/** Connect to the server in the config, with its security options */
export async function connectFromConfig(
	config: SatelliteConfigInstance,
	client: CompanionSatelliteClient,
): Promise<void> {
	const details = getConnectionDetailsFromConfig(config)
	// connect() replaces the connection anyway, so there is no need to reconnect for these
	client.setSecurityOptions(getSecurityOptionsFromConfig(config, details), false)
	return client.connect(details)
}
