import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFile } from 'child_process'
import { createRequire } from 'module'
import { promisify } from 'util'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { parse, stringify } from 'yaml'
import { generateOpenApiSpec } from '../openapiSpec.js'

const repoRoot = path.resolve(import.meta.dirname, '../../..')
const specPath = path.join(repoRoot, 'openapi.yaml')
const baselinePath = path.join(repoRoot, 'satellite/openapi/SatelliteApi.baseline.yaml')
const ignorePath = path.join(repoRoot, 'satellite/openapi/SatelliteApi.breaking-ignore.txt')

const oasdiffPath = createRequire(import.meta.url).resolve('@oasdiff/oasdiff/bin/oasdiff.js')

/**
 * Check a spec for breaking changes from the baseline, other than the accepted ones
 */
async function findBreakingChanges(revisionPath: string): Promise<{ failed: boolean; output: string }> {
	const args = [oasdiffPath, 'breaking', '--flatten-allof', '--fail-on', 'ERR', '--format', 'singleline']
	args.push('--err-ignore', ignorePath, baselinePath, revisionPath)
	try {
		const { stdout } = await promisify(execFile)(process.execPath, args)
		return { failed: false, output: stdout }
	} catch (e: any) {
		if (e.code !== 1) throw e
		return { failed: true, output: `${e.stdout}${e.stderr}` }
	}
}

describe('openapi spec', () => {
	let generated: Record<string, any>
	let tmpDir: string

	beforeAll(async () => {
		generated = await generateOpenApiSpec()
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'satellite-openapi-test-'))
	})
	afterAll(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true })
	})

	it('matches the api, so `yarn openapi:generate` has been run after changing it', () => {
		expect(parse(fs.readFileSync(specPath, 'utf8'))).toEqual(generated)
	})

	it('makes no breaking changes from the baseline, other than the accepted ones', async () => {
		const result = await findBreakingChanges(specPath)

		// Each change is a line starting with its severity
		expect(result.output).not.toMatch(/^error/m)
		expect(result.failed).toBe(false)
	})

	it('reports a breaking change', async () => {
		// Check the comparison can fail, by removing a field which clients rely on
		const broken = structuredClone(generated)
		delete broken.paths['/config'].get.responses['200'].content['application/json'].schema.properties.host
		const brokenPath = path.join(tmpDir, 'broken.yaml')
		fs.writeFileSync(brokenPath, stringify(broken))

		const result = await findBreakingChanges(brokenPath)

		expect(result.failed).toBe(true)
		expect(result.output).toContain('GET /config')
	})
})
