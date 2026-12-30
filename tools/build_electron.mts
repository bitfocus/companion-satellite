/* eslint-disable n/no-extraneous-import */
/* eslint-disable n/no-process-exit */
import { spawn } from 'child_process'
import { createRequire } from 'module'
import { fs, path, glob, usePowerShell, argv } from 'zx'
import electronBuilder from 'electron-builder'
import { fetchBuiltinSurfaceModules } from './fetch_builtin_modules.mts'
import { fetchNodejs, platformInfoFromStrings } from './fetch_nodejs.mts'
import { buildSurfaceThreadEntrypoint } from './build_thread.mts'

if (process.platform === 'win32') {
	usePowerShell() // to enable powershell
}

/** Sign a Windows binary with the script provided by the bitfocus/actions setup-windows-codesign step */
async function signWindowsFile(script: string, file: string): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		const child = spawn(
			'pwsh',
			[
				'-NoProfile',
				'-ExecutionPolicy',
				'Bypass',
				'-File',
				script,
				file,
				'-Description',
				'Bitfocus Companion Satellite',
			],
			{ stdio: 'inherit', timeout: 10 * 60 * 1000 },
		)
		child.on('error', reject)
		child.on('exit', (code, signal) => {
			if (code === 0) resolve()
			else reject(new Error(`Signing ${file} failed: ${code ?? signal}`))
		})
	})
}

const platform = argv._[0] || `${process.platform}-${process.arch}`

let platformInfo: { platform: string; arch: electronBuilder.Arch }
// let nodePreGypArgs: string[] = []

console.log(`Building for platform: ${platform}`)

if (platform === 'mac-x64' || platform === 'darwin-x64') {
	platformInfo = { platform: 'mac', arch: electronBuilder.Arch.x64 }
	// nodePreGypArgs = ['--target_platform=darwin', '--target_arch=x64', '--target_libc=unknown']
} else if (platform === 'mac-arm64' || platform === 'darwin-arm64') {
	platformInfo = { platform: 'mac', arch: electronBuilder.Arch.arm64 }
	// nodePreGypArgs = ['--target_platform=darwin', '--target_arch=arm64', '--target_libc=unknown']
} else if (platform === 'win-x64' || platform === 'win32-x64') {
	platformInfo = { platform: 'win', arch: electronBuilder.Arch.x64 }
	// nodePreGypArgs = ['--target_platform=win32', '--target_arch=x64', '--target_libc=unknown']
} else if (platform === 'win-arm64' || platform === 'win32-arm64') {
	platformInfo = { platform: 'win', arch: electronBuilder.Arch.arm64 }
	// nodePreGypArgs = ['--target_platform=win32', '--target_arch=arm64', '--target_libc=unknown']
} else if (platform === 'linux-x64') {
	platformInfo = { platform: 'linux', arch: electronBuilder.Arch.x64 }
	// nodePreGypArgs = ['--target_platform=linux', '--target_arch=x64', '--target_libc=glibc']
} else if (platform === 'linux-arm64') {
	platformInfo = { platform: 'linux', arch: electronBuilder.Arch.arm64 }
	// nodePreGypArgs = ['--target_platform=linux', '--target_arch=arm64', '--target_libc=glibc']
} else {
	console.error('Unknown platform')
	process.exit(1)
}

// Download Node.js binary for the target platform
const nodePlatformInfo = platformInfoFromStrings(
	platform.startsWith('win')
		? 'win32'
		: platform.startsWith('mac') || platform.startsWith('darwin')
			? 'darwin'
			: 'linux',
	platform.split('-').pop()!,
)
const nodeVersions = await fetchNodejs(nodePlatformInfo)

/** The machine type of a Windows (PE) binary, or null if it is not one */
async function readPeMachineType(file: string): Promise<number | null> {
	const handle = await fs.promises.open(file, 'r')
	try {
		const dosHeader = Buffer.alloc(64)
		const { bytesRead } = await handle.read(dosHeader, 0, 64, 0)
		if (bytesRead < 64 || dosHeader.toString('latin1', 0, 2) !== 'MZ') return null

		const peHeader = Buffer.alloc(6)
		const { bytesRead: peBytesRead } = await handle.read(peHeader, 0, 6, dosHeader.readUInt32LE(0x3c))
		if (peBytesRead < 6 || peHeader.toString('latin1', 0, 4) !== 'PE\0\0') return null

		return peHeader.readUInt16LE(4)
	} finally {
		await handle.close()
	}
}

/**
 * Remove any native binaries in a directory which are not Windows binaries for the target architecture. They can never
 * be loaded, and would otherwise be signed (which fails for non-Windows files) and shipped
 */
