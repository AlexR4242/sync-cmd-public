import { Card, Toast } from '@heroui/react';
import { AppShell } from './components/AppShell.js';
import { CommandPalette } from './components/CommandPalette.js';
import { ConfirmModal } from './components/ConfirmModal.js';
import { wt } from './i18n.js';
import { AppProvider, useApp } from './lib/appContext.js';
import { AccountPage, type AccountSection } from './pages/AccountPage.js';
import { ActivityPage } from './pages/ActivityPage.js';
import { LoginPage } from './pages/LoginPage.js';
import { OpsPage, type OpsSection } from './pages/OpsPage.js';
import { SetupPage } from './pages/SetupPage.js';
import { UsersPage } from './pages/UsersPage.js';
import { VaultContainer, type VaultTab } from './pages/VaultContainer.js';
import { VaultsPage } from './pages/VaultsPage.js';
import { setupToken } from './setupApi.js';
import { session } from './api.js';

function RouteView() {
  const { route } = useApp();

  if (route.page === 'setup' || (setupToken.value && !session.token)) {
    return <SetupPage />;
  }

  if (!session.token || route.page === 'login') {
    return <LoginPage />;
  }

  switch (route.page) {
    case 'vaults':
    case '':
      return <VaultsPage />;
    case 'activity':
      return <ActivityPage />;
    case 'users':
      return <UsersPage />;
    case 'ops':
      return <OpsPage section={(route.arg1 as OpsSection | undefined) ?? 'backups'} />;
    case 'account':
      return <AccountPage section={(route.arg1 as AccountSection | undefined) ?? 'security'} />;
    case 'vault':
      return route.arg1 ? (
        <VaultContainer
          id={route.arg1}
          rawTab={(route.arg2 as VaultTab | undefined) ?? 'devices'}
        />
      ) : (
        <VaultsPage />
      );
    default:
      return (
        <Card className="border border-border p-6">
          <h1 className="text-foreground text-lg font-semibold">{wt('nav.notFound')}</h1>
        </Card>
      );
  }
}

export function App() {
  return (
    <AppProvider>
      <AppShell>
        <RouteView />
      </AppShell>
      <ConfirmModal />
      <CommandPalette />
      <Toast.Provider placement="bottom end" />
    </AppProvider>
  );
}
