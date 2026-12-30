import Fastify, { type FastifyInstance, type onSendAsyncHookHandler } from 'fastify'
import fastifyStatic from '@fastify/static'
import { APIServer, ErrorResponseSchema, ValidationError, z } from '@bitfocusas/api'
import type { CompanionSatelliteClient } from './client/client.js'
import type { SurfaceManager } from './surface-manager.js'
import { removeTrustedServer, type SatelliteConfigInstance } from './config.js'
import type { UpdateChecker } from './usage/updateChecker.js'
import type { UsageStatistics } from './usage/usageStatistics.js'
import {
	compileConfig,
	compileStatus,
	compileTrustedServers,
	updateConfig,
	updateSurfacePluginsEnabledConfig,
} from './apiTypes.js'
import {
	ConfigDataSchema,
	ConfigDataUpdateSchema,
	StatusResponseSchema,
	SurfaceInfoSchema,
	SurfacePluginInfoSchema,
	SurfacePluginsEnabledSchema,
	TrustedServerSchema,
	UpdateInfoResponseSchema,
	UsageStatisticsSchema,
} from './apiSchemas.js'
import { createLogger } from './logging.js'
import { restAccessGuard } from './restGuard.js'

/** The api is served below this path, which the openapi spec gives as its server url */
export const API_PATH_PREFIX = '/api'

export const API_INFO = {
	title: 'Bitfocus Companion Satellite Configuration API',
	description:
		'This is the public API for the Companion Satellite client.\n\n' +
		'Requests made by a browser are refused with a 403 status when they come from another website (code CROSS_ORIGIN), ' +
		'or when Satellite was opened through a hostname which is not one of its own (code HOST_NOT_ALLOWED, see httpAllowAnyHost).',
	version: '0.2.0',
} as const

export interface RestServerDeps {
	appConfig: SatelliteConfigInstance
	client: CompanionSatelliteClient
	surfaceManager: SurfaceManager
	updateChecker: UpdateChecker
	usageStatistics: UsageStatistics
}

const logger = createLogger('RestServer')

/**
 * Create the http server, without starting it
 * @param webRoot Directory of the web ui to serve, or null to only serve the api
 */
