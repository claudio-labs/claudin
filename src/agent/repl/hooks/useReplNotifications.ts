// The REPL's notification hooks, moved out of REPL.tsx and called where they stood.
import { useInstallMessages } from 'src/platform/notifications/useInstallMessages.js';
import { useOfficialMarketplaceNotification } from 'src/plugins/hooks/useOfficialMarketplaceNotification.js';
import { useSettingsErrors } from 'src/platform/notifications/useSettingsErrors.js';
import { useMcpConnectivityStatus } from 'src/platform/notifications/useMcpConnectivityStatus.js';
import { useAutoModeUnavailableNotification } from 'src/platform/notifications/useAutoModeUnavailableNotification.js';
import { useLspInitializationNotification } from 'src/platform/notifications/useLspInitializationNotification.js';
import { usePluginInstallationStatus } from 'src/platform/notifications/usePluginInstallationStatus.js';
import { usePluginAutoupdateNotification } from 'src/platform/notifications/usePluginAutoupdateNotification.js';
import { useProviderUsageWarning } from 'src/platform/notifications/useProviderUsageWarning.js';
import { useDeprecationWarningNotification } from 'src/platform/notifications/useDeprecationWarningNotification.js';
import { useNpmDeprecationNotification } from 'src/platform/notifications/useNpmDeprecationNotification.js';
import { useIDEStatusIndicator } from 'src/platform/notifications/useIDEStatusIndicator.js';
import { useModelMigrationNotifications } from 'src/platform/notifications/useModelMigrationNotifications.js';
import { useTeammateLifecycleNotification } from 'src/platform/notifications/useTeammateShutdownNotification.js';
import { useFastModeNotification } from 'src/platform/notifications/useFastModeNotification.js';
import type { IDESelection } from 'src/platform/ide/useIdeSelection.js';
import type { IDEExtensionInstallationStatus } from 'src/platform/ide/ide.js';
import type { MCPServerConnection } from 'src/mcp/types.js';

// The real module behind this import was never carried into this fork (see the
// .d.ts stub comments in its directory); `typeof import(...)` can't type it
// since the stub exports a placeholder name, not the real one, so the shape is
// written out by hand instead, matching the always-used dummy fallback below.
const useAntOrgWarningNotification: () => void = () => { };

type ReplNotificationsDeps = {
  ideSelection: IDESelection | undefined;
  mcpClients: MCPServerConnection[];
  ideInstallationStatus: IDEExtensionInstallationStatus | null;
  mainLoopModel: string;
};

export function useReplNotifications({
  ideSelection,
  mcpClients,
  ideInstallationStatus,
  mainLoopModel
}: ReplNotificationsDeps): void {
  // notifications
  useModelMigrationNotifications();
  useIDEStatusIndicator({
    ideSelection,
    mcpClients,
    ideInstallationStatus
  });
  useMcpConnectivityStatus({
    mcpClients
  });
  useAutoModeUnavailableNotification();
  usePluginInstallationStatus();
  usePluginAutoupdateNotification();
  useSettingsErrors();
  useProviderUsageWarning();
  useFastModeNotification();
  useDeprecationWarningNotification(mainLoopModel);
  useNpmDeprecationNotification();
  useAntOrgWarningNotification();
  useInstallMessages();
  useOfficialMarketplaceNotification();
  useLspInitializationNotification();
  useTeammateLifecycleNotification();
}
