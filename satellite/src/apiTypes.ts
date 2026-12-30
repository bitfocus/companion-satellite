import type { CompanionSatelliteClient } from './client/client.js'
import {
	getConnectionDetailsFromConfig,
	getPinnedServerFingerprint,
	withPinnedServerFingerprint,
	type SatelliteConfig,
	type SatelliteConfigInstance,
} from './config.js'
import {
	normaliseSatelliteKeyFingerprint,
	SATELLITE_NOISE_PROTOCOLS,
} from '@companion-app/satellite-protocol/encryption'
import type { z } from '@bitfocusas/api'
import type {
	ConfigDataSchema,
	ConfigDataUpdateSchema,
	EncryptionStatusSchema,
	StatusResponseSchema,
	SurfaceInfoSchema,
	SurfacePluginInfoSchema,
	SurfacePluginsEnabledSchema,
	TrustedServerSchema,
	UpdateInfoSchema,
	UsageStatisticsSchema,
	AuthAccountSchema,
	AuthAccountCreateSchema,
	AuthAccountUpdateSchema,
	AuthStatusSchema,
} from './apiSchemas.js'

export type ApiStatusResponse = z.infer<typeof StatusResponseSchema>
export type ApiEncryptionStatus = z.infer<typeof EncryptionStatusSchema>
export type ApiTrustedServer = z.infer<typeof TrustedServerSchema>
export type ApiConfigData = z.infer<typeof ConfigDataSchema>
export type ApiConfigDataUpdate = z.infer<typeof ConfigDataUpdateSchema>
export type ApiSurfaceInfo = z.infer<typeof SurfaceInfoSchema>
export type ApiSurfacePluginInfo = z.infer<typeof SurfacePluginInfoSchema>
export type ApiSurfacePluginsEnabled = z.infer<typeof SurfacePluginsEnabledSchema>
export type ApiUpdateInfo = z.infer<typeof UpdateInfoSchema>
export type ApiUsageStatisticsPayload = z.infer<typeof UsageStatisticsSchema>
export type ApiAuthStatus = z.infer<typeof AuthStatusSchema>
export type ApiAuthAccount = z.infer<typeof AuthAccountSchema>
export type ApiAuthAccountCreate = z.infer<typeof AuthAccountCreateSchema>
export type ApiAuthAccountUpdate = z.infer<typeof AuthAccountUpdateSchema>

export type ApiConfigDataUpdateElectron = ApiConfigDataUpdate & Pick<Partial<ApiConfigData>, 'httpEnabled' | 'httpPort'>

export interface SatelliteUiApi {
	includeApiEnable: boolean
	/** Whether this ui can need a login. The desktop app's own window never does */
	includeLogin: boolean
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
	trustedServers: () => Promise<ApiTrustedServer[]>
	removeTrustedServer: (address: string) => Promise<void>
	getAuthStatus: () => Promise<ApiAuthStatus>
	authAccounts: () => Promise<ApiAuthAccount[]>
	createAuthAccount: (account: ApiAuthAccountCreate) => Promise<ApiAuthAccount>
	updateAuthAccount: (username: string, changes: ApiAuthAccountUpdate) => Promise<ApiAuthAccount>
	deleteAuthAccount: (username: string) => Promise<void>
}

/** The Companions whose keys are pinned, most recently used first */
export function compileTrustedServers(appConfig: SatelliteConfigInstance): ApiTrustedServer[] {
	return Object.entries(appConfig.get('trustedServers') ?? {})
		.map(([address, server]) => ({ address, ...server }))
		.sort((a, b) => (b.lastConnectedAt ?? b.addedAt) - (a.lastConnectedAt ?? a.addedAt))
}

export function compileStatus(client: CompanionSatelliteClient): ApiStatusResponse {
	return {
		connected: client.connected,
		companionVersion: client.companionVersion,
		companionApiVersion: client.companionApiVersion,
		companionUnsupportedApi: client.companionUnsupported,
		encryption: {
			protocols: [...SATELLITE_NOISE_PROTOCOLS],
			clientPublicKey: client.publicKey.toString('hex'),
			clientFingerprint: client.fingerprint,
			state: client.encryptionState,
			serverEncryptionOptions: client.serverEncryptionOptions ? [...client.serverEncryptionOptions] : null,
			serverFingerprint: client.serverFingerprint,
			pinnedServerFingerprint: client.securityOptions.pinnedFingerprint,
			approved: client.approved,
			error: client.securityError ? { ...client.securityError } : null,
		},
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

		encryptionRequired: !!appConfig.get('encryptionRequired'),
		pinServerKeyOnFirstUse: !!appConfig.get('pinServerKeyOnFirstUse'),
		pinnedServerFingerprint: getPinnedServerFingerprint(appConfig, getConnectionDetailsFromConfig(appConfig)),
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

	if (newConfig.encryptionRequired !== undefined) changes.encryptionRequired = newConfig.encryptionRequired
	if (newConfig.pinServerKeyOnFirstUse !== undefined)
		changes.pinServerKeyOnFirstUse = newConfig.pinServerKeyOnFirstUse
	if (newConfig.pinnedServerFingerprint !== undefined) {
		const fingerprint = newConfig.pinnedServerFingerprint
			? normaliseSatelliteKeyFingerprint(newConfig.pinnedServerFingerprint)
			: null
		if (newConfig.pinnedServerFingerprint && !fingerprint) throw new Error('Invalid pinnedServerFingerprint')

		// The pin belongs to the address being saved alongside it, if there is one
		const details = getConnectionDetailsFromConfig({
			get: <K extends keyof SatelliteConfig>(key: K): SatelliteConfig[K] => changes[key] ?? appConfig.get(key),
		} as SatelliteConfigInstance)
		changes.trustedServers = withPinnedServerFingerprint(
			appConfig.get('trustedServers'),
			details,
			fingerprint,
			'manual',
		)
	}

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
