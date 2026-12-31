import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { CardContent, CardHeader } from '@/components/ui/card'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ConnectionTab } from './ConnectionTab'
import { ConnectedSurfacesTab } from './ConnectedSurfacesTab'
import { SurfacePluginsTab } from './SurfacePluginsTab'
import { AboutTab } from './AboutTab'
import { SecurityTab } from './SecurityTab'
import { SettingsTab } from './SettingsTab'
import { UpdateNotice } from './UpdateNotice'
import { AccountsTab } from './AccountsTab'
import { AuthGate, AuthNotice } from './AuthGate'
import { useAuthStatus, useCanEdit } from './authHooks'
import { MyErrorBoundary } from '@/Util/ErrorBoundary'
import { JSX, useEffect, useState } from 'react'

const queryClient = new QueryClient()

const TABS = ['connection', 'connected-surfaces', 'surface-plugins', 'security', 'settings', 'accounts', 'about']
const DEFAULT_TAB = 'connection'

// On a phone the tabs wrap into rows of four, as they don't fit on one line
const TAB_TRIGGER_CLASS = 'h-8 basis-[calc(25%-2px)] sm:basis-auto sm:h-[calc(100%-1px)] sm:flex-auto'

function getTabFromHash(): string {
	const tab = window.location.hash.slice(1)
	return TABS.includes(tab) ? tab : DEFAULT_TAB
}

/**
 * @param hasPageHeader Whether the page already shows the app name and version above this
 */
export function AppContent({ hasPageHeader }: { hasPageHeader: boolean }): JSX.Element {
	return (
		<QueryClientProvider client={queryClient}>
			<AuthGate>
				<AppTabs hasPageHeader={hasPageHeader} />
			</AuthGate>
		</QueryClientProvider>
	)
}

function AppTabs({ hasPageHeader }: { hasPageHeader: boolean }): JSX.Element {
	// A readonly account can look at everything apart from the accounts, but change nothing
	const canEdit = useCanEdit()
	// Only removed for a readonly account, so that logging in again (eg after the session expired) keeps what was typed
	const isReadonly = useAuthStatus().data?.account?.role === 'readonly'

	// The tab is reflected in the url hash, so that the desktop app can open a specific tab (eg about from the tray)
	const [tab, setTab] = useState(getTabFromHash)
	useEffect(() => {
		const onHashChange = () => setTab(getTabFromHash())
		window.addEventListener('hashchange', onHashChange)
		return () => window.removeEventListener('hashchange', onHashChange)
	}, [])

	const changeTab = (newTab: string) => {
		setTab(newTab)
		// Replace rather than push, so the tabs don't fill the history, and so this doesn't fire hashchange
		window.history.replaceState(null, '', `#${newTab}`)
	}

	return (
		<>
			<Tabs value={tab} onValueChange={(value) => changeTab(String(value))}>
				<CardHeader className="text-center pb-3">
					<MyErrorBoundary>
						<UpdateNotice />
					</MyErrorBoundary>
					<MyErrorBoundary>
						<AuthNotice />
					</MyErrorBoundary>
					<TabsList className="flex-wrap group-data-horizontal/tabs:h-auto sm:flex-nowrap sm:group-data-horizontal/tabs:h-9 w-full">
						<TabsTrigger className={TAB_TRIGGER_CLASS} value="connection">
							Connection
						</TabsTrigger>
						<TabsTrigger className={TAB_TRIGGER_CLASS} value="connected-surfaces">
							Surfaces
						</TabsTrigger>
						<TabsTrigger className={TAB_TRIGGER_CLASS} value="surface-plugins">
							Plugins
						</TabsTrigger>
						<TabsTrigger className={TAB_TRIGGER_CLASS} value="security">
							Security
						</TabsTrigger>
						{canEdit ? (
							<TabsTrigger className={TAB_TRIGGER_CLASS} value="accounts">
								Accounts
							</TabsTrigger>
						) : null}
						<TabsTrigger className={TAB_TRIGGER_CLASS} value="settings">
							Settings
						</TabsTrigger>
						<TabsTrigger className={TAB_TRIGGER_CLASS} value="about">
							About
						</TabsTrigger>
					</TabsList>
				</CardHeader>
				<CardContent>
					{/* Disabling the fieldset disables every control in it, so a readonly account can't try to change anything */}
					<fieldset disabled={!canEdit} className="contents">
						<TabsContent value="connection">
							<ConnectionTab />
						</TabsContent>
						<TabsContent value="connected-surfaces">
							<ConnectedSurfacesTab />
						</TabsContent>
						<TabsContent value="surface-plugins">
							<SurfacePluginsTab />
						</TabsContent>
						<TabsContent value="security">
							<SecurityTab />
						</TabsContent>
						<TabsContent value="settings">
							<MyErrorBoundary>
								<SettingsTab />
							</MyErrorBoundary>
						</TabsContent>
						{!isReadonly ? (
							<TabsContent value="accounts">
								<MyErrorBoundary>
									<AccountsTab />
								</MyErrorBoundary>
							</TabsContent>
						) : null}
					</fieldset>
					<TabsContent value="about">
						<MyErrorBoundary>
							<AboutTab showBranding={!hasPageHeader} />
						</MyErrorBoundary>
					</TabsContent>
				</CardContent>
			</Tabs>
		</>
	)
}
