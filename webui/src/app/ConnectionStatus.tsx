import { useSatelliteApi } from '@/Api/Context'
import type { ApiEncryptionStatus, ApiStatusResponse } from '../Api/types.js'
import { useQuery } from '@tanstack/react-query'
import { CONNECTION_STATUS_QUERY_KEY } from './constants'
import { JSX } from 'react'
import { CheckCircle2, Loader2, AlertCircle, AlertTriangle, Lock, LockOpen, ShieldAlert, Hourglass } from 'lucide-react'
import { NonIdealState } from '@/components/NonIdealState'

export function ConnectionStatus(): JSX.Element {
	const api = useSatelliteApi()
	const status = useQuery({ queryKey: [CONNECTION_STATUS_QUERY_KEY], queryFn: api.getStatus, refetchInterval: 2000 })

	return (
		<>
			{status.isLoading ? (
				<NonIdealState
					icon={Loader2}
					title="Loading..."
					iconClassName="h-12 w-12 text-blue-500 animate-spin"
					titleClassName="text-lg text-blue-600 dark:text-blue-400"
				/>
			) : null}
			{status.error ? (
				<NonIdealState
					icon={AlertTriangle}
					title="Error"
					description={status.error.message || 'Unknown error'}
					iconClassName="h-12 w-12 text-red-500"
					titleClassName="text-lg text-red-600 dark:text-red-400"
				/>
			) : null}
			{status.data ? <ConnectionStatusData status={status.data} /> : null}
		</>
	)
}

interface ConnectionStatusDataProps {
	status: ApiStatusResponse
}
function ConnectionStatusData({ status }: ConnectionStatusDataProps) {
	if (status.companionUnsupportedApi) {
		return (
			<NonIdealState
				icon={AlertCircle}
				title="Incompatible Version"
				description={`Companion ${status.companionVersion ?? ''} is not supported`}
				iconClassName="h-12 w-12 text-red-500"
				titleClassName="text-lg text-red-600 dark:text-red-400"
			/>
		)
	} else if (status.encryption.error) {
		return (
			<NonIdealState
				icon={ShieldAlert}
				title={SECURITY_ERROR_TITLES[status.encryption.error.code] ?? 'Connection refused'}
				description={
					<SecurityErrorDescription
						error={status.encryption.error}
						pinned={!!status.encryption.pinnedServerFingerprint}
					/>
				}
				iconClassName="h-12 w-12 text-red-500"
				titleClassName="text-lg text-red-600 dark:text-red-400"
			/>
		)
	} else if (status.connected && status.encryption.state === 'encrypted' && status.encryption.approved === false) {
		return (
			<NonIdealState
				icon={Hourglass}
				title="Waiting for approval"
				description={
					<>
						Approve this satellite in Companion, under Surfaces &gt; Satellites.
						<br />
						Its fingerprint is {shortFingerprint(status.encryption.clientFingerprint)}
					</>
				}
				iconClassName="h-12 w-12 text-amber-500"
				titleClassName="text-lg text-amber-600 dark:text-amber-400"
			/>
		)
	} else if (status.connected) {
		return (
			<NonIdealState
				icon={CheckCircle2}
				title="Connected"
				description={
					<span className="flex flex-col items-center gap-1.5">
						<span>Companion {status.companionVersion}</span>
						<EncryptionDescription encryption={status.encryption} />
					</span>
				}
				iconClassName="h-12 w-12 text-green-500"
				titleClassName="text-lg text-green-600 dark:text-green-400"
			/>
		)
	} else {
		return (
			<NonIdealState
				icon={Loader2}
				title="Connecting..."
				description="Searching for Companion"
				iconClassName="h-12 w-12 text-blue-500 animate-spin"
				titleClassName="text-lg text-blue-600 dark:text-blue-400"
			/>
		)
	}
}

type SecurityError = NonNullable<ApiEncryptionStatus['error']>

const SECURITY_ERROR_TITLES: Record<SecurityError['code'], string> = {
	'server-key-mismatch': "Companion's key has changed",
	'no-common-protocol': 'No common encryption',
	'encryption-unavailable': 'Encryption not available',
	'handshake-failed': 'Encryption failed',
	rejected: 'Rejected by Companion',
}

/** What to do about each error, kept short enough to take in at a glance */
const SECURITY_ERROR_HINTS: Partial<Record<SecurityError['code'], string>> = {
	'server-key-mismatch': 'Reinstalled Companion? Update the pinned fingerprint below.',
	'no-common-protocol': 'Update Satellite or Companion.',
	'encryption-unavailable': 'Update Companion, or turn off encryption below.',
	rejected: 'This Satellite may be blocked in Companion.',
}

/** What went wrong and what to do about it. The error's message is meant for the log, so is only a fallback here */
function SecurityErrorDescription({ error, pinned }: { error: SecurityError; pinned: boolean }): JSX.Element {
	// The title says what happened, so this only says what to do about it
	const hint =
		// A pin also requires encryption
		error.code === 'encryption-unavailable' && pinned
			? 'Update Companion, or clear the pin and turn off encryption below.'
			: (SECURITY_ERROR_HINTS[error.code] ?? error.message)

	return (
		<span className="flex flex-col items-center gap-3">
			{error.expectedFingerprint && error.receivedFingerprint ? (
				<span className="grid grid-cols-[auto_auto] gap-x-3 gap-y-0.5 text-left text-xs">
					<span>Pinned</span>
					<span className="font-mono" title={error.expectedFingerprint}>
						{shortFingerprint(error.expectedFingerprint)}…
					</span>
					<span>Received</span>
					<span className="font-mono" title={error.receivedFingerprint}>
						{shortFingerprint(error.receivedFingerprint)}…
					</span>
				</span>
			) : null}
			<span>{hint}</span>
			<span className="text-xs">Retrying every 30 seconds</span>
		</span>
	)
}

/** The first 8 pairs of a fingerprint, for a quick visual check */
function shortFingerprint(fingerprint: string): string {
	return fingerprint.split(':').slice(0, 8).join(':')
}

function EncryptionDescription({ encryption }: { encryption: ApiEncryptionStatus }): JSX.Element | null {
	switch (encryption.state) {
		case 'encrypted':
			return (
				<span className="inline-flex items-center gap-1.5 text-green-700 dark:text-green-400">
					<Lock className="h-3.5 w-3.5" />
					Encrypted{encryption.pinnedServerFingerprint ? ', key pinned' : ''}
				</span>
			)
		case 'plaintext':
			return (
				<span
					className="inline-flex items-center gap-1.5 text-muted-foreground"
					title={
						encryption.serverEncryptionOptions === null
							? 'This Companion does not support encryption'
							: 'Companion offers no encryption this Satellite supports'
					}
				>
					<LockOpen className="h-3.5 w-3.5" />
					Not encrypted
				</span>
			)
		default:
			return null
	}
}
