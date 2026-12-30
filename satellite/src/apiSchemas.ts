// The library checks the type of schemas, so they must be made with the same copy of zod that it uses
import { z } from '@bitfocusas/api'

/**
 * Schemas of the http api. These validate requests and responses, and the openapi spec is generated from them,
 * so the descriptions here are the documentation of the api
 */

export const EncryptionErrorSchema = z
	.object({
		code: z
			.enum([
				'server-key-mismatch',
				'no-common-protocol',
				'encryption-unavailable',
				'handshake-failed',
				'rejected',
			])
			.describe(
				"server-key-mismatch: Companion's key does not match the pinned one. " +
					"no-common-protocol: Companion requires encryption using protocols this Satellite doesn't support. " +
					"encryption-unavailable: this Satellite requires encryption (or has pinned the server), but Companion doesn't offer it. " +
					'handshake-failed: the encryption handshake failed. ' +
					'rejected: Companion closed the connection straight after the handshake, which it does to a blocked client',
			),
		message: z.string().describe('A description of the error, for the log'),
		expectedFingerprint: z.string().optional().describe('For server-key-mismatch, the pinned fingerprint'),
		receivedFingerprint: z
			.string()
			.optional()
			.describe('For server-key-mismatch, the fingerprint of the key Companion presented'),
	})
	.meta({ id: 'EncryptionError' })

export const EncryptionStatusSchema = z
	.object({
		protocols: z.array(z.string()).describe('The Noise protocols this Satellite supports, most preferred first'),
		clientPublicKey: z
			.string()
			.describe(
				'The static public key which identifies this Satellite to Companion, as hex. Companion knows an encrypted client as `key:<this value>`',
			),
		clientFingerprint: z
			.string()
			.describe(
				'The fingerprint of clientPublicKey, as shown to users (SHA-256, uppercase hex pairs separated by `:`)',
			),
		state: z
			.enum(['disconnected', 'negotiating', 'plaintext', 'encrypted'])
			.describe('Whether the current connection is encrypted'),
		serverEncryptionOptions: z
			.array(z.string())
			.nullable()
			.describe(
				'The ENCRYPTION list Companion offered on this connection. Null when Companion sent none (it does not support encryption), or it is not known yet',
			),
		serverFingerprint: z
			.string()
			.nullable()
			.describe("The fingerprint of Companion's key, from the most recent encryption handshake"),
		pinnedServerFingerprint: z
			.string()
			.nullable()
			.describe('The fingerprint pinned for the Companion currently connected to, if any'),
		approved: z
			.boolean()
			.nullable()
			.describe(
				'Whether Companion has approved this Satellite. Null when not known, or for an unencrypted connection',
			),
		error: EncryptionErrorSchema.nullable().describe(
			'Why the last connection was refused for a security reason. Cleared once a connection succeeds',
		),
	})
	.describe(
		'Encryption of the connection to Companion (Satellite API 1.18.0 and later). Its presence means this Satellite supports encryption',
	)
	.meta({ id: 'EncryptionStatus' })

export const TrustedServerSchema = z
	.object({
		address: z
			.string()
			.describe(
				'The full address the key is pinned for, eg `tcp://companion.local:16622` or `ws://proxy.local/companion-a`. TCP and WebSocket to the same Companion are pinned separately',
			),
		fingerprint: z.string().describe('The fingerprint its key must have'),
		source: z
			.enum(['manual', 'first-use'])
			.describe('Whether it was pinned by the user or the api, or on the first approved connection'),
		addedAt: z.number().describe('When it was pinned, in ms since the epoch'),
		lastConnectedAt: z
			.number()
			.nullable()
			.describe('When an approved encrypted session with it was last established, in ms since the epoch'),
	})
	.describe('A Companion whose key is pinned')
	.meta({ id: 'TrustedServer' })

export const StatusResponseSchema = z
	.object({
		connected: z.boolean().describe('Whether the client is connected to the Companion Satellite'),
		companionVersion: z.string().nullable().describe('Version of the Companion Satellite'),
		companionApiVersion: z.string().nullable().describe('API version of the Companion Satellite'),
		companionUnsupportedApi: z
			.boolean()
			.describe('Whether the last successful Companion connection was with an unsupported API version'),
		encryption: EncryptionStatusSchema,
	})
	.meta({ id: 'StatusResponse' })

