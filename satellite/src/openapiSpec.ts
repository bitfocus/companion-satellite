import { API_PATH_PREFIX, createRestApp, type RestServerDeps } from './rest.js'

/**
 * Generate the openapi spec of the http api from its route definitions.
 * The committed openapi.yaml is written from this with `yarn openapi:generate`
 */
export async function generateOpenApiSpec(): Promise<Record<string, any>> {
	// The handlers are never called, so the dependencies aren't needed
	const app = createRestApp({} as RestServerDeps, null)
	try {
		await app.ready()
		// swagger() is added by @fastify/swagger, which the api library registers
		const spec = structuredClone((app as unknown as { swagger: () => unknown }).swagger()) as Record<string, any>

		// Give the paths relative to the api prefix, as the spec always has
		const paths: Record<string, unknown> = {}
		for (const [routePath, route] of Object.entries<unknown>(spec.paths ?? {})) {
			if (!routePath.startsWith(`${API_PATH_PREFIX}/`))
				throw new Error(`Route ${routePath} is outside of the api`)
			paths[routePath.slice(API_PATH_PREFIX.length)] = route
		}
		spec.paths = paths

		// Routes which need a login don't while there are no accounts, so the token is documented as optional
		for (const route of Object.values<Record<string, any>>(paths as Record<string, Record<string, any>>)) {
			for (const operation of Object.values<any>(route)) {
				if (Array.isArray(operation?.security) && operation.security.length > 0) operation.security.push({})
			}
		}
		// The status needs no login, but says who the token is for, so clients must send it there too
		const statusOperation = (paths['/auth/status'] as Record<string, any> | undefined)?.get
		if (!statusOperation) throw new Error('The auth status route is missing')
		statusOperation.security = [{ bearerAuth: [] }, {}]
		spec.servers = [{ url: API_PATH_PREFIX }]

		// The tokens are random, not the JWTs the library describes
		const bearerAuth = spec.components?.securitySchemes?.bearerAuth
		if (bearerAuth) {
			delete bearerAuth.bearerFormat
			bearerAuth.description = 'A token from POST /auth/login'
		}

		if (spec.components?.schemas && Object.keys(spec.components.schemas).length === 0)
			delete spec.components.schemas
		if (spec.components && Object.keys(spec.components).length === 0) delete spec.components

		return spec
	} finally {
		await app.close()
	}
}
