import { JSX, ReactNode } from 'react'
import { cn } from '@/lib/utils'

/** The heading of a section of a tab. Every section uses this, so that the tabs look alike */
export function SectionHeading({
	title,
	description,
	action,
	className,
}: {
	title: string
	description?: ReactNode
	action?: ReactNode
	className?: string
}): JSX.Element {
	return (
		<div className={cn('mb-3 flex items-start justify-between gap-4', className)}>
			<div className="space-y-1">
				<h3 className="text-lg font-semibold">{title}</h3>
				{description ? <p className="text-sm text-muted-foreground">{description}</p> : null}
			</div>
			{action}
		</div>
	)
}
