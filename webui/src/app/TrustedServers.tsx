import { useSatelliteApi } from '@/Api/Context'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { LoadingState, ErrorState } from '@/components/LoadState'
import { JSX } from 'react'
import { Button } from '@/components/ui/button'
import { SectionHeading } from '@/components/SectionHeading'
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
			<SectionHeading
				title="Trusted Companions"
				description="The Companion installations whose keys are pinned. Satellite refuses to connect to one of these addresses if its key changes. Forget a Companion if it was reinstalled or its key was regenerated."
			/>

			{servers.isLoading ? <LoadingState /> : null}
			{servers.error ? <ErrorState title="Couldn't load the trusted Companions" error={servers.error} /> : null}
			{remove.error ? <ErrorState title="Couldn't forget the Companion" error={remove.error} /> : null}

			{servers.data?.length === 0 ? (
				<p className="text-sm text-muted-foreground">No Companion keys are pinned</p>
			) : null}

			{servers.data?.length ? (
				<ul className="divide-y rounded-lg border">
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