export function createRestApp(deps: RestServerDeps, webRoot: string | null): FastifyInstance {
	const { appConfig, client, surfaceManager, updateChecker, usageStatistics } = deps

	const app = Fastify({
		logger: false,
		forceCloseConnections: true,
		// Match paths as the previous server did, so that scripts using other spellings keep working
		routerOptions: { ignoreTrailingSlash: true, caseSensitive: false },
	})

	// This is added before anything else, so that refused requests go no further
	app.addHook(
		'onRequest',
		restAccessGuard(() => appConfig.get('restAllowAnyHost')),
	)

	// Koa accepted an empty json body, which some clients send for the actions that take no body. A route which needs
	// a body still refuses one which is empty, as it fails validation
	app.removeContentTypeParser('application/json')
	const parseJson = app.getDefaultJsonParser('error', 'error')
	app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
		// parseAs: 'string' means this is always a string
		if (body === '') return done(null, undefined)
		void parseJson(request, body as string, done)
	})

	// The docs are served over plain http, so asking the browser to upgrade their scripts and styles to https stops them
	// loading from anywhere other than localhost. swagger-ui sets the header in its own onSend hook, so this is added to
	// each of its routes, as those hooks run last
	const allowInsecureDocs: onSendAsyncHookHandler = async (_request, reply, payload) => {
		const csp = reply.getHeader('content-security-policy')
		if (typeof csp === 'string') {
			reply.header('content-security-policy', csp.replace(/\s*upgrade-insecure-requests;?/, ''))
		}
		return payload
	}
	app.addHook('onRoute', (route) => {
		if (route.url === '/docs' || route.url.startsWith('/docs/')) {
			route.onSend = [
				...(Array.isArray(route.onSend) ? route.onSend : route.onSend ? [route.onSend] : []),
				allowInsecureDocs,
			]
		}
	})

	app.addHook('onError', async (request, _reply, error) => {
		if (!error.statusCode || error.statusCode >= 500) {
			logger.error(`${request.method} ${request.url} failed: ${error.message}`)
		}
	})

	const api = new APIServer({
		fastify: app,
		env: 'production',
		// The api relies on browsers keeping other websites away from it, which CORS headers would undo
		corsOrigin: false,
		metricsEnabled: false,
		// The web ui polls a few endpoints every few seconds, so this only stops something runaway
		rateLimitMax: 1000,
		rateLimitWindow: '1 minute',
		apiTitle: API_INFO.title,
		apiDescription: API_INFO.description,
		apiVersion: API_INFO.version,
	})

	api.createEndpoint({
		method: 'GET',
		url: '/api/status',
		response: StatusResponseSchema,
		config: { summary: 'Get Connection status to Companion', operationId: 'getConnectionStatus' },
		handler: async () => compileStatus(client),
	})

	api.createEndpoint({
		method: 'GET',
		url: '/api/surfaces',
		response: z.array(SurfaceInfoSchema),
		config: { summary: 'Get Connected surfaces', operationId: 'getConnectedSurfaces' },
		handler: async () => surfaceManager.getOpenSurfacesInfo(),
	})
	api.createEndpoint({
		method: 'POST',
		url: '/api/surfaces/rescan',
		response: z.void(),
		// The typo is kept, as this is the name of the method in generated clients
		config: { summary: 'Rescan for connected surfaces', operationId: 'postSurfaceesScan' },
		handler: async () => {
			surfaceManager.scanForSurfaces()
		},
	})

	api.createEndpoint({
		method: 'GET',
		url: '/api/surfaces/plugins/installed',
		response: z.array(SurfacePluginInfoSchema),
		config: { summary: 'Get installed surface plugins', operationId: 'getSurfacePluginsInstalled' },
		handler: async () => surfaceManager.getAvailablePluginsInfo(),
	})
	api.createEndpoint({
		method: 'GET',
		url: '/api/surfaces/plugins/enabled',
		response: SurfacePluginsEnabledSchema,
		config: { summary: 'Get enabled status of surface plugins', operationId: 'getSurfacePluginsEnabled' },
		handler: async () => appConfig.get('surfacePluginsEnabled'),
	})
	api.createEndpoint({
		method: 'POST',
		url: '/api/surfaces/plugins/enabled',
		body: SurfacePluginsEnabledSchema,
		response: SurfacePluginsEnabledSchema,
		config: { summary: 'Update enabled status of surface plugins', operationId: 'updateSurfacePluginsEnabled' },
		handler: async (request) => {
			updateSurfacePluginsEnabledConfig(appConfig, request.body)
			return appConfig.get('surfacePluginsEnabled')
		},
	})

	api.createEndpoint({
		method: 'GET',
		url: '/api/config',
		response: ConfigDataSchema,
		config: { summary: 'Get current configuration', operationId: 'getConfig' },
		handler: async () => compileConfig(appConfig),
	})
	api.createEndpoint({
		method: 'POST',
		url: '/api/config',
		body: ConfigDataUpdateSchema,
		response: ConfigDataSchema,
		config: {
			summary: 'Update current configuration',
			description: 'Only the fields given are changed. If any of them is invalid, none of them are saved',
			operationId: 'updateConfig',
		},
		handler: async (request) => {
			const update = { ...request.body }
			if (update.host !== undefined) update.host = sanitizeHost(update.host)

			try {
				updateConfig(appConfig, update)
			} catch (e) {
				// The config schema caught something the request schema did not. Nothing has been saved
				throw new ValidationError([{ field: 'body', message: e instanceof Error ? e.message : String(e) }])
			}
			return compileConfig(appConfig)
		},
	})

	api.createEndpoint({
		method: 'GET',
		url: '/api/trusted-servers',
		response: z.array(TrustedServerSchema),
		config: {
			summary: 'Get the Companions whose keys are pinned',
			description: 'Most recently used first',
			operationId: 'getTrustedServers',
		},
		handler: async () => compileTrustedServers(appConfig),
	})

	api.createEndpoint({
		method: 'GET',
		url: '/api/update-info',
		response: UpdateInfoResponseSchema,
		config: { summary: 'Get the latest update message', operationId: 'getUpdateInfo' },
		handler: async () => ({ info: updateChecker.getInfo() }),
	})
	api.createEndpoint({
		method: 'POST',
		url: '/api/update-info/dismiss',
		response: z.void(),
		config: { summary: 'Dismiss the notice for the available update version', operationId: 'dismissUpdateInfo' },
		handler: async () => {
			updateChecker.dismiss()
		},
	})

	api.createEndpoint({
		method: 'GET',
		url: '/api/usage-statistics',
		response: UsageStatisticsSchema,
		config: {
			summary: 'Get the detailed usage statistics that are reported when enabled',
			operationId: 'getUsageStatistics',
		},
		handler: async () => ({ ...usageStatistics.buildPayload() }),
	})

	// Routes must be added once the plugins have loaded, for the openapi spec to include them
	app.after(() => {
		addLegacyRoutes(app, deps)

		// This is added directly, as createEndpoint can't document the 404 response
		app.route({
			method: 'DELETE',
			url: '/api/trusted-servers',
			schema: {
				summary: 'Forget the pinned key of a Companion',
				operationId: 'removeTrustedServer',
				querystring: z.object({
					address: z.string().min(1).describe('The address of the trusted server, as listed'),
				}),
				response: { 200: z.void(), 400: ErrorResponseSchema, 404: ErrorResponseSchema },
			},
			handler: async (request, reply) => {
				const { address } = request.query as { address: string }
				if (!removeTrustedServer(appConfig, address)) {
					return reply
						.code(404)
						.send({ statusCode: 404, error: 'Not Found', message: 'No trusted server has this address' })
				}
				return reply.send()
			},
		})
	})

	if (webRoot) {
		app.register(fastifyStatic, { root: webRoot })
	}

	return app
}