async function pruneNonWindowsBinaries(dirname: string): Promise<void> {
	// IMAGE_FILE_MACHINE_* values from the PE header
	const machineType = platformInfo.arch === electronBuilder.Arch.arm64 ? 0xaa64 : 0x8664

	// .so and .dylib (including versioned names, eg libfoo.so.1) are never Windows binaries, so are always removed
	const nativeFiles = await glob(['**/*.{node,dll,so,dylib}', '**/*.so.*'], {
		cwd: dirname,
		absolute: true,
		onlyFiles: true,
		dot: true,
	})
	let removed = 0
	for (const file of nativeFiles) {
		if ((await readPeMachineType(file)) !== machineType) {
			await fs.remove(file)
			removed++
		}
	}
	console.log(
		`Removed ${removed} of ${nativeFiles.length} native binaries not for ${electronBuilder.Arch[platformInfo.arch]} windows from ${dirname}`,
	)
}

// Download surface modules
let builtinSurfaceModulesDir = await fetchBuiltinSurfaceModules()
if (platformInfo.platform === 'win') {
	// electron-builder signs the extraResources as it copies them, so they must be pruned beforehand. The cache is
	// shared with builds for other platforms, so prune a copy of it
	const stagingDir = path.join(
		builtinSurfaceModulesDir,
		`../builtin-surfaces-win-${electronBuilder.Arch[platformInfo.arch]}`,
	)
	await fs.remove(stagingDir)
	await fs.copy(builtinSurfaceModulesDir, stagingDir)
	await pruneNonWindowsBinaries(stagingDir)
	builtinSurfaceModulesDir = stagingDir
}

// Build the surface-thread entrypoint bundle
console.log('Building surface thread entrypoint')
await buildSurfaceThreadEntrypoint()

// HACK: skip this as it is trying to rebuild everything from source and failing
// if (!platform) {
// 	// If for our own platform, make sure the correct deps are installed
// 	await $`electron-builder install-app-deps`
// }
// console.log('pregyp args:', nodePreGypArgs)

// For linux, the desktop installer needs the app icon at the root of the archive.
// electron-builder treats `assets/icon.png` as a build resource, so place a copy
// alongside the other `assets/linux` files (which get copied to the archive root).
if (platformInfo.platform === 'linux') {
	await fs.copy('./satellite/assets/icon.png', './satellite/assets/linux/icon.png')
}

// perform the electron build
await fs.remove('./electron-output')

// TODO: look into publishing a pre-signed NSIS bundle once (customNsisBinary/customNsisResources with url+checksum),
// instead of signing ~26 plugin files on every build. Signing every build is cheap but adds ~26 timestamp requests.
const codesignScript = process.env.BF_CODESIGN_SCRIPT
if (platformInfo.platform === 'win' && codesignScript) {
	// The installer unpacks the NSIS plugins (eg UAC.dll) to %TEMP% and loads them; Smart App Control blocks them
	// unless they are signed. Sign copies of the bundles electron-builder resolves, and point it at those.
	// Load app-builder-lib from electron-builder, so it is always the copy electron-builder uses
	const requireFromBuilder = createRequire(createRequire(import.meta.url).resolve('electron-builder'))
	const { getMakeNsisPath, getNsisPluginsPath } = requireFromBuilder(
		'app-builder-lib/out/toolsets/windows.js',
	) as typeof import('app-builder-lib/out/toolsets/windows.js')
	const nsisDir = (await getMakeNsisPath(undefined)).env?.NSISDIR
	if (!nsisDir) throw new Error('Unable to resolve the NSIS bundle')
	const nsisResourcesDir = path.dirname(await getNsisPluginsPath(undefined))

	const signedRoot = path.resolve('electron-output/.nsis-signed')
	const signedNsisDir = path.join(signedRoot, 'nsis')
	const signedResourcesDir = path.join(signedRoot, 'nsis-resources')
	await fs.copy(nsisDir, signedNsisDir)
	await fs.copy(nsisResourcesDir, signedResourcesDir)

	// Installers are built as unicode, so only the x86-unicode plugins are used
	const pluginFiles = await glob(['nsis/Plugins/x86-unicode/*.dll', 'nsis-resources/plugins/x86-unicode/*.dll'], {
		cwd: signedRoot,
		absolute: true,
		onlyFiles: true,
	})
	if (pluginFiles.length === 0) throw new Error('No NSIS plugins found to sign')
	for (const file of pluginFiles) {
		console.log(`Signing NSIS plugin ${file}`)
		await signWindowsFile(codesignScript, file)
	}

	process.env.ELECTRON_BUILDER_NSIS_DIR = signedNsisDir
	process.env.ELECTRON_BUILDER_NSIS_RESOURCES_DIR = signedResourcesDir
}