const protocolSchema = z.enum(['tcp', 'ws']).describe('Protocol to use for the connection')
const hostSchema = z.string().describe('Address of the Companion server to connect to, for TCP protocol')
const wsAddressSchema = z.string().describe('Address of the Companion server to connect to, for WS protocol')
const installationNameSchema = z.string().describe('Name of the installation, reported in the mDNS announcement')
const mdnsEnabledSchema = z
	.boolean()
	.describe('Enable mDNS announcement to allow automatic discovery of the Companion Satellite')
const detailedUsageEnabledSchema = z.boolean().describe('Enable reporting of detailed usage statistics')
const bitmapCacheSizeSchema = z
	.enum(['off', 'low', 'medium', 'high'])
	.describe(
		'Size of the cache of button bitmaps, so that Companion only has to send each one once. The cache grows with the number and resolution of the buttons on the connected surfaces',
	)
const httpAllowAnyHostSchema = z
	.boolean()
	.describe(
		'Allow the HTTP api to be used through any hostname, rather than only the IP addresses and names of this machine. Leaving this off protects against websites changing the config using DNS rebinding',
	)

const encryptionRequiredSchema = z
	.boolean()
	.describe(
		'Never connect to Companion unencrypted, even when it allows that. Connecting to a Companion without encryption support then fails',
	)
const pinServerKeyOnFirstUseSchema = z
	.boolean()
	.describe(
		'Remember the key of each Companion on the first approved encrypted connection to it, and refuse a different key after that',
	)
const pinnedServerFingerprintDescription =
	"The fingerprint Companion's key must have, for the Companion address in this config. While set, the connection must be encrypted. " +
	'Pins are kept per full address (see /trusted-servers), so changing the address shows the pin for the new one.'

export const ConfigDataSchema = z
	.object({
		protocol: protocolSchema,
		host: hostSchema,
		port: z.number().describe('Port number of the Companion server to connect to, for TCP protocol'),
		wsAddress: wsAddressSchema,

		installationName: installationNameSchema,
		mdnsEnabled: mdnsEnabledSchema,

		detailedUsageEnabled: detailedUsageEnabledSchema,

		bitmapCacheSize: bitmapCacheSizeSchema,

		httpEnabled: z.boolean().describe('Enable the HTTP api. This is readonly in the HTTP api'),
		httpPort: z.number().describe('Port number of the HTTP api. This is readonly in the HTTP api'),
		httpAllowAnyHost: httpAllowAnyHostSchema,

		encryptionRequired: encryptionRequiredSchema,
		pinServerKeyOnFirstUse: pinServerKeyOnFirstUseSchema,
		pinnedServerFingerprint: z.string().nullable().describe(pinnedServerFingerprintDescription),
	})
	.meta({ id: 'ConfigData' })

export const ConfigDataUpdateSchema = z
	.object({
		protocol: protocolSchema.optional(),
		host: hostSchema.optional(),
		port: z
			.number()
			.int()
			.min(1)
			.max(65535)
			.optional()
			.describe('Port number of the Companion server to connect to, for TCP protocol'),
		wsAddress: wsAddressSchema.optional(),

		installationName: installationNameSchema.optional(),
		mdnsEnabled: mdnsEnabledSchema.optional(),

		detailedUsageEnabled: detailedUsageEnabledSchema.optional(),

		bitmapCacheSize: bitmapCacheSizeSchema.optional(),

		httpAllowAnyHost: httpAllowAnyHostSchema.optional(),

		encryptionRequired: encryptionRequiredSchema.optional(),
		pinServerKeyOnFirstUse: pinServerKeyOnFirstUseSchema.optional(),
		pinnedServerFingerprint: z
			.string()
			.nullable()
			.optional()
			.describe(
				pinnedServerFingerprintDescription +
					' It applies to the address in the same update if there is one, and null or an empty string removes it. ' +
					'Accepted in either case, with or without the `:` separators',
			),
	})
	.meta({ id: 'ConfigDataUpdate' })

const updateInfoMessageFields = {
	message: z.string().describe('Message to show to the user'),
	message2: z.string().optional().describe('Additional message to show to the user'),
	link: z.string().optional().describe('Download URL'),
}

