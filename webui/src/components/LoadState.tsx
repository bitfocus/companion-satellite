import { JSX } from 'react'
import { AlertCircle, Loader2 } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'

/** Shown while a section's data loads */
export function LoadingState(): JSX.Element {
	return (
		<p className="flex items-center gap-2 py-2 text-sm text-muted-foreground">
			<Loader2 className="size-4 animate-spin" />
			Loading…
		</p>
	)
}

/** Shown when a section's data couldn't be loaded or saved */
export function ErrorState({ title, error }: { title: string; error: Error }): JSX.Element {
	return (
		<Alert variant="destructive" className="my-2">
			<AlertCircle />
			<AlertTitle>{title}</AlertTitle>
			<AlertDescription>{error.message || 'Unknown error'}</AlertDescription>
		</Alert>
	)
}
