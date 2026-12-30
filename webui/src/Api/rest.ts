import type {
	SatelliteUiApi,
	ApiConfigData,
	ApiStatusResponse,
	ApiConfigDataUpdate,
	ApiSurfaceInfo,
	ApiSurfacePluginInfo,
	ApiSurfacePluginsEnabled,
	ApiUpdateInfo,
	ApiUsageStatisticsPayload,
	ApiTrustedServer,
	ApiAuthStatus,
	ApiAuthAccount,
	ApiAuthAccountCreate,
	ApiAuthAccountUpdate,
} from './types'
import { createClient, createConfig } from '../../../satellite/src/generated/SatelliteApi/client/index.js'
import {
	dismissUpdateInfo,
	getConfig,
	getConnectedSurfaces,
	getConnectionStatus,
	getSurfacePluginsEnabled,
	getSurfacePluginsInstalled,
	getUpdateInfo,
	getTrustedServers,
	getUsageStatistics,
	postSurfaceesScan,
	removeTrustedServer,
	updateConfig,
	updateSurfacePluginsEnabled,
	getAuthStatus,
	getAuthAccounts,
	createAuthAccount,
	updateAuthAccount,
	deleteAuthAccount,
	login,
	logout,
} from '../../../satellite/src/generated/SatelliteApi/index.js'
import { reportHostNotAllowed } from './hostNotAllowed.js'
import { getAuthToken, reportLoginNeeded, setAuthToken } from './authToken.js'

// The token is sent with every request which can need one
const client = createClient(createConfig({ baseUrl: '/api', auth: () => getAuthToken() ?? undefined }))
// Transport failures (eg network errors) have no response, rethrow them so they don't look like an error response
client.interceptors.error.use((error, response, request) => {
	if (!response) throw new Error("Couldn't reach Satellite", { cause: error })

	if (response.status === 403 && isErrorBody(error) && error.code === 'HOST_NOT_ALLOWED') {
		reportHostNotAllowed(error.message)
	}
	// A wrong password at login is the login form's to report. Anything else means the token is missing or has expired,
	// unless it was sent before a newer login, which this refusal says nothing about
	const sentToken = request?.headers.get('Authorization')?.replace(/^Bearer /, '') ?? null
	if (
		response.status === 401 &&
		!new URL(response.url).pathname.endsWith('/auth/login') &&
		sentToken === getAuthToken()
	) {
		reportLoginNeeded()
	}

	return error
})

interface ErrorBody {
	message: string
	code?: string
	details?: Array<{ field: string; message: string }>
}

function isErrorBody(error: unknown): error is ErrorBody {
	return typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string'
}

/**
 * Turn an error response into an Error, with the problem with each field when the request was invalid.
 * An error response may have no body, eg from a proxy that can't reach Satellite, so then describe it by its status
 */
function toError(error: unknown, response: Response | undefined): Error {
	if (isErrorBody(error) && error.message) {
		const details = error.details?.map((detail) => `${detail.field}: ${detail.message}`) ?? []
		return new Error([error.message, ...details].join('\n'))
	}
	if (typeof error === 'string' && error) return new Error(error)
	return new Error(
		response
			? `Satellite replied with HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`
			: "Couldn't reach Satellite",
	)
}

/**
 * The fields of the config which can be changed through the api. Anything else is refused
 */
const CONFIG_UPDATE_FIELDS = [
	'protocol',
	'host',
	'port',
	'wsAddress',
	'installationName',
	'mdnsEnabled',
	'detailedUsageEnabled',
	'bitmapCacheSize',
	'httpAllowAnyHost',
	'encryptionRequired',
	'pinServerKeyOnFirstUse',
	'pinnedServerFingerprint',
] as const satisfies ReadonlyArray<keyof ApiConfigDataUpdate>

/**
 * Log in, and use the token for the requests after this
 */
export async function restLogin(username: string, password: string): Promise<void> {
	const { data, error, response } = await login({ client, body: { username, password } })
	if (error) throw toError(error, response)
	setAuthToken(data.token)
}

/**
 * End the session, and forget its token. The token is forgotten even if Satellite can't be reached
 */
