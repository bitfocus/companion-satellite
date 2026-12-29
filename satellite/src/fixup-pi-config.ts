/**
 * This is a small pre-launch step that gets run on SatellitePi.
 * It's purpose is to import user defined overrides from the 'boot' partition
 * Note: This gets run as root!
 *
 * Only the files in the boot partition are touched as root. The config file lives in the home directory of the
 * satellite user, who could replace it with a link to any other file, so it is only opened after dropping to that user.
 */

import { stat, readFile, copyFile, lchown } from 'fs/promises'
import path from 'path'
import { openHeadlessConfig, type SatelliteConfigInstance } from './config.js'
import { fileURLToPath } from 'url'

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
 * Read the KEY=value lines of each override file, then reset the file to the template so they are only applied once
 */
async function readOverrides(): Promise<Array<[key: string, value: string]>> {
	const overrides: Array<[key: string, value: string]> = []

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

			if (templatePathName !== importPath) {
				await copyFile(templatePathName, importPath)
			}
		} catch (e: any) {
			if (e.code === 'ENOENT') continue
			// Failed, try next file
			console.log(`Unable to import from file "${importPath}"`, e)
		}
	}

	return overrides
}

/**
 * Stop running as root, and become the user which owns the directory of the config file (the satellite user)
 */
async function dropPrivileges(): Promise<void> {
	if (process.getuid?.() !== 0) return

	const { uid, gid } = await stat(path.dirname(configFilePath))
	if (uid === 0) throw new Error(`Refusing to edit the config as root, as its directory is owned by root`)

	// Older versions created the config file as root. lchown changes a link rather than the file it points to,
	// so this can't be used to take ownership of another file
	await lchown(configFilePath, uid, gid).catch(() => null)

	process.setgroups?.([])
	process.setgid?.(gid)
	process.setuid?.(uid)
}

async function run(): Promise<void> {
	const overrides = await readOverrides()

	await dropPrivileges()

	const appConfig = openHeadlessConfig(configFilePath)

	for (const [key, value] of overrides) {
		try {
			applyOverride(appConfig, key, value)
		} catch (e) {
			console.log(`Unable to apply ${key}=${value}`, e)
		}
	}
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
})
