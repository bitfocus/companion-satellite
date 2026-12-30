/* eslint-disable @typescript-eslint/no-require-imports */
const { contextBridge, ipcRenderer } = require('electron')
import type {
	ApiConfigData,
	ApiConfigDataUpdateElectron,
	ApiStatusResponse,
	ApiSurfaceInfo,
	ApiSurfacePluginInfo,
	ApiSurfacePluginsEnabled,
	ApiUpdateInfo,
	ApiTrustedServer,
	ApiUsageStatisticsPayload,
	ApiAuthStatus,
	ApiAuthAccount,
	ApiAuthAccountCreate,
	ApiAuthAccountUpdate,
	SatelliteUiApi,
} from './apiTypes.js'

const electronApi: SatelliteUiApi = {
	includeApiEnable: true,
	includeLogin: false,
	rescanSurfaces: async (): Promise<void> => ipcRenderer.send('rescan'),
	getStatus: async (): Promise<ApiStatusResponse> => ipcRenderer.invoke('getStatus'),
	getConfig: async (): Promise<ApiConfigData> => ipcRenderer.invoke('getConfig'),
	saveConfig: async (newConfig: ApiConfigDataUpdateElectron): Promise<ApiConfigData> =>
		ipcRenderer.invoke('saveConfig', newConfig),
	connectedSurfaces: async (): Promise<ApiSurfaceInfo[]> => ipcRenderer.invoke('connectedSurfaces'),
	surfacePlugins: async (): Promise<ApiSurfacePluginInfo[]> => ipcRenderer.invoke('surfacePlugins'),
	surfacePluginsEnabled: async (): Promise<ApiSurfacePluginsEnabled> => ipcRenderer.invoke('surfacePluginsEnabled'),
	surfacePluginsEnabledUpdate: async (newConfig: ApiSurfacePluginsEnabled): Promise<ApiSurfacePluginsEnabled> =>
		ipcRenderer.invoke('surfacePluginsEnabledUpdate', newConfig),
	getUpdateInfo: async (): Promise<ApiUpdateInfo | null> => ipcRenderer.invoke('getUpdateInfo'),
	dismissUpdateInfo: async (): Promise<void> => ipcRenderer.invoke('dismissUpdateInfo'),
	getUsageStatistics: async (): Promise<ApiUsageStatisticsPayload> => ipcRenderer.invoke('getUsageStatistics'),
	trustedServers: async (): Promise<ApiTrustedServer[]> => ipcRenderer.invoke('trustedServers'),
	removeTrustedServer: async (address: string): Promise<void> => ipcRenderer.invoke('removeTrustedServer', address),
	getAuthStatus: async (): Promise<ApiAuthStatus> => ipcRenderer.invoke('getAuthStatus'),
	authAccounts: async (): Promise<ApiAuthAccount[]> => ipcRenderer.invoke('authAccounts'),
	createAuthAccount: async (account: ApiAuthAccountCreate): Promise<ApiAuthAccount> =>
		ipcRenderer.invoke('createAuthAccount', account),
	updateAuthAccount: async (username: string, changes: ApiAuthAccountUpdate): Promise<ApiAuthAccount> =>
		ipcRenderer.invoke('updateAuthAccount', username, changes),
	deleteAuthAccount: async (username: string): Promise<void> => ipcRenderer.invoke('deleteAuthAccount', username),
}

contextBridge.exposeInMainWorld('electronApi', electronApi)

export type { electronApi }