export async function restLogout(): Promise<void> {
	try {
		await logout({ client })
	} finally {
		setAuthToken(null)
	}
}

export const SatelliteRestApi: SatelliteUiApi = {
	includeApiEnable: false,
	includeLogin: true,
	getAuthStatus: async function (): Promise<ApiAuthStatus> {
		const { data, error, response } = await getAuthStatus({ client })
		if (error) throw toError(error, response)
		return data
	},
	authAccounts: async function (): Promise<ApiAuthAccount[]> {
		const { data, error, response } = await getAuthAccounts({ client })
		if (error) throw toError(error, response)
		return data
	},
	createAuthAccount: async function (account: ApiAuthAccountCreate): Promise<ApiAuthAccount> {
		const { data, error, response } = await createAuthAccount({ client, body: account })
		if (error) throw toError(error, response)
		return data
	},
	updateAuthAccount: async function (username: string, changes: ApiAuthAccountUpdate): Promise<ApiAuthAccount> {
		const { data, error, response } = await updateAuthAccount({ client, path: { username }, body: changes })
		if (error) throw toError(error, response)
		return data
	},
	deleteAuthAccount: async function (username: string): Promise<void> {
		const { error, response } = await deleteAuthAccount({ client, path: { username } })
		if (error) throw toError(error, response)
	},
	trustedServers: async function (): Promise<ApiTrustedServer[]> {
		const { data, error, response } = await getTrustedServers({ client })
		if (error) throw toError(error, response)
		return data
	},
	removeTrustedServer: async function (address: string): Promise<void> {
		const { error, response } = await removeTrustedServer({ client, query: { address } })
		if (error) throw toError(error, response)
	},
	getStatus: async function (): Promise<ApiStatusResponse> {
		const { data, error, response } = await getConnectionStatus({ client })
		if (error) throw toError(error, response)
		return data
	},
	getConfig: async function (): Promise<ApiConfigData> {
		const { data, error, response } = await getConfig({ client })
		if (error) throw toError(error, response)
		return data
	},
	saveConfig: async function (newConfig: ApiConfigDataUpdate): Promise<ApiConfigData> {
		// The ui gives the whole config, which includes fields that can't be changed through the api
		const body: ApiConfigDataUpdate = {}
		for (const field of CONFIG_UPDATE_FIELDS) {
			if (newConfig[field] !== undefined) Object.assign(body, { [field]: newConfig[field] })
		}

		const { data, error, response } = await updateConfig({ client, body })
		if (error) throw toError(error, response)
		return data
	},
	rescanSurfaces: async function (): Promise<void> {
		const { error, response } = await postSurfaceesScan({ client })
		if (error) throw toError(error, response)
	},
	connectedSurfaces: async function (): Promise<ApiSurfaceInfo[]> {
		const { data, error, response } = await getConnectedSurfaces({ client })
		if (error) throw toError(error, response)
		return data
	},
	surfacePlugins: async function (): Promise<ApiSurfacePluginInfo[]> {
		const { data, error, response } = await getSurfacePluginsInstalled({ client })
		if (error) throw toError(error, response)
		return data
	},
	surfacePluginsEnabled: async function (): Promise<ApiSurfacePluginsEnabled> {
		const { data, error, response } = await getSurfacePluginsEnabled({ client })
		if (error) throw toError(error, response)
		return data
	},
	surfacePluginsEnabledUpdate: async function (
		newConfig: ApiSurfacePluginsEnabled,
	): Promise<ApiSurfacePluginsEnabled> {
		const { data, error, response } = await updateSurfacePluginsEnabled({ client, body: newConfig })
		if (error) throw toError(error, response)
		return data
	},
	getUpdateInfo: async function (): Promise<ApiUpdateInfo | null> {
		const { data, error, response } = await getUpdateInfo({ client })
		if (error) throw toError(error, response)
		return data.info
	},
	dismissUpdateInfo: async function (): Promise<void> {
		const { error, response } = await dismissUpdateInfo({ client })
		if (error) throw toError(error, response)
	},
	getUsageStatistics: async function (): Promise<ApiUsageStatisticsPayload> {
		const { data, error, response } = await getUsageStatistics({ client })
		if (error) throw toError(error, response)
		return data
	},
}
