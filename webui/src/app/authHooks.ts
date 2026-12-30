import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import { useSatelliteApi } from '@/Api/Context'
import { useAuthToken } from '@/Api/authToken'
import type { ApiAuthStatus } from '@/Api/types'
import { AUTH_STATUS_QUERY_KEY } from './constants'

/** Whether the api needs a login, and who is logged in */
export function useAuthStatus(): UseQueryResult<ApiAuthStatus> {
	const api = useSatelliteApi()
	// Keyed by the token, so that logging in or out shows straight away
	const token = useAuthToken()
	return useQuery({
		queryKey: [AUTH_STATUS_QUERY_KEY, token],
		queryFn: api.getAuthStatus,
		refetchInterval: 10000,
		// The whole ui waits for this, so don't spend long retrying when Satellite can't be reached
		retry: 1,
	})
}

/**
 * Whether the ui may change anything: always in the desktop app, and otherwise unless logged in as a readonly account
 */
export function useCanEdit(): boolean {
	const api = useSatelliteApi()
	const status = useAuthStatus()
	if (!api.includeLogin) return true
	if (!status.data) return false
	return !status.data.authEnabled || status.data.account?.role === 'admin'
}
