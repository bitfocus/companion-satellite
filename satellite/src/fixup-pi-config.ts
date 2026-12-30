/**
 * This is a small pre-launch step that gets run on SatellitePi.
 * It's purpose is to import user defined overrides from the 'boot' partition
 * Note: This gets run as root!
 *
 * Only the files in the boot partition are touched as root. The config file lives in the home directory of the
 * satellite user, who could replace it with a link to any other file, so the overrides are applied by running this
 * again as that user. The boot partition files are only reset once that has succeeded, so they can be retried.
 */

import { stat, readFile, copyFile, lchown } from 'fs/promises'
import { spawn } from 'child_process'
import path from 'path'
import { openHeadlessConfig, type SatelliteConfigInstance } from './config.js'
import { AuthAccountError, setAdminAccount } from './auth.js'
import { fileURLToPath } from 'url'

type Override = [key: string, value: string]

/** Set when this is run again as the owner of the config, to apply these overrides (as json) */
const APPLY_OVERRIDES_ENV = 'SATELLITE_APPLY_CONFIG_OVERRIDES'

const rawConfigPath = process.argv[2]
if (!rawConfigPath) throw new Error(`Missing config file path parameter`)
const configFilePath = path.resolve(rawConfigPath)

const templatePathName = fileURLToPath(
	new URL('/usr/local/src/companion-satellite/pi-image/satellite-config', import.meta.url),
)

const importFromPaths = [
	// Paths to search for a config file to 'import' from
	'/boot/satellite-config',
	'/boot/firmware/satellite-config',
	'/satellite-config',
	// templatePathName, // For testing
]

/**
 * Read the KEY=value lines of each override file
 * @returns The overrides, and the files they were read from
 */
async function readOverrides(): Promise<{ overrides: Override[]; files: string[] }> {
	const overrides: Override[] = []
	const files: string[] = []

	for (const importPath of importFromPaths) {
		try {
			const fileStat = await stat(importPath)
			if (!fileStat.isFile()) throw new Error('Not a file')

			const fileContentStr = await readFile(importPath)
			const lines = fileContentStr.toString().split('\n')

			console.log(`Importing config from ${importPath}`)

			for (let line of lines) {
				line = line.trim()

				// Ignore any comments
				if (line.startsWith('#')) continue

				const splitIndex = line.indexOf('=')
				if (splitIndex == -1) continue

				overrides.push([line.slice(0, splitIndex).trim(), line.slice(splitIndex + 1).trim()])
			}
			files.push(importPath)
		} catch (e: any) {
			if (e.code === 'ENOENT') continue
			// Failed, try next file
			console.log(`Unable to import from file "${importPath}"`, e)
		}
	}

	return { overrides, files }
}

/**
 * Reset the override files to the template, so that they are only applied once
 */
async function resetOverrideFiles(files: string[]): Promise<void> {
	for (const importPath of files) {
		if (templatePathName === importPath) continue
		try {
			await copyFile(templatePathName, importPath)
		} catch (e) {
			console.log(`Unable to reset "${importPath}"`, e)
		}
	}
}

/**
 * Whether an error from setting a value is because the value is invalid, rather than because it couldn't be saved
 */
function isInvalidValueError(e: unknown): boolean {
	// conf doesn't export its SchemaViolationError, so it is recognised by its message
	return e instanceof TypeError || (e instanceof Error && e.message.startsWith('Config schema violation'))
}

/**
 * Apply the overrides to the config. This throws if the config can't be opened or written
 */
