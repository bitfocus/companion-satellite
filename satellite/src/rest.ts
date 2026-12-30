import Koa from 'koa'
import Router from '@koa/router'
import { koaBody } from 'koa-body'
import serve from 'koa-static'
import http from 'http'
import type { CompanionSatelliteClient } from './client/client.js'
import type { SurfaceManager } from './surface-manager.js'
import { removeTrustedServer, type SatelliteConfigInstance } from './config.js'
import type { UpdateChecker } from './usage/updateChecker.js'
import type { UsageStatistics } from './usage/usageStatistics.js'
import {
	ApiConfigData,
	ApiConfigDataUpdate,
	ApiConfigDataUpdateElectron,
	ApiSurfaceInfo,
	ApiSurfacePluginInfo,
	ApiSurfacePluginsEnabled,
	compileConfig,
	compileStatus,
	compileTrustedServers,
	updateConfig,
	updateSurfacePluginsEnabledConfig,
} from './apiTypes.js'
import { createLogger } from './logging.js'
import { restAccessGuard } from './restGuard.js'
import type { JsonValue } from 'type-fest'
import { normaliseSatelliteKeyFingerprint } from '@companion-app/satellite-protocol/encryption'

export class RestServer {
	readonly #logger = createLogger('RestServer')

	private readonly appConfig: SatelliteConfigInstance
	private readonly client: CompanionSatelliteClient
	private readonly surfaceManager: SurfaceManager
	private readonly updateChecker: UpdateChecker
	private readonly usageStatistics: UsageStatistics
	private readonly app: Koa
	private readonly router: Router
	private server: http.Server | undefined