/**
 * The original routes, which are kept working as they were. Most take and return plain text, and are documented in the
 * readme
 */
function addLegacyRoutes(app: FastifyInstance, { appConfig, client }: RestServerDeps): void {
	const legacy = {
		tags: ['Legacy'],
		description: 'Kept for compatibility. Use /config instead, which can change all of the config at once',
	}
	// Only the successful responses are plain text. Errors are json, like the rest of the api
	const textResponse = <T extends z.ZodType>(schema: T) => ({ content: { 'text/plain': { schema } } })
	const okResponse = { 200: textResponse(z.literal('OK')), 400: ErrorResponseSchema }
	const badRequest = (message: string) => ({ statusCode: 400, error: 'Bad Request', message })

	app.route({
		method: 'GET',
		url: '/api/connected',
		schema: {
			tags: ['Legacy'],
			description: 'Kept for compatibility. Use /status instead',
			summary: 'Get whether this is connected to Companion',
			operationId: 'getConnected',
			response: { 200: z.boolean() },
		},
		handler: async () => client.connected,
	})

	app.route({
		method: 'GET',
		url: '/api/host',
		schema: {
			...legacy,
			summary: 'Get the address of the Companion server to connect to',
			operationId: 'getHost',
			response: { 200: textResponse(z.string()) },
		},
		handler: async (_request, reply) => reply.type('text/plain').send(appConfig.get('remoteIp')),
	})
	app.route({
		method: 'POST',
		url: '/api/host',
		schema: {
			...legacy,
			summary: 'Set the address of the Companion server to connect to',
			operationId: 'setHost',
			consumes: ['application/json', 'text/plain'],
			body: z.union([z.string(), z.object({ host: z.string() })]),
			response: okResponse,
		},
		handler: async (request, reply) => {
			const body = request.body as string | { host: string }
			const host = typeof body === 'string' ? body : body.host
			if (!host) return reply.code(400).send(badRequest('Invalid host'))

			appConfig.set('remoteIp', sanitizeHost(host))
			return reply.type('text/plain').send('OK')
		},
	})

	app.route({
		method: 'GET',
		url: '/api/port',
		schema: {
			...legacy,
			summary: 'Get the port number of the Companion server to connect to',
			operationId: 'getPort',
			response: { 200: textResponse(z.string()) },
		},
		handler: async (_request, reply) => reply.type('text/plain').send(String(appConfig.get('remotePort'))),
	})
	app.route({
		method: 'POST',
		url: '/api/port',
		schema: {
			...legacy,
			summary: 'Set the port number of the Companion server to connect to',
			operationId: 'setPort',
			consumes: ['application/json', 'text/plain'],
			body: z.union([z.string(), z.object({ port: z.union([z.number(), z.string()]) })]),
			response: okResponse,
		},
		handler: async (request, reply) => {
			const body = request.body as string | { port: number | string }
			const port = Number(typeof body === 'string' ? body : body.port)
			if (!Number.isInteger(port) || port <= 0 || port > 65535)
				return reply.code(400).send(badRequest('Invalid port'))

			appConfig.set('remotePort', port)
			return reply.type('text/plain').send('OK')
		},
	})
}

