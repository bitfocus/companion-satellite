import fs from 'node:fs/promises'
import { format, resolveConfig } from 'prettier'
import { stringify } from 'yaml'

/**
 * Write openapi.yaml from the route definitions of the http api.
 * A test checks that this has been run after changing the api
 */

const SATELLITE_SPEC_PATH = './openapi.yaml'

const header = '# Generated from the http api by `yarn openapi:generate`, do not edit\n'

// Imported by url, as the tools are typechecked on their own, without the satellite sources
const { generateOpenApiSpec }: { generateOpenApiSpec: () => Promise<Record<string, unknown>> } = await import(
	new URL('../satellite/src/openapiSpec.ts', import.meta.url).href
)
const spec = await generateOpenApiSpec()
const prettierConfig = await resolveConfig(SATELLITE_SPEC_PATH)
await fs.writeFile(
	SATELLITE_SPEC_PATH,
	await format(header + stringify(spec, { lineWidth: 0 }), { ...prettierConfig, filepath: SATELLITE_SPEC_PATH }),
)
console.log(`Updated ${SATELLITE_SPEC_PATH}`)
