import { useForm } from '@tanstack/react-form'
import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import type { ApiConfigData, ApiConfigDataUpdate, ApiStatusResponse } from '../Api/types.js'
import { useSatelliteApi } from '@/Api/Context.js'
import { CONNECTION_CONFIG_QUERY_KEY, CONNECTION_STATUS_QUERY_KEY, TRUSTED_SERVERS_QUERY_KEY } from './constants.js'

/**
 * A form for some of the config. Each tab has its own, and saving one only sends its own fields,
 * so that it doesn't overwrite changes made elsewhere since the page loaded
 * @param prepareUpdate Adjust the update before it is sent. `isChanged` tells whether the user changed a field since the
 * form was loaded or saved
 */
// eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types -- the form type is inferred by useForm, and is too long to write out
export function useConfigForm(
	config: ApiConfigData,
	fields: readonly (keyof ApiConfigData)[],
	prepareUpdate?: (update: ApiConfigDataUpdate, isChanged: (field: keyof ApiConfigData) => boolean) => void,
) {
	const api = useSatelliteApi()
	const queryClient = useQueryClient()

	const form = useForm({
		defaultValues: config,
		onSubmit: async ({ value }) => {
			const update: Record<string, unknown> = {}
			for (const field of fields) update[field] = value[field]
			prepareUpdate?.(update, (field) => !!form.getFieldMeta(field)?.isDirty)

			const savedData = await api.saveConfig(update)

			form.reset(savedData)
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: [CONNECTION_CONFIG_QUERY_KEY] }),
				queryClient.invalidateQueries({ queryKey: [CONNECTION_STATUS_QUERY_KEY] }),
				queryClient.invalidateQueries({ queryKey: [TRUSTED_SERVERS_QUERY_KEY] }),
			])
		},
	})
	return form
}

export function useConnectionStatus(): UseQueryResult<ApiStatusResponse> {
	const api = useSatelliteApi()
	return useQuery({ queryKey: [CONNECTION_STATUS_QUERY_KEY], queryFn: api.getStatus, refetchInterval: 2000 })
}
