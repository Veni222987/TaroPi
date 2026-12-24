import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerSubAgents } from "./sub-agents/index.ts";
import registerPlan from "./plan/index.ts";
import registerArchive from "./archive/index.ts";
import registerPermissions from "./permissions/index.ts";
import registerWebAccess from "./web-access/index.ts";
import registerAskUserQuestion from "./ask-user-question/index.ts";
import { registerAsk } from "./ask/index.ts";
import registerCompactTools from "pi-compact-tools/extensions/compact-tools.ts";
import { registerHudFeature } from "./hud-adapt.ts";
import { register as registerModelAlias } from "./model-alias/index.js";
import { register as registerPreamble } from "./preamble/index.ts";
import { registerAutoCompact } from "./auto-compact/index.ts";
import { registerFastResume } from "./fast-resume/index.ts";
import { openSubAgentView } from "./sub-agents/view.ts";

// registerTaroPi 注册 TaroPi 核心扩展。
export default function registerTaroPi(pi: ExtensionAPI): void {
  registerHudFeature(pi);
  registerPreamble(pi);

  const subAgents = registerSubAgents(pi);
  registerAskUserQuestion(pi);
  registerAsk(pi);
  if (subAgents) registerPlan(pi, subAgents);
  else registerPlan(pi);
  registerArchive(pi);
  if (subAgents) {
    registerFastResume(pi, {
      subAgents: {
        sessionFiles: () => subAgents.sessionFilesForCurrent(),
        findRun: (sessionPath) => subAgents.findRunBySessionFile(sessionPath),
        hasTrackedRuns: () => subAgents.hasTrackedRuns(),
        openView: (ctx, run) => openSubAgentView(ctx, subAgents, (run as { id: string }).id),
      },
    });
  } else {
    registerFastResume(pi);
  }
  registerPermissions(pi);
  registerWebAccess(pi);
  registerModelAlias(pi);
  registerAutoCompact(pi);
  registerCompactTools(pi);
}
