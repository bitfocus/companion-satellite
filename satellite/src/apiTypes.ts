import type { CompanionSatelliteClient } from './client/client.js'
import type { SatelliteConfig, SatelliteConfigInstance } from './config.js'
import type * as SatelliteApi from './generated/SatelliteApi/index.js'

export type ApiStatusResponse = SatelliteApi.StatusResponse
export type ApiConfigData = SatelliteApi.ConfigData
export type ApiConfigDataUpdate = SatelliteApi.ConfigDataUpdate
export type ApiSurfaceInfo = SatelliteApi.SurfaceInfo
export type ApiSurfacePluginInfo = SatelliteApi.SurfacePluginInfo
export type ApiSurfacePluginsEnabled = Record<string, boolean>
export type ApiUpdateInfo = SatelliteApi.UpdateInfo
export type ApiUsageStatisticsPayload = Record<string, unknown>

export type ApiConfigDataUpdateElectron = ApiConfigDataUpdate & Pick<Partial<ApiConfigData>, 'httpEnabled' | 'httpPort'>

export interface SatelliteUiApi {
	includeApiEnable: boolean
	getConfig: () => Promise<ApiConfigData>
	saveConfig: (newConfig: ApiConfigDataUpdate) => Promise<ApiConfigData>
	getStatus: () => Promise<ApiStatusResponse>
	rescanSurfaces: () => Promise<void>
	connectedSurfaces: () => Promise<ApiSurfaceInfo[]>
	surfacePlugins: () => Promise<ApiSurfacePluginInfo[]>
	surfacePluginsEnabled: () => Promise<ApiSurfacePluginsEnabled>
	surfacePluginsEnabledUpdate: (newConfig: ApiSurfacePluginsEnabled) => Promise<ApiSurfacePluginsEnabled>
	getUpdateInfo: () => Promise<ApiUpdateInfo | null>
	dismissUpdateInfo: () => Promise<void>
	getUsageStatistics: () => Promise<ApiUsageStatisticsPayload>
}

export function compileStatus(client: CompanionSatelliteClient): ApiStatusResponse {
	return {
		connected: client.connected,
		companionVersion: client.companionVersion,
		companionApiVersion: client.companionApiVersion,
		companionUnsupportedApi: client.companionUnsupported,
	}
}

export function compileConfig(appConfig: SatelliteConfigInstance): ApiConfigData {
	return {
		protocol: appConfig.get('remoteProtocol'),
		host: appConfig.get('remoteIp'),
		port: appConfig.get('remotePort'),
		wsAddress: appConfig.get('remoteWsAddress'),

		installationName: appConfig.get('installationName'),

		httpEnabled: appConfig.get('restEnabled'),
		httpPort: appConfig.get('restPort'),
		httpAllowAnyHost: appConfig.get('restAllowAnyHost'),

		mdnsEnabled: appConfig.get('mdnsEnabled'),

		detailedUsageEnabled: appConfig.get('detailedUsageEnabled'),
		bitmapCacheSize: appConfig.get('bitmapCacheSize'),
	}
}

/**
 * Save a config update. This is all or nothing: if any value is rejected by the schema, none of them are saved
 */
export function updateConfig(appConfig: SatelliteConfigInstance, newConfig: ApiConfigDataUpdateElectron): void {
	const changes: Partial<SatelliteConfig> = {}

	if (newConfig.protocol !== undefined) changes.remoteProtocol = newConfig.protocol
	if (newConfig.host !== undefined) changes.remoteIp = newConfig.host
	if (newConfig.port !== undefined) changes.remotePort = newConfig.port
	if (newConfig.wsAddress !== undefined) changes.remoteWsAddress = newConfig.wsAddress

	if (newConfig.httpEnabled !== undefined) changes.restEnabled = newConfig.httpEnabled
	if (newConfig.httpPort !== undefined) changes.restPort = newConfig.httpPort
	if (newConfig.httpAllowAnyHost !== undefined) changes.restAllowAnyHost = newConfig.httpAllowAnyHost

	if (newConfig.mdnsEnabled !== undefined) changes.mdnsEnabled = newConfig.mdnsEnabled
	if (newConfig.installationName !== undefined) changes.installationName = newConfig.installationName

	if (newConfig.detailedUsageEnabled !== undefined) changes.detailedUsageEnabled = newConfig.detailedUsageEnabled
	if (newConfig.bitmapCacheSize !== undefined) changes.bitmapCacheSize = newConfig.bitmapCacheSize

	// A single set validates and writes everything at once
	if (Object.keys(changes).length > 0) appConfig.set(changes)
}

export function updateSurfacePluginsEnabledConfig(
	appConfig: SatelliteConfigInstance,
	newConfig: ApiSurfacePluginsEnabled,
): void {
	const surfacePluginsEnabled = { ...appConfig.get('surfacePluginsEnabled') }
	for (const [pluginId, enabled] of Object.entries(newConfig)) {
		surfacePluginsEnabled[pluginId] = !!enabled
	}
	appConfig.set('surfacePluginsEnabled', surfacePluginsEnabled)

	console.log('Updated surfacePluginsEnabled:', appConfig.get('surfacePluginsEnabled'))
}