async function applyOverrides(overrides: Override[]): Promise<void> {
	const appConfig = openHeadlessConfig(configFilePath)

	// The admin account is set once both values are known, as they can be in either order
	let adminUsername = 'admin'
	let adminPassword: string | undefined

	for (const [key, value] of overrides) {
		// Never logged, as the password is a secret
		if (key.toUpperCase() === 'ADMIN_USERNAME') {
			if (value) adminUsername = value
			continue
		}
		if (key.toUpperCase() === 'ADMIN_PASSWORD') {
			if (value) adminPassword = value
			continue
		}

		try {
			applyOverride(appConfig, key, value)
		} catch (e) {
			// Retrying won't fix an invalid value, so that doesn't stop the file being reset. Anything else, such as the
			// config failing to write, does, so that it can be tried again next boot
			if (!isInvalidValueError(e)) throw e
			console.log(`Unable to apply ${key}=${value}`, e)
		}
	}

	if (adminPassword !== undefined) {
		try {
			await setAdminAccount(appConfig, adminUsername, adminPassword)
			console.log(`Set the password of the admin account "${adminUsername}"`)
		} catch (e) {
			// An invalid username or password won't become valid by retrying, so the file is still reset
			if (!(e instanceof AuthAccountError)) throw e
			console.log(`Unable to set the admin account "${adminUsername}": ${e.message}`)
		}
	}
}

/**
 * Apply the overrides as the user which owns the directory of the config file (the satellite user), never as root
 */
async function applyOverridesAsConfigOwner(overrides: Override[]): Promise<void> {
	if (process.getuid?.() !== 0) {
		await applyOverrides(overrides)
		return
	}

	const { uid, gid } = await stat(path.dirname(configFilePath))
	if (uid === 0) throw new Error(`Refusing to edit the config as root, as its directory is owned by root`)

	// Older versions created the config file as root. lchown changes a link rather than the file it points to,
	// so this can't be used to take ownership of another file
	await lchown(configFilePath, uid, gid).catch(() => null)

	// Node drops the supplementary groups of root when given a uid
	const child = spawn(process.execPath, [fileURLToPath(import.meta.url), configFilePath], {
		uid,
		gid,
		env: { ...process.env, [APPLY_OVERRIDES_ENV]: JSON.stringify(overrides) },
		stdio: 'inherit',
	})
	const exitCode = await new Promise<number | null>((resolve, reject) => {
		child.on('error', reject)
		child.on('exit', resolve)
	})
	if (exitCode !== 0) throw new Error(`Applying the overrides failed, with exit code ${exitCode}`)
}

async function run(): Promise<void> {
	const overridesToApply = process.env[APPLY_OVERRIDES_ENV]
	if (overridesToApply !== undefined) {
		// This is the run as the owner of the config
		await applyOverrides(JSON.parse(overridesToApply) as Override[])
		return
	}

	const { overrides, files } = await readOverrides()

	await applyOverridesAsConfigOwner(overrides)

	await resetOverrideFiles(files)
}

function applyOverride(appConfig: SatelliteConfigInstance, key: string, value: string): void {
	switch (key.toUpperCase()) {
		case 'COMPANION_IP':
			appConfig.set('remoteIp', value)
			break
		case 'COMPANION_PORT': {
			const port = Number(value)
			if (isNaN(port)) {
				console.log('COMPANION_PORT is not a number!')
				break
			}
			appConfig.set('remotePort', port)
			break
		}
		case 'REST_PORT': {
			const port = Number(value)
			if (isNaN(port)) {
				console.log('REST_PORT is not a number!')
				break
			}
			if (port > 0) {
				appConfig.set('restPort', port)
				appConfig.set('restEnabled', true)
			} else {
				appConfig.set('restEnabled', false)
			}
			break
		}
		case 'DETAILED_USAGE_STATISTICS':
			appConfig.set('detailedUsageEnabled', !['0', 'false', 'no', 'off'].includes(value.toLowerCase()))
			break
		default:
			console.log(`Unknown value: ${key}=${value}`)
			break
	}
}

run().catch((e) => {
	console.log('Failed to import config overrides', e)
	// Only report the failure to the run as root, which must not stop satellite from starting
	if (process.env[APPLY_OVERRIDES_ENV] !== undefined) process.exitCode = 1
})
