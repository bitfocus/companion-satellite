import Fastify, {
	errorCodes,
	type FastifyInstance,
	type FastifyRequest,
	type preHandlerAsyncHookHandler,
} from 'fastify'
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
import { type AuthIdentity, type AuthManager } from './auth.js'
import {
	AuthAccountSchema,
	AuthAccountCreateSchema,
	AuthAccountUpdateSchema,
	AuthLoginRequestSchema,
	AuthLoginResponseSchema,
	AuthStatusSchema,
} from './apiSchemas.js'

/** The api is served below this path, which the openapi spec gives as its server url */
export const API_PATH_PREFIX = '/api'

export const API_INFO = {
	title: 'Bitfocus Companion Satellite Configuration API',
	description:
		'This is the public API for the Companion Satellite client.\n\n' +
		'Requests made by a browser are refused with a 403 status when they come from another website (code CROSS_ORIGIN), ' +
		'or when Satellite was opened through a hostname which is not one of its own (code HOST_NOT_ALLOWED, see httpAllowAnyHost).\n\n' +
		'Once any account has been created, every request needs a bearer token from POST /auth/login, except GET /auth/status and the login itself. ' +
		'A missing, invalid or expired token is refused with a 401 status. ' +
		'Changing anything needs an admin account, and is refused for a readonly account with a 403 status (code ADMIN_REQUIRED). ' +
		'While there are no accounts, no token is needed.',
	version: '0.3.0',
} as const

export interface RestServerDeps {
	appConfig: SatelliteConfigInstance
	client: CompanionSatelliteClient
	surfaceManager: SurfaceManager
	updateChecker: UpdateChecker
	usageStatistics: UsageStatistics
	auth: AuthManager
}

/** Who is using the api while it needs no login, as there are no accounts */
const OPEN_IDENTITY: AuthIdentity = { username: null, role: 'admin' }

const logger = createLogger('RestServer')

/**
 * Create the http server, without starting it
 * @param webRoot Directory of the web ui to serve, or null to only serve the api
 */