/**
 * Listen on all interfaces, falling back to only IPv4 on machines without IPv6
 * @returns The started server. A new one is created for the fallback, as one which has failed to listen can't be reused
 */
async function listenOnAllInterfaces(createApp: () => FastifyInstance, port: number): Promise<FastifyInstance> {
	const app = createApp()
	try {
		await app.listen({ port, host: '::' })
		return app
	} catch (e: any) {
		await app.close()
		if (e?.code !== 'EAFNOSUPPORT' && e?.code !== 'EADDRNOTAVAIL') throw e
	}

	const ipv4App = createApp()
	try {
		await ipv4App.listen({ port, host: '0.0.0.0' })
		return ipv4App
	} catch (e) {
		await ipv4App.close()
		throw e
	}
}

export class RestServer {
	readonly #deps: RestServerDeps
	readonly #webRoot: string

	#server: FastifyInstance | undefined
	/** Starting and stopping are async, so they are queued to stop them overlapping */
	#queue: Promise<void> = Promise.resolve()

	constructor(
		webRoot: string,
		appConfig: SatelliteConfigInstance,
		client: CompanionSatelliteClient,
		surfaceManager: SurfaceManager,
		updateChecker: UpdateChecker,
		usageStatistics: UsageStatistics,
	) {
		this.#webRoot = webRoot
		this.#deps = { appConfig, client, surfaceManager, updateChecker, usageStatistics }

		// Monitor for config changes
		appConfig.onDidChange('restEnabled', () => this.open())
		appConfig.onDidChange('restPort', () => this.open())
	}

	/**
	 * Create the http server without starting it, eg for tests
	 */
	public createApp(): FastifyInstance {
		return createRestApp(this.#deps, this.#webRoot)
	}

	/**
	 * Start the server, or restart it with the latest config
	 */
	public open(): void {
		void this.#enqueue(async () => {
			await this.#stop()

			const enabled = this.#deps.appConfig.get('restEnabled')
			const port = this.#deps.appConfig.get('restPort')
			if (!enabled || !port) {
				logger.info('REST server not starting: disabled')
				return
			}

			try {
				this.#server = await listenOnAllInterfaces(() => this.createApp(), port)
				logger.info(`REST server started: port: ${port}`)
			} catch (error) {
				logger.error(`Error starting REST server: ${error}`)
			}
		})
	}

	public async close(): Promise<void> {
		return this.#enqueue(async () => this.#stop())
	}

	async #stop(): Promise<void> {
		const server = this.#server
		if (!server) return

		this.#server = undefined
		await server.close()
		logger.info('The rest server is closed')
	}

	async #enqueue(fn: () => Promise<void>): Promise<void> {
		this.#queue = this.#queue.then(fn).catch((e) => {
			logger.error(`REST server error: ${e}`)
		})
		return this.#queue
	}
}

function sanitizeHost(host: string): string {
	const trimmed = host.trim()
	try {
		return new URL(trimmed).hostname
	} catch {
		return trimmed.replace(/\/.*$/, '')
	}
}