const options: electronBuilder.Configuration = {
	publish: [
		{
			provider: 'generic',
			publishAutoUpdate: false,
			url: 'https://api.bitfocus.io/v1/product/electron-updater/companion-satellite',
		},
	],
	productName: 'Companion Satellite',
	appId: 'remote.companion.bitfocus.no',
	npmRebuild: false,
	directories: {
		buildResources: 'assets/',
		output: '../electron-output/',
	},
	mac: {
		category: 'no.bitfocus.companion.remote',
		target: 'dmg',
		extendInfo: {
			LSBackgroundOnly: 1,
			LSUIElement: 1,
		},
		hardenedRuntime: true,
		gatekeeperAssess: false,
		entitlements: 'satellite/entitlements.mac.plist',
		entitlementsInherit: 'satellite/entitlements.mac.plist',
		icon: 'icon-macos-glass.icon',
		identity: process.env.CSC_LINK ? undefined : null, // Disable signing when CSC_LINK is not set
	},
	dmg: {
		artifactName: 'companion-satellite-${arch}.dmg',
	},
	win: {
		target: 'nsis',
		verifyUpdateCodeSignature: false, // Enabling this would need publishedName to be set, not sure if that is possible
		// electron-builder signs only .exe by default; unsigned native code is blocked by Smart App Control
		signExts: ['.node', '.dll'],
		signtoolOptions: {
			signingHashAlgorithms: ['sha256'],

			sign: async function sign(config) {
				// Without the signing script this is an unsigned build
				if (!codesignScript) return

				await signWindowsFile(codesignScript, config.path)
			},
		},
	},
	nsis: {
		createStartMenuShortcut: true,
		perMachine: true,
		oneClick: false,
		allowElevation: true,
		// elevate.exe is only for electron-updater, which we don't use; the installer elevates with the UAC plugin
		packElevateHelper: false,
		artifactName: 'companion-satellite-${arch}.exe',
		include: 'installer.nsh',
	},
	linux: {
		target: 'tar.gz',
		executableName: 'companion-satellite',
		artifactName: 'companion-satellite-${arch}.tar.gz',
		extraFiles: [
			{
				from: 'assets/linux',
				to: '.',
			},
		],
	},
	afterPack: async (context) => {
		// The unpacked node_modules are signed after this, so prune any binaries which can't be signed or loaded
		if (context.electronPlatformName === 'win32') {
			await pruneNonWindowsBinaries(path.join(context.appOutDir, 'resources/app.asar.unpacked'))
		}
	},
	files: ['**/*', 'assets/*', '!.nvmrc', '!.node_version', '!docs', '!samples', '!src', '!tools', '!pi-image'],
	asarUnpack: ['**/node_modules/@napi-rs/**', '**/node_modules/@julusian/**', 'dist/surface-entrypoint.mjs'],
	extraResources: [
		{
			from: '../webui/dist',
			to: 'webui',
		},
		{
			from: builtinSurfaceModulesDir,
			to: 'modules',
		},
		{
			from: '../assets/nodejs-versions.json',
			to: 'assets/nodejs-versions.json',
		},
		{
			from: './assets/icon.png',
			to: 'assets/icon.png',
		},
		{
			from: './assets/fonts',
			to: 'assets/fonts',
		},
		...nodeVersions.entries().map(([name, runtimeDir]) => ({
			from: runtimeDir,
			to: `node-runtimes/${name}`,
		})),
	],
	electronFuses: {
		runAsNode: false,
		enableCookieEncryption: false,
		enableNodeOptionsEnvironmentVariable: false,
		enableNodeCliInspectArguments: false,
		enableEmbeddedAsarIntegrityValidation: true,
		onlyLoadAppFromAsar: true,
		loadBrowserProcessSpecificV8Snapshot: false,
		grantFileProtocolExtraPrivileges: true, // UI is being loaded from file://
	},
}

const satellitePkgJsonPath = new URL('../satellite/package.json', import.meta.url)
const satellitePkgJsonStr = await fs.readFile(satellitePkgJsonPath)

const satellitePkgJson = JSON.parse(satellitePkgJsonStr.toString())
satellitePkgJson.updateChannel = process.env.EB_UPDATE_CHANNEL
console.log('Injecting update channel: ' + satellitePkgJson.updateChannel)

if (process.env.BUILD_VERSION) satellitePkgJson.version = process.env.BUILD_VERSION

await fs.writeFile(satellitePkgJsonPath, JSON.stringify(satellitePkgJson))

try {
	// perform the electron build
	await electronBuilder.build({
		targets: electronBuilder.Platform.fromString(platformInfo.platform).createTarget(null, platformInfo.arch),
		config: options,
		projectDir: 'satellite',
	})
} finally {
	// undo the changes made
	await fs.writeFile(satellitePkgJsonPath, satellitePkgJsonStr)
}
