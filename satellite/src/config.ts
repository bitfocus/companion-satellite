import Conf, { Schema } from 'conf'
import path from 'path'
import os from 'os'
import { customAlphabet } from 'nanoid'
import { SomeConnectionDetails } from './client/socketImplementations.js'
import type { CompanionSatelliteClient } from './client/client.js'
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

export interface SatelliteConfig {
	remoteProtocol: 'tcp' | 'ws'
	remoteIp: string
	remotePort: number
	remoteWsAddress: string

	installationName: string

	restEnabled: boolean
	restPort: number
	restAllowAnyHost: boolean

	mdnsEnabled: boolean

	bitmapCacheSize: BitmapCacheSize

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
			'Allow the HTTP api to be used through any hostname, rather than only the IP addresses and names of this machine. This makes it possible for websites to change the config, using DNS rebinding',
		default: false,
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
