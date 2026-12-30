/* eslint-disable n/no-process-exit */
import '@julusian/segfault-raub'
import { createLogger, logger, flushLogger } from './logging.js'

import { asyncExitHook } from 'exit-hook'
import { CompanionSatelliteClient } from './client/client.js'
import { SurfaceManager } from './surface-manager.js'
import { RestServer } from './rest.js'
import {
	connectFromConfig,
	getClientKeyPair,
	listenToConnectionConfigChanges,
	listenToBitmapCacheConfigChanges,
	listenToClientInfoConfigChanges,
	listenToSecurityConfigChanges,
	openHeadlessConfig,
} from './config.js'
import { fileURLToPath } from 'url'
import { MdnsAnnouncer } from './mdnsAnnouncer.js'
import debounceFn from 'debounce-fn'
import { getAppInfo } from './appInfo.js'
import { UpdateChecker } from './usage/updateChecker.js'
import { UsageStatistics } from './usage/usageStatistics.js'
import { AuthManager, loadAuthFile } from './auth.js'
import { parseArgs } from 'util'

const usage = `
	Usage
	  $ companion-satellite <configuration-path> [--auth-file <path>]

	Options
	  --auth-file  A json file of accounts for the http api, which can't be changed from the ui.
	               Can also be given as the SATELLITE_AUTH_FILE environment variable

	Examples
	  $ companion-satellite config.json
	  $ companion-satellite /home/satellite/.config/companion-satellite.json --auth-file /etc/satellite-auth.json
`

let args: ReturnType<typeof parseCliArgs>
function parseCliArgs() {
	return parseArgs({
		allowPositionals: true,
		options: { 'auth-file': { type: 'string' } },
	})
}
try {
	args = parseCliArgs()
} catch (e) {
	console.log(`${e instanceof Error ? e.message : e}\n${usage}`)
	process.exit(1)
}

const rawConfigPath = args.positionals[0]
if (!rawConfigPath) {
	console.log(usage)

	process.exit(1)
}

const authFilePath = args.values['auth-file'] || process.env.SATELLITE_AUTH_FILE || undefined
let authFileAccounts: Awaited<ReturnType<typeof loadAuthFile>>['accounts'] = []
if (authFilePath) {
	try {
		const authFile = await loadAuthFile(authFilePath)
		authFileAccounts = authFile.accounts
		for (const warning of authFile.warnings) logger.warn(warning)
		logger.info(`Loaded ${authFileAccounts.length} account(s) from auth file: ${authFilePath}`)
	} catch (e) {
		// Starting without the accounts could leave the api open, so don't start at all
		logger.error(e instanceof Error ? e.message : String(e))
		await flushLogger()
		process.exit(1)
	}
}

const appConfig = openHeadlessConfig(rawConfigPath)

logger.info(`Starting with config: ${appConfig.path}`)

let auth: AuthManager
try {
	auth = new AuthManager(appConfig, authFileAccounts)
	auth.checkHasAdmin()
} catch (e) {
	logger.error(e instanceof Error ? e.message : String(e))
	await flushLogger()
	process.exit(1)
}

const webRoot = fileURLToPath(new URL('../../webui/dist', import.meta.url))

const appInfo = getAppInfo(false)
logger.info(`Satellite version: ${appInfo.build}`)

const client = new CompanionSatelliteClient({ debug: true, keyPair: getClientKeyPair(appConfig) })
logger.info(`Satellite key fingerprint: ${client.fingerprint}`)
const surfaceManager = await SurfaceManager.create(client, appConfig.get('surfacePluginsEnabled'), false)
const updateChecker = new UpdateChecker(appInfo, appConfig)
const usageStatistics = new UsageStatistics(appInfo, appConfig, client, surfaceManager, auth)
const server = new RestServer(webRoot, appConfig, client, surfaceManager, updateChecker, usageStatistics, auth)
const mdnsAnnouncer = new MdnsAnnouncer(appConfig, client.publicKey)

const clientLogger = createLogger('SatelliteClient')
client.on('log', (l) => clientLogger.info(l))
client.on('error', (e) => clientLogger.error(e))

asyncExitHook(
	async () => {
		logger.info('Exiting')
		updateChecker.stop()
		usageStatistics.stop()
		await Promise.allSettled([
			(async () => client.disconnect())(),
			surfaceManager.close(),
			(async () => server.close())(),
		])
		await flushLogger()
		process.exit(0)
	},
	{
		// Give the parallel surface resets + logger flush room to finish, but stay under
		// `tsx watch`'s hardcoded 5000ms SIGKILL (used by the dev script).
		wait: 4000,
	},
)

const tryConnect = () => {
	connectFromConfig(appConfig, client).catch((e) => {
		clientLogger.error(`Failed to connect: ${e}`)
	})
}

listenToConnectionConfigChanges(appConfig, tryConnect)
listenToSecurityConfigChanges(appConfig, client)
listenToBitmapCacheConfigChanges(appConfig, client)
listenToClientInfoConfigChanges(appConfig, client, appInfo)
appConfig.onDidChange(
	'surfacePluginsEnabled',
	debounceFn(() => surfaceManager.updatePluginsEnabled(appConfig.get('surfacePluginsEnabled')), {
		wait: 50,
		after: true,
		before: false,
	}),
)

tryConnect()
server.open()
mdnsAnnouncer.start()
updateChecker.start()
usageStatistics.startStop()

updateChecker.on('info', (info) => {
	if (!info || (info.type === 'update' && info.dismissed)) return
	logger.info(`Update message: ${info.message}${info.link ? ` (${info.link})` : ''}`)
})
