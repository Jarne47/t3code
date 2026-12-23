#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
(
  cd packages/contracts
  vp env exec --node 24 -- vp test run src/settings.test.ts src/keybindings.test.ts
)
(
  cd apps/web
  vp env exec --node 24 -- vp test run --project unit src/keybindings.test.ts src/components/Sidebar.logic.test.ts src/components/Sidebar.drag.test.ts src/components/settings/KeybindingsSettings.logic.test.ts src/components/settings/settingsSearch.test.ts
)

env -u ELECTRON_RUN_AS_NODE vp env exec --node 24 -- vp test run apps/desktop/src/app/DesktopEnvironment.test.ts apps/desktop/src/app/DesktopUserData.test.ts scripts/build-desktop-artifact.test.ts

vp env exec --node 24 -- vp test run packages/client-runtime/src/state/threadList.test.ts apps/server/src/project/AgentSessionImporter.test.ts apps/server/src/claudeModelOptions.test.ts apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.test.ts packages/provider-core/src/server/maintenanceResolver.test.ts apps/server/src/provider/providerMaintenanceRunner.test.ts
vp env exec --node 24 -- vp test run apps/server/src/project/AgentSessionScanner.test.ts -t recentThreads
# Format, lint and type errors in one pass; upstream dropped the per-package typecheck tasks.
vp env exec --node 24 -- vp run check apps/web apps/desktop apps/server packages/client-runtime packages/contracts
