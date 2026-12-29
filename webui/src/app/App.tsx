import { Card, CardContent } from '@/components/ui/card'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { AppContent } from './Content'
import { JSX } from 'react'
import { ShieldAlert } from 'lucide-react'
import { useHostNotAllowed } from '@/Api/hostNotAllowed'

export function App(): JSX.Element {
	const hostNotAllowed = useHostNotAllowed()

	return (
		<div className="flex min-h-svh flex-col items-center justify-center gap-6 bg-muted p-6 md:p-10">
			<div className="flex w-full max-w-2xl flex-col gap-6 grow my-10">
				<a href="#" className="flex items-center gap-2 self-center font-medium text-3xl">
					<img src="/icon.png" alt="Companion Satellite" className="h-16 w-16 mr-1" />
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
						This protects Satellite from websites which try to change its settings. Only turn on "Allow Any Hostname" if
						you always access it through a name of your own.
					</p>
				</AlertDescription>
			</Alert>
		</CardContent>
	)
}
