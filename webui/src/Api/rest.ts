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
} from '../../../satellite/src/generated/SatelliteApi/index.js'
import { reportHostNotAllowed } from './hostNotAllowed.js'

const client = createClient(createConfig({ baseUrl: '/api' }))
// Transport failures (eg network errors) have no response, rethrow them so they don't look like an error response
client.interceptors.error.use((error, response) => {
	if (!response) throw new Error("Couldn't reach Satellite", { cause: error })

	if (
		response.status === 403 &&
		typeof error === 'object' &&
		error !== null &&
		'code' in error &&
		error.code === 'HOST_NOT_ALLOWED' &&
		'error' in error &&
		typeof error.error === 'string'
	) {
		reportHostNotAllowed(error.error)
	}

	return error
})

/** An error response may have no body, eg from a proxy that can't reach Satellite, so then describe it by its status */
function toError(error: unknown, response: Response | undefined): Error {
	if (typeof error === 'object' && error && 'error' in error && typeof error.error === 'string' && error.error) {
		return new Error(error.error)
	}
	if (typeof error === 'string' && error) return new Error(error)
	return new Error(
		response
			? `Satellite replied with HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`
			: "Couldn't reach Satellite",
	)
}

export const SatelliteRestApi: SatelliteUiApi = {
	includeApiEnable: false,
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
		const { data, error, response } = await updateConfig({ client, body: newConfig })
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
