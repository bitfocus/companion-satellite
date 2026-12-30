import net from 'net'
import os from 'os'
import type { onRequestAsyncHookHandler } from 'fastify'

/**
 * The http api has no authentication, so it relies on browsers keeping other websites away from it. Two checks are
 * needed for that:
 * - CSRF: browsers will send some requests (eg form posts) to other sites without asking. Those carry an `Origin`
 *   (or `Sec-Fetch-Site`) header naming the site they came from, so anything not from this server is rejected.
 * - DNS rebinding: a website can point its own hostname at this server, after which the browser treats this server as
 *   part of that website and lets it use the api freely. The `Host` header still names that website though, so only
 *   names which can belong to this machine are accepted. This can be turned off for anyone who uses another name.
 *
 * Neither affects other clients (eg Companion, curl or scripts), as they don't send these headers or use a hostname
 */

export type RestAccessDeniedCode = 'HOST_NOT_ALLOWED' | 'CROSS_ORIGIN'

export interface RestAccessDenied {
	code: RestAccessDeniedCode
	message: string
}

export interface RestAccessRequest {
	method: string
	/** The `Host` header */
	host: string | undefined
	/** The `Origin` header */
	origin: string | undefined
	/** The `Sec-Fetch-Site` header */
	secFetchSite: string | undefined
}

export interface RestAccessOptions {
	/** Accept any name in the `Host` header, rather than only those of this machine */
	allowAnyHost: boolean
	/** The hostname of this machine */
	machineHostname: string
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * Check whether a hostname (from a `Host` header) could be a name of this machine
 */
export function isAllowedHostname(hostname: string, machineHostname: string): boolean {
	// IPv6 addresses are wrapped in brackets, and a name may be written with the trailing dot of the dns root
	const name = hostname
		.toLowerCase()
		.replace(/^\[(.*)\]$/, '$1')
		.replace(/\.$/, '')

	// A website can't be given an ip address as its name, so these can't be used for rebinding
	if (net.isIP(name)) return true
	if (name === 'localhost') return true

	const machineName = machineHostname.toLowerCase().replace(/\.$/, '')
	const shortName = machineName.split('.')[0]
	return name === machineName || name === shortName || name === `${shortName}.local`
}

function parseHostHeader(host: string): string | null {
	try {
		return new URL(`http://${host}`).hostname
	} catch {
		return null
	}
}

function originMatchesHost(origin: string, host: string | undefined): boolean {
	if (!host) return false
	try {
		// The page is either served by this server over http, or through a reverse proxy which adds https. The Host
		// header names the server the browser connected to, so a proxy on another port keeps it for its own port.
		// Comparing whole origins also takes default ports into account. An opaque origin (eg a sandboxed iframe) is
		// sent as 'null', which fails to parse
		const pageOrigin = new URL(origin).origin
		return pageOrigin === new URL(`http://${host}`).origin || pageOrigin === new URL(`https://${host}`).origin
	} catch {
		return false
	}
}

/**
 * Check a request to the http api
 * @returns Why the request is refused, or null if it is allowed
 */
export function checkRestAccess(request: RestAccessRequest, options: RestAccessOptions): RestAccessDenied | null {
	if (!options.allowAnyHost && request.host) {
		const hostname = parseHostHeader(request.host)
		if (!hostname || !isAllowedHostname(hostname, options.machineHostname)) {
			const shortName = options.machineHostname.split('.')[0]
			return {
				code: 'HOST_NOT_ALLOWED',
				message:
					`Satellite was opened as "${hostname ?? request.host}", which is not one of its own names. ` +
					`Open it using its IP address or "${shortName}.local" instead, or turn on "Allow Any Hostname" in the settings.`,
			}
		}
	}

	if (!SAFE_METHODS.has(request.method.toUpperCase())) {
		// Either header is enough to refuse a request. Sec-Fetch-Site is 'none' when the user made the request directly
		const fromOtherSite =
			(request.origin !== undefined && !originMatchesHost(request.origin, request.host)) ||
			(request.secFetchSite !== undefined &&
				request.secFetchSite !== 'same-origin' &&
				request.secFetchSite !== 'none')
		if (fromOtherSite) {
			return { code: 'CROSS_ORIGIN', message: 'Requests from other websites are not allowed' }
		}
	}

	return null
}

function firstHeader(value: string | string[] | undefined): string | undefined {
	return (Array.isArray(value) ? value[0] : value) || undefined
}

/**
 * Fastify onRequest hook which refuses any request to the api that fails `checkRestAccess`.
 * Other routes (eg the web ui) are left alone, so that the ui can load and explain why the api is refused
 * @param allowAnyHost Whether any name is accepted in the `Host` header, checked for each request
 */
export function restAccessGuard(allowAnyHost: () => boolean): onRequestAsyncHookHandler {
	return async (request, reply) => {
		if (!request.routeOptions.url?.startsWith('/api/')) return

		const denied = checkRestAccess(
			{
				method: request.method,
				host: firstHeader(request.headers.host),
				origin: firstHeader(request.headers.origin),
				secFetchSite: firstHeader(request.headers['sec-fetch-site']),
			},
			{ allowAnyHost: allowAnyHost(), machineHostname: os.hostname() },
		)
		if (denied) {
			return reply.code(403).send({ statusCode: 403, error: 'Forbidden', ...denied })
		}
	}
}
