// @ts-check
import semver from 'semver'
import * as inquirer from '@inquirer/prompts'
import fs from 'fs'

const ALLOWED_VERSIONS = '^1.5.0 || ^2.0.0 || ^3.0.0-0 || ^3.0.0'

/** @type {string | undefined} */
let currentVersion
try {
	currentVersion = fs.readFileSync('/opt/companion-satellite/BUILD', 'utf-8').trim()
} catch (_e) {
	// Assume none installed
}

/**
 * @param {string} branch
 * @param {number} targetCount
 * @returns
 */
async function getLatestBuildsForBranch(branch, targetCount) {
	// This is a bit fragile, but is good enough
	let target = `${process.platform}-${process.arch}-tgz`
	if (target === 'linux-x64-tgz') target = 'linux-tgz'

	// eslint-disable-next-line n/no-unsupported-features/node-builtins
	const data = await fetch(
		`https://api.bitfocus.io/v1/product/companion-satellite/packages?branch=${branch}&limit=${targetCount}&target=${target}`,
	)
	const jsonData = await data.json()

	// console.log('searching for', target, 'in', data.data.packages)

	// assume the builds are sorted by date already
	const result = []
	for (const pkg of jsonData.packages) {
		if (pkg.target === target) {
			try {
				if (semver.satisfies(pkg.version, ALLOWED_VERSIONS, { includePrerelease: true })) {
					result.push({
						name: pkg.version,
						uri: pkg.uri,
						published: new Date(pkg.published),
					})
				}
			} catch (_e) {
				// Not a semver tag, so ignore
			}
		}
	}

	return result
}

/**
 * @param {'stable' | 'beta' | string} type
 * @param {string | undefined} [targetBuild]
 * @returns {Promise<void>}
 */
async function selectBuildOfType(type, targetBuild) {
	// When a specific build is requested, search back through recent builds rather than only the newest
	const candidates = await getLatestBuildsForBranch(type, targetBuild ? 30 : 1)
	const stripV = (/** @type {string} */ v) => String(v).replace(/^v/i, '')
	const selectedBuild = targetBuild ? candidates.find((c) => stripV(c.name) === stripV(targetBuild)) : candidates[0]
	if (selectedBuild) {
		if (selectedBuild.name === currentVersion) {
			console.log(`The latest build of ${type} (${selectedBuild.name}) is already installed`)
		} else {
			console.log(`Selected ${type}: ${selectedBuild.name}`)
			fs.writeFileSync('/tmp/satellite-version-selection', selectedBuild.uri)
			fs.writeFileSync('/tmp/satellite-version-selection-name', selectedBuild.name)
		}
	} else {
		console.error(`No matching ${type} build was found!`)
	}
}

/**
 * @param {'stable'|'beta'} type
 * @returns {Promise<void>}
 */
async function chooseOfType(type) {
	const candidates = await getLatestBuildsForBranch(type, 10)

	if (candidates.length === 0) {
		console.error(`No ${type} build was found!`)
	} else {
		const selectedBuild = await inquirer.select({
			message: 'Which version do you want? ',
			choices: [...candidates.map((c) => c.name), 'cancel'],
		})

		if (selectedBuild && selectedBuild !== 'cancel') {
			if (selectedBuild === currentVersion) {
				const confirm = await inquirer.confirm({
					message: `Build "${currentVersion}" is already installed. Do you wish to reinstall it?`,
				})
				if (!confirm) {
					return
				}
			}

			const build = candidates.find((c) => c.name === selectedBuild)
			if (build) {
				console.log(`Selected ${type}: ${build.name}`)
				fs.writeFileSync('/tmp/satellite-version-selection', build.uri)
				fs.writeFileSync('/tmp/satellite-version-selection-name', build.name)
			} else {
				console.error('Invalid selection!')
			}
		} else {
			console.error('No version was selected!')
		}
	}
}

async function runPrompt() {
	console.log('Warning: Downgrading to an older version can cause issues with the saved configuration not being compatible')

	let isOnBeta = true
	if (currentVersion) {
		try {
			const parsed = new semver.SemVer(currentVersion)
			isOnBeta = parsed.prerelease.length > 0 || parsed.build.length > 0
		} catch (_e) {
			// Ignore, not important
		}
	}

	console.log(`You are currently on "${currentVersion || 'Unknown'}"`)

	// TODO - restore this
	// if (currentBranch) {
	//     console.log(`You are currently on branch: ${currentBranch}`)
	// } else if (currentTag) {
	//     console.log(`You are currently on release: ${currentTag}`)
	// } else {
	//     console.log('Unable to determine your current version')
	// }

	const selectedType = await inquirer.select({
		message: 'What version do you want? ',
		choices: ['latest stable', 'latest beta', 'specific stable', 'specific beta', 'custom-url', 'cancel'],
		default: isOnBeta ? 'latest beta' : 'latest stable',
	})

	if (selectedType === 'custom-url') {
		console.log(
			'Warning: This must be an linux build of Companion for the correct architecture, or companion will not be able to launch afterwards',
		)
		const inputUrl = await inquirer.input({
			message: 'What build url?',
		})

		const confirm = await inquirer.confirm({
			message: `Are you sure you to download the build "${inputUrl}"?\nMake sure you trust the source.\nIf you don't know what you are doing you could break your SatellitePi installation`,
		})
		if (!confirm) {
			return runPrompt()
		} else {
			fs.writeFileSync('/tmp/satellite-version-selection', inputUrl)
			fs.writeFileSync('/tmp/satellite-version-selection-name', '')
		}
	} else if (!selectedType || selectedType === 'cancel') {
		console.error('No version was selected!')
	} else if (selectedType === 'latest beta') {
		selectBuildOfType('beta')
	} else if (selectedType === 'latest stable') {
		selectBuildOfType('stable')
	} else if (selectedType === 'specific beta') {
		chooseOfType('beta')
	} else if (selectedType === 'specific stable') {
		chooseOfType('stable')
	}
}

if (process.argv[2]) {
	selectBuildOfType(process.argv[2], process.argv[3])
} else {
	runPrompt()
}