export const UpdateInfoUpdateSchema = z
	.object({
		type: z.literal('update'),
		version: z.string().describe('The version which is available'),
		...updateInfoMessageFields,
		dismissed: z.boolean().describe('Whether the user has dismissed the notice for this version'),
	})
	.describe('A newer version is available')
	.meta({ id: 'UpdateInfoUpdate' })

export const UpdateInfoNoticeSchema = z
	.object({
		type: z.enum(['beta', 'info']),
		...updateInfoMessageFields,
	})
	.describe(
		'A notice which is not about an available update. beta: this is a beta build. info: anything else, eg the version could not be checked',
	)
	.meta({ id: 'UpdateInfoNotice' })

export const UpdateInfoSchema = z
	.discriminatedUnion('type', [UpdateInfoUpdateSchema, UpdateInfoNoticeSchema])
	.meta({ id: 'UpdateInfo' })

export const UpdateInfoResponseSchema = z
	.object({
		info: UpdateInfoSchema.nullable().describe('The latest update message, or null if there is nothing to show'),
	})
	.meta({ id: 'UpdateInfoResponse' })

export const SurfaceInfoSchema = z
	.object({
		surfaceId: z.string().describe('ID of the surface'),
		productName: z.string().describe('Product Name of the surface'),
		name: z
			.string()
			.describe(
				'Name the user gave the surface in Companion, or empty if it has none or Companion is too old to say',
			),
		pluginId: z.string().describe('Plugin ID of the surface'),
		pluginName: z.string().describe('Plugin name of the surface'),
	})
	.meta({ id: 'SurfaceInfo' })

export const SurfacePluginInfoSchema = z
	.object({
		pluginId: z.string().describe('Plugin ID of the surface'),
		pluginName: z.string().describe('Plugin name of the surface'),
		version: z.string().describe('Version of the plugin'),
		pluginComment: z.array(z.string()).optional().describe('Comment about the plugin'),
	})
	.meta({ id: 'SurfacePluginInfo' })

export const SurfacePluginsEnabledSchema = z
	.record(z.string(), z.boolean())
	.describe('Whether each surface plugin is enabled, by plugin ID')

export const UsageStatisticsSchema = z.record(z.string(), z.unknown())

const authRoleSchema = z
	.enum(['admin', 'readonly'])
	.describe('admin: can change anything. readonly: can only read, so is refused anything else with a 403 status')

const authUsernameSchema = z
	.string()
	.regex(/^[A-Za-z0-9._@-]{1,64}$/)
	.describe('1 to 64 characters, of letters, numbers and any of . _ @ -')
const authPasswordSchema = z.string().min(8).max(1024).describe('At least 8 characters')

export const AuthAccountSummarySchema = z.object({
	username: z.string(),
	role: authRoleSchema,
})

export const AuthStatusSchema = z.object({
	authEnabled: z
		.boolean()
		.describe(
			'Whether the api needs a login. It does once any account exists, and needs none while there are none',
		),
	account: AuthAccountSummarySchema.nullable().describe(
		'The account the token sent with this request is for, or null if there was no valid token',
	),
})

export const AuthLoginRequestSchema = z.object({
	username: z.string(),
	password: z.string(),
	ttlSeconds: z
		.number()
		.int()
		.min(60)
		.max(30 * 24 * 60 * 60)
		.optional()
		.describe('How long the token should last. Defaults to, and is at most, 30 days'),
})

export const AuthLoginResponseSchema = z.object({
	token: z.string().describe('Send this as `Authorization: Bearer <token>`'),
	expiresAt: z.string().describe('When the token expires, as an ISO 8601 time'),
	account: AuthAccountSummarySchema,
})

export const AuthAccountSchema = z.object({
	username: z.string(),
	role: authRoleSchema,
	source: z
		.enum(['config', 'file'])
		.describe(
			'config: can be changed through the api. file: from the auth file Satellite was started with, so can only be changed there',
		),
})

export const AuthAccountCreateSchema = z.object({
	username: authUsernameSchema,
	password: authPasswordSchema,
	role: authRoleSchema,
})

export const AuthAccountUpdateSchema = z.object({
	role: authRoleSchema.optional(),
	password: authPasswordSchema.optional(),
})
