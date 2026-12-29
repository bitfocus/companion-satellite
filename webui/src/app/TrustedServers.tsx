import { useSatelliteApi } from '@/Api/Context'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { JSX } from 'react'
import { Button } from '@/components/ui/button'
import { CONNECTION_CONFIG_QUERY_KEY, CONNECTION_STATUS_QUERY_KEY, TRUSTED_SERVERS_QUERY_KEY } from './constants'

function formatTime(ms: number | null): string {
	return ms ? new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'never'
}

/** The Companions whose keys are pinned, so that they can be checked and forgotten */
export function TrustedServers(): JSX.Element {
	const api = useSatelliteApi()
	const queryClient = useQueryClient()
	const servers = useQuery({
		queryKey: [TRUSTED_SERVERS_QUERY_KEY],
		queryFn: api.trustedServers,
		refetchInterval: 5000,
	})

	const remove = useMutation({
		mutationFn: api.removeTrustedServer,
		onSettled: async () => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: [TRUSTED_SERVERS_QUERY_KEY] }),
				queryClient.invalidateQueries({ queryKey: [CONNECTION_CONFIG_QUERY_KEY] }),
				queryClient.invalidateQueries({ queryKey: [CONNECTION_STATUS_QUERY_KEY] }),
			])
		},
	})

	return (
		<div>
			<h3 className="text-2xl font-bold dark:text-white">Trusted Companions</h3>
			<p className="text-sm text-gray-500 p-1">
				The Companion installations whose keys are pinned. Satellite refuses to connect to one of these addresses if its
				key changes. Forget a Companion if it was reinstalled or its key was regenerated.
			</p>

			{servers.error ? <p>Error: {servers.error.message.toString()}</p> : null}
			{remove.error ? <p>Error: {remove.error.message.toString()}</p> : null}

			{servers.data?.length === 0 ? (
				<p className="text-sm text-muted-foreground p-1">No Companion keys are pinned</p>
			) : null}

			{servers.data?.length ? (
				<ul className="mt-2 divide-y rounded-lg border">
					{servers.data.map((server) => (
						<li key={server.address} className="flex items-start gap-4 px-3 py-2.5">
							<div className="min-w-0 flex-1 space-y-1">
								<p className="font-mono text-sm font-medium break-all">{server.address}</p>
								<p className="font-mono text-xs text-muted-foreground break-all">{server.fingerprint}</p>
								<p className="text-xs text-muted-foreground">
									Pinned {server.source === 'first-use' ? 'on first connection' : 'manually'},{' '}
									{formatTime(server.addedAt)} · Last connected {formatTime(server.lastConnectedAt)}
								</p>
							</div>
							<Button
								type="button"
								variant="outline"
								size="sm"
								disabled={remove.isPending}
								onClick={() => remove.mutate(server.address)}
							>
								Forget
							</Button>
						</li>
					))}
				</ul>
			) : null}
		</div>
	)
}
