import { MyErrorBoundary } from '@/Util/ErrorBoundary'
import { ConnectionStatus } from './ConnectionStatus'
import { ConnectionConfig } from './ConnectionConfig'
import { JSX } from 'react'

export function ConnectionTab(): JSX.Element {
	return (
		<div className="space-y-6">
			<MyErrorBoundary>
				<ConnectionStatus />
			</MyErrorBoundary>

			<MyErrorBoundary>
				<ConnectionConfig />
			</MyErrorBoundary>
		</div>
	)
}