export function createRestApp(deps: RestServerDeps, webRoot: string | null): FastifyInstance {
	const { appConfig, client, surfaceManager, updateChecker, usageStatistics, auth } = deps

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
	// Koa didn't read the body of those actions at all, so an empty one of any type was fine too, such as the form type
	// which `curl -d ''` sends. Any other type with something in it is still refused
	app.addContentTypeParser('*', { parseAs: 'string' }, (request, body, done) => {
		if (body === '') return done(null, undefined)
		done(new errorCodes.FST_ERR_CTP_INVALID_MEDIA_TYPE(request.headers['content-type']))
	})

	app.addHook('onError', async (request, _reply, error) => {
		if (!error.statusCode || error.statusCode >= 500) {
			logger.error(`${request.method} ${request.url} failed: ${error.message}`)
		}
	})

	const api = new APIServer<AuthIdentity>({
		fastify: app,
		env: 'production',
		// The api relies on browsers keeping other websites away from it, which CORS headers would undo
		corsOrigin: false,
		metricsEnabled: false,
		// The api is described by openapi.yaml, so there's no need to serve its docs too
		docsEnabled: false,
		// The web ui polls a few endpoints every few seconds, so this only stops something runaway
		rateLimitMax: 1000,
		rateLimitWindow: '1 minute',
		apiTitle: API_INFO.title,
		apiDescription: API_INFO.description,
		apiVersion: API_INFO.version,
		// While there are no accounts the api is open, even to a request with an old token
		apiToken: (token) => {
			if (!auth.enabled) return { valid: true, context: OPEN_IDENTITY }
			const identity = auth.validateToken(token)
			return identity ? { valid: true, context: identity } : { valid: false, error: 'Invalid or expired token' }
		},
		anonymousAuth: () => (auth.enabled ? { valid: false } : { valid: true, context: OPEN_IDENTITY }),
	})

	api.createEndpoint({
		method: 'GET',
		url: '/api/status',
		authenticated: true,
		response: StatusResponseSchema,
		config: { summary: 'Get Connection status to Companion', operationId: 'getConnectionStatus' },
		handler: async () => compileStatus(client),
	})

	api.createEndpoint({
		method: 'GET',
		url: '/api/surfaces',
		authenticated: true,
		response: z.array(SurfaceInfoSchema),
		config: { summary: 'Get Connected surfaces', operationId: 'getConnectedSurfaces' },
		handler: async () => surfaceManager.getOpenSurfacesInfo(),
	})
	api.createEndpoint({
		method: 'POST',
		url: '/api/surfaces/rescan',
		authenticated: true,
		response: z.void(),
		// The typo is kept, as this is the name of the method in generated clients
		config: { summary: 'Rescan for connected surfaces', operationId: 'postSurfaceesScan' },
		handler: async (request) => {
			requireAdmin(request)
			surfaceManager.scanForSurfaces()
		},
	})

	api.createEndpoint({
		method: 'GET',
		url: '/api/surfaces/plugins/installed',
		authenticated: true,
		response: z.array(SurfacePluginInfoSchema),
		config: { summary: 'Get installed surface plugins', operationId: 'getSurfacePluginsInstalled' },
		handler: async () => surfaceManager.getAvailablePluginsInfo(),
	})
	api.createEndpoint({
		method: 'GET',
		url: '/api/surfaces/plugins/enabled',
		authenticated: true,
		response: SurfacePluginsEnabledSchema,
		config: { summary: 'Get enabled status of surface plugins', operationId: 'getSurfacePluginsEnabled' },
		handler: async () => appConfig.get('surfacePluginsEnabled'),
	})
	api.createEndpoint({
		method: 'POST',
		url: '/api/surfaces/plugins/enabled',
		authenticated: true,
		body: SurfacePluginsEnabledSchema,
		response: SurfacePluginsEnabledSchema,
		config: { summary: 'Update enabled status of surface plugins', operationId: 'updateSurfacePluginsEnabled' },
		handler: async (request) => {
			requireAdmin(request)
			updateSurfacePluginsEnabledConfig(appConfig, request.body)
			return appConfig.get('surfacePluginsEnabled')
		},
	})

	api.createEndpoint({
		method: 'GET',
		url: '/api/config',
		authenticated: true,
		response: ConfigDataSchema,
		config: { summary: 'Get current configuration', operationId: 'getConfig' },
		handler: async () => compileConfig(appConfig),
	})
	api.createEndpoint({
		method: 'POST',
		url: '/api/config',
		authenticated: true,
		body: ConfigDataUpdateSchema,
		response: ConfigDataSchema,
		config: {
			summary: 'Update current configuration',
			description: 'Only the fields given are changed. If any of them is invalid, none of them are saved',
			operationId: 'updateConfig',
		},
		handler: async (request) => {
			requireAdmin(request)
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
		authenticated: true,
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
		authenticated: true,
		response: UpdateInfoResponseSchema,
		config: { summary: 'Get the latest update message', operationId: 'getUpdateInfo' },
		handler: async () => ({ info: updateChecker.getInfo() }),
	})
	api.createEndpoint({
		method: 'POST',
		url: '/api/update-info/dismiss',
		authenticated: true,
		response: z.void(),
		config: { summary: 'Dismiss the notice for the available update version', operationId: 'dismissUpdateInfo' },
		handler: async (request) => {
			requireAdmin(request)
			updateChecker.dismiss()
		},
	})

	api.createEndpoint({
		method: 'GET',
		url: '/api/usage-statistics',
		authenticated: true,
		response: UsageStatisticsSchema,
		config: {
			summary: 'Get the detailed usage statistics that are reported when enabled',
			operationId: 'getUsageStatistics',
		},
		handler: async () => ({ ...usageStatistics.buildPayload() }),
	})

	addAuthRoutes(app, api, auth)

	// Routes must be added once the plugins have loaded, for the openapi spec to include them
	app.after(() => {
		addLegacyRoutes(app, deps, api)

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
				response: { 200: z.void(), ...authResponses(), 404: ErrorResponseSchema },
				security: BEARER_SECURITY,
			},
			preHandler: [api.authenticateToken, adminOnly],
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
function addLegacyRoutes(
	app: FastifyInstance,
	{ appConfig, client }: RestServerDeps,
	api: APIServer<AuthIdentity>,
): void {
	const legacy = {
		tags: ['Legacy'],
		description: 'Kept for compatibility. Use /config instead, which can change all of the config at once',
	}
	// Only the successful responses are plain text. Errors are json, like the rest of the api
	const textResponse = <T extends z.ZodType>(schema: T) => ({ content: { 'text/plain': { schema } } })
	const okResponse = { 200: textResponse(z.literal('OK')), ...authResponses() }
	const badRequest = (message: string) => ({ statusCode: 400, error: 'Bad Request', message })

	app.route({
		method: 'GET',
		url: '/api/connected',
		schema: {
			tags: ['Legacy'],
			description: 'Kept for compatibility. Use /status instead',
			summary: 'Get whether this is connected to Companion',
			operationId: 'getConnected',
			response: { 200: z.boolean(), ...authResponses() },
			security: BEARER_SECURITY,
		},
		preHandler: api.authenticateToken,
		handler: async () => client.connected,
	})

	app.route({
		method: 'GET',
		url: '/api/host',
		schema: {
			...legacy,
			summary: 'Get the address of the Companion server to connect to',
			operationId: 'getHost',
			response: { 200: textResponse(z.string()), ...authResponses() },
			security: BEARER_SECURITY,
		},
		preHandler: api.authenticateToken,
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
			security: BEARER_SECURITY,
		},
		preHandler: [api.authenticateToken, adminOnly],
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
			response: { 200: textResponse(z.string()), ...authResponses() },
			security: BEARER_SECURITY,
		},
		preHandler: api.authenticateToken,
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
			security: BEARER_SECURITY,
		},
		preHandler: [api.authenticateToken, adminOnly],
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

const BEARER_SECURITY = [{ bearerAuth: [] }]

/** The error responses of a route which needs a login */
function authResponses() {
	return {
		400: ErrorResponseSchema,
		401: ErrorResponseSchema.describe('Unauthorized - Missing, invalid or expired token'),
		403: ErrorResponseSchema.describe(
			'Forbidden - Needs an admin account (code ADMIN_REQUIRED), or refused for coming from another website',
		),
	}
}

/** A request which can only be made by an admin */
class AdminRequiredError extends Error {
	readonly statusCode = 403
	readonly code = 'ADMIN_REQUIRED'

	constructor() {
		super('This needs an admin account')
	}
}

function requireAdmin(request: { auth?: AuthIdentity }): void {
	if (request.auth?.role !== 'admin') throw new AdminRequiredError()
}

/** preHandler for routes which only an admin may use. Must come after the api's authenticateToken */
const adminOnly: preHandlerAsyncHookHandler = async (request) => {
	requireAdmin(request as FastifyRequest & { auth?: AuthIdentity })
}

function bearerToken(request: FastifyRequest): string | null {
	const match = /^Bearer (\S+)$/.exec(request.headers.authorization ?? '')
	return match ? match[1] : null
}

/**
 * The routes for logging in and managing accounts
 */
function addAuthRoutes(app: FastifyInstance, api: APIServer<AuthIdentity>, auth: AuthManager): void {
	const tags = ['Auth']

	api.createEndpoint({
		method: 'GET',
		url: '/api/auth/status',
		response: AuthStatusSchema,
		config: {
			summary: 'Get whether the api needs a login, and who the token sent with this is for',
			description: 'This needs no login, and never fails because of the token',
			operationId: 'getAuthStatus',
			tags,
		},
		handler: async (request) => {
			const token = bearerToken(request)
			const identity = auth.enabled && token ? auth.validateToken(token) : null
			return {
				authEnabled: auth.enabled,
				account: identity?.username ? { username: identity.username, role: identity.role } : null,
			}
		},
	})

	api.createEndpoint({
		method: 'POST',
		url: '/api/auth/logout',
		authenticated: true,
		response: z.void(),
		config: { summary: 'End the session of the token sent with this', operationId: 'logout', tags },
		handler: async (request) => {
			const token = bearerToken(request)
			if (token) auth.logout(token)
		},
	})

	api.createEndpoint({
		method: 'GET',
		url: '/api/auth/accounts',
		authenticated: true,
		response: z.array(AuthAccountSchema),
		config: {
			summary: 'List the accounts',
			description: 'Needs an admin account',
			operationId: 'getAuthAccounts',
			tags,
		},
		handler: async (request) => {
			requireAdmin(request)
			return auth.listAccounts()
		},
	})
	api.createEndpoint({
		method: 'POST',
		url: '/api/auth/accounts',
		authenticated: true,
		body: AuthAccountCreateSchema,
		response: AuthAccountSchema,
		config: {
			summary: 'Create an account',
			description:
				'Needs an admin account. The first account must be an admin, and the api needs a login as soon as it is created. ' +
				'Refused with a 409 status if the username is taken',
			operationId: 'createAuthAccount',
			tags,
		},
		handler: async (request) => {
			requireAdmin(request)
			return auth.createAccount(request.body.username, request.body.password, request.body.role)
		},
	})
	api.createEndpoint({
		method: 'PUT',
		url: '/api/auth/accounts/:username',
		authenticated: true,
		params: z.object({ username: z.string() }),
		body: AuthAccountUpdateSchema,
		response: AuthAccountSchema,
		config: {
			summary: "Change an account's role or password",
			description:
				'Needs an admin account. This ends the sessions of the account. ' +
				'Refused with a 404 status for an unknown account, and a 409 status for an account from the auth file, or if it would leave no admin',
			operationId: 'updateAuthAccount',
			tags,
		},
		handler: async (request) => {
			requireAdmin(request)
			return auth.updateAccount(request.params.username, request.body)
		},
	})
	api.createEndpoint({
		method: 'DELETE',
		url: '/api/auth/accounts/:username',
		authenticated: true,
		params: z.object({ username: z.string() }),
		response: z.void(),
		config: {
			summary: 'Delete an account',
			description:
				'Needs an admin account. Deleting the last account means the api needs no login. ' +
				'Refused with a 404 status for an unknown account, and a 409 status for an account from the auth file, or if it would leave no admin',
			operationId: 'deleteAuthAccount',
			tags,
		},
		handler: async (request) => {
			requireAdmin(request)
			auth.deleteAccount(request.params.username)
		},
	})

	// This is added directly, as createEndpoint can't document the 401 response of a route without a login
	app.after(() => {
		app.route({
			method: 'POST',
			url: '/api/auth/login',
			schema: {
				summary: 'Log in, to get a token for the other requests',
				description:
					'Refused with a 401 status for a wrong username or password. Attempts are rate limited. ' +
					'Send the token as `Authorization: Bearer <token>`, and use POST /auth/logout when done with it',
				operationId: 'login',
				tags,
				body: AuthLoginRequestSchema,
				response: {
					200: AuthLoginResponseSchema,
					400: ErrorResponseSchema,
					401: ErrorResponseSchema.describe('Unauthorized - Wrong username or password'),
					429: ErrorResponseSchema.describe('Too Many Requests'),
				},
			},
			config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
			handler: async (request, reply) => {
				const { username, password, ttlSeconds } = request.body as z.infer<typeof AuthLoginRequestSchema>
				const result = await auth.login(
					username,
					password,
					ttlSeconds !== undefined ? ttlSeconds * 1000 : undefined,
				)
				if (!result) {
					return reply
						.code(401)
						.send({ statusCode: 401, error: 'Unauthorized', message: 'Wrong username or password' })
				}
				return { ...result, expiresAt: new Date(result.expiresAt).toISOString() }
			},
		})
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
		auth: AuthManager,
	) {
		this.#webRoot = webRoot
		this.#deps = { appConfig, client, surfaceManager, updateChecker, usageStatistics, auth }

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
