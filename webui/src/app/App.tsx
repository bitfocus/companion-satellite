import { Card, CardContent } from '@/components/ui/card'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { AppContent } from './Content'
import { JSX } from 'react'
import { ShieldAlert } from 'lucide-react'
import { useHostNotAllowed } from '@/Api/hostNotAllowed'

export function App(): JSX.Element {
	const hostNotAllowed = useHostNotAllowed()

	return (
		<div className="flex min-h-svh flex-col items-center justify-center gap-6 bg-muted p-3 sm:p-6 md:p-10">
			<div className="flex w-full max-w-2xl flex-col gap-4 sm:gap-6 grow my-4 sm:my-10">
				<a href="#" className="flex items-center gap-2 self-center font-medium text-2xl sm:text-3xl">
					<img src="/icon.png" alt="Companion Satellite" className="h-12 w-12 sm:h-16 sm:w-16 mr-1" />
					Companion Satellite
					<span className="text-xs bg-muted-foreground/10 text-muted-foreground px-2 py-1 rounded-full">
						v{__APP_VERSION__}
					</span>
				</a>
				<Card className="grow">
					{hostNotAllowed ? <HostNotAllowedNotice message={hostNotAllowed} /> : <AppContent hasPageHeader={true} />}
				</Card>
			</div>
		</div>
	)
}

/**
 * Shown in place of everything else when Satellite refuses to be configured through the hostname this was opened with
 */
function HostNotAllowedNotice({ message }: { message: string }): JSX.Element {
	return (
		<CardContent>
			<Alert variant="destructive">
				<ShieldAlert />
				<AlertTitle>Satellite can't be configured through this address</AlertTitle>
				<AlertDescription>
					<p>{message}</p>
					<p>
						This protects against DNS rebinding. Turn on "Allow Any Hostname" if you access Satellite through a reverse
						proxy or another DNS name.
					</p>
				</AlertDescription>
			</Alert>
		</CardContent>
	)
}