	constructor(
		webRoot: string,
		appConfig: SatelliteConfigInstance,
		client: CompanionSatelliteClient,
		surfaceManager: SurfaceManager,
		updateChecker: UpdateChecker,
		usageStatistics: UsageStatistics,
	) {
		this.appConfig = appConfig
		this.client = client
		this.surfaceManager = surfaceManager
		this.updateChecker = updateChecker
		this.usageStatistics = usageStatistics

		// Monitor for config changes
		this.appConfig.onDidChange('restEnabled', this.open.bind(this))
		this.appConfig.onDidChange('restPort', this.open.bind(this))

		this.app = new Koa()
		this.app.use(serve(webRoot))

		this.router = new Router()
		// This must come before the routes, so that it runs before them
		this.router.use(restAccessGuard(() => this.appConfig.get('restAllowAnyHost')))

		//GET
		this.router.get('/api/host', async (ctx) => {
			ctx.body = this.appConfig.get('remoteIp')
		})
		this.router.get('/api/port', (ctx) => {
			ctx.body = this.appConfig.get('remotePort')
		})
		this.router.get('/api/connected', (ctx) => {
			ctx.body = this.client.connected
		})
		this.router.get('/api/config', (ctx) => {
			ctx.body = compileConfig(this.appConfig)
		})
		this.router.get('/api/status', (ctx) => {
			ctx.body = compileStatus(this.client)
		})

		//POST
		this.router.post('/api/host', koaBody(), async (ctx) => {
			let host: JsonValue | undefined
			if (ctx.request.type == 'application/json' && bodyIsObject(ctx.request.body)) {
				host = ctx.request.body?.['host']
			} else if (ctx.request.type == 'text/plain') {
				host = ctx.request.body
			}

			if (host && typeof host === 'string') {
				this.appConfig.set('remoteIp', sanitizeHost(host))

				ctx.body = 'OK'
			} else {
				ctx.status = 400
				ctx.body = 'Invalid host'
			}
		})
		this.router.post('/api/port', koaBody(), async (ctx) => {
			let newPort = NaN
			if (ctx.request.type == 'application/json' && bodyIsObject(ctx.request.body)) {
				newPort = Number(ctx.request.body['port'])
			} else if (ctx.request.type == 'text/plain') {
				newPort = Number(ctx.request.body)
			}

			if (Number.isInteger(newPort) && newPort > 0 && newPort <= 65535) {
				this.appConfig.set('remotePort', newPort)

				ctx.body = 'OK'
			} else {
				ctx.status = 400
				ctx.body = 'Invalid port'
			}
		})
		this.router.post('/api/config', koaBody(), async (ctx) => {
			if (ctx.request.type == 'application/json') {
				const body = ctx.request.body as Partial<ApiConfigData>

				const partialConfig: ApiConfigDataUpdate = {}

				// Reject the whole request if any field is invalid, rather than saving the rest of it
				const reject = (message: string) => {
					ctx.status = 400
					ctx.body = message
				}

				const protocol = body.protocol
				if (protocol !== undefined) {
					if (protocol === 'tcp' || protocol === 'ws') {
						partialConfig.protocol = protocol
					} else {
						return reject('Invalid protocol')
					}
				}

				const host = body.host
				if (host !== undefined) {
					if (typeof host === 'string') {
						partialConfig.host = sanitizeHost(host)
					} else {
						return reject('Invalid host')
					}
				}

				if (body.port !== undefined) {
					const port = Number(body.port)
					if (!Number.isInteger(port) || port <= 0 || port > 65535) {
						return reject('Invalid port')
					} else {
						partialConfig.port = port
					}
				}

				const wsAddress = body.wsAddress
				if (wsAddress !== undefined) {
					if (typeof wsAddress === 'string') {
						partialConfig.wsAddress = wsAddress
					} else {
						return reject('Invalid wsAddress')
					}
				}

				const installationName = body.installationName
				if (installationName !== undefined) {
					if (typeof installationName === 'string') {
						partialConfig.installationName = installationName
					} else {
						return reject('Invalid installationName')
					}
				}

				const mdnsEnabled = body.mdnsEnabled
				if (mdnsEnabled !== undefined) {
					if (typeof mdnsEnabled === 'boolean') {
						partialConfig.mdnsEnabled = mdnsEnabled
					} else {
						return reject('Invalid mdnsEnabled')
					}
				}

				const detailedUsageEnabled = body.detailedUsageEnabled
				if (detailedUsageEnabled !== undefined) {
					if (typeof detailedUsageEnabled === 'boolean') {
						partialConfig.detailedUsageEnabled = detailedUsageEnabled
					} else {
						return reject('Invalid detailedUsageEnabled')
					}
				}

				const httpAllowAnyHost = body.httpAllowAnyHost
				if (httpAllowAnyHost !== undefined) {
					if (typeof httpAllowAnyHost === 'boolean') {
						partialConfig.httpAllowAnyHost = httpAllowAnyHost
					} else {
						return reject('Invalid httpAllowAnyHost')
					}
				}

				const bitmapCacheSize = body.bitmapCacheSize
				if (bitmapCacheSize !== undefined) {
					if (
						bitmapCacheSize === 'off' ||
						bitmapCacheSize === 'low' ||
						bitmapCacheSize === 'medium' ||
						bitmapCacheSize === 'high'
					) {
						partialConfig.bitmapCacheSize = bitmapCacheSize
					} else {
						return reject('Invalid bitmapCacheSize')
					}
				}

				for (const key of ['encryptionRequired', 'pinServerKeyOnFirstUse'] as const) {
					const value = body[key]
					if (value !== undefined) {
						if (typeof value === 'boolean') {
							partialConfig[key] = value
						} else {
							return reject(`Invalid ${key}`)
						}
					}
				}

				const pinnedServerFingerprint = body.pinnedServerFingerprint
				if (pinnedServerFingerprint !== undefined) {
					if (pinnedServerFingerprint === null || pinnedServerFingerprint === '') {
						partialConfig.pinnedServerFingerprint = null
					} else {
						const normalised =
							typeof pinnedServerFingerprint === 'string'
								? normaliseSatelliteKeyFingerprint(pinnedServerFingerprint)
								: null
						if (!normalised) return reject('Invalid pinnedServerFingerprint')
						partialConfig.pinnedServerFingerprint = normalised
					}
				}

				// Ensure some fields cannot be changed
				const tmpPartialConfig: ApiConfigDataUpdateElectron = partialConfig
				delete tmpPartialConfig.httpEnabled
				delete tmpPartialConfig.httpPort

				try {
					updateConfig(this.appConfig, partialConfig)
				} catch (e) {
					// The config schema caught something the checks above did not. Nothing has been saved
					return reject(`Invalid config: ${e instanceof Error ? e.message : String(e)}`)
				}
				ctx.body = compileConfig(this.appConfig)
			}
		})

		this.router.get('/api/trusted-servers', async (ctx) => {
			ctx.body = compileTrustedServers(this.appConfig)
		})
		this.router.delete('/api/trusted-servers', async (ctx) => {
			const address = ctx.query.address
			if (typeof address !== 'string' || !address) {
				ctx.status = 400
				ctx.body = 'Missing address'
				return
			}
			if (!removeTrustedServer(this.appConfig, address)) {
				ctx.status = 404
				ctx.body = 'Unknown address'
				return
			}
			ctx.body = 'OK'
		})

		this.router.get('/api/update-info', async (ctx) => {
			ctx.body = { info: this.updateChecker.getInfo() }
		})
		this.router.post('/api/update-info/dismiss', async (ctx) => {
			this.updateChecker.dismiss()

			ctx.body = 'OK'
		})

		this.router.get('/api/usage-statistics', async (ctx) => {
			ctx.body = this.usageStatistics.buildPayload()
		})

		this.router.post('/api/surfaces/rescan', async (ctx) => {
			this.surfaceManager.scanForSurfaces()

			ctx.body = 'OK'
		})

		this.router.get('/api/surfaces', async (ctx) => {
			ctx.body = this.surfaceManager.getOpenSurfacesInfo() satisfies ApiSurfaceInfo[]
		})

		this.router.get('/api/surfaces/plugins/installed', async (ctx) => {
			ctx.body = this.surfaceManager.getAvailablePluginsInfo() satisfies ApiSurfacePluginInfo[]
		})

		this.router.get('/api/surfaces/plugins/enabled', async (ctx) => {
			ctx.body = this.appConfig.get('surfacePluginsEnabled') satisfies ApiSurfacePluginsEnabled
		})
		this.router.post('/api/surfaces/plugins/enabled', koaBody(), async (ctx) => {
			if (ctx.request.type != 'application/json') {
				ctx.status = 400
				ctx.body = 'Invalid request'
				return
			}

			const body = ctx.request.body
			if (!bodyIsObject(body) || !Object.values(body).every((enabled) => typeof enabled === 'boolean')) {
				ctx.status = 400
				ctx.body = 'Invalid request'
				return
			}

			updateSurfacePluginsEnabledConfig(this.appConfig, body as ApiSurfacePluginsEnabled)

			ctx.body = this.appConfig.get('surfacePluginsEnabled')
		})

		this.app.use(this.router.routes()).use(this.router.allowedMethods())
	}

	public open(): void {
		this.close()

		const enabled = this.appConfig.get('restEnabled')
		const port = this.appConfig.get('restPort')

		if (enabled && port) {
			try {
				this.server = this.app.listen(port)
				this.#logger.info(`REST server starting: port: ${port}`)
			} catch (error) {
				this.#logger.error(`Error starting REST server: ${error}`)
			}
		} else {
			this.#logger.info('REST server not starting: port 0')
		}
	}

	public close(): void {
		if (this.server && this.server.listening) {
			this.server.close()
			this.server.closeAllConnections()
			delete this.server
			this.#logger.info('The rest server is closed')
		}
	}
}

function bodyIsObject(body: JsonValue | undefined): body is Record<string, JsonValue> {
	return typeof body === 'object' && body !== null && !Array.isArray(body)
}

function sanitizeHost(host: string): string {
	const trimmed = host.trim()
	try {
		return new URL(trimmed).hostname
	} catch {
		return trimmed.replace(/\/.*$/, '')
	}
}
