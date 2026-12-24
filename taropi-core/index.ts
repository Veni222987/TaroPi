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
import { RenderRegistry, wrapPiWithRegistry } from "./sub-agents/render-registry.ts";

// registerTaroPi 注册 TaroPi 核心扩展。
export default function registerTaroPi(pi: ExtensionAPI): void {
  const registry = new RenderRegistry();
  const wrappedPi = wrapPiWithRegistry(pi, registry);
  registerHudFeature(wrappedPi);
  registerPreamble(wrappedPi);

  const subAgents = registerSubAgents(wrappedPi);
  registerAskUserQuestion(wrappedPi);
  registerAsk(wrappedPi);
  if (subAgents) registerPlan(wrappedPi, subAgents);
  else registerPlan(wrappedPi);
  registerArchive(wrappedPi);
  if (subAgents) {
    registerFastResume(wrappedPi, {
      subAgents: {
        sessionFiles: () => subAgents.sessionFilesForCurrent(),
        findRun: (sessionPath) => subAgents.findRunBySessionFile(sessionPath),
        hasTrackedRuns: () => subAgents.hasTrackedRuns(),
        openView: (ctx, run) => openSubAgentView(ctx, subAgents, (run as { id: string }).id, { registry }),
      },
    });
  } else {
    registerFastResume(wrappedPi);
  }
  registerPermissions(wrappedPi);
  registerWebAccess(wrappedPi);
  registerModelAlias(wrappedPi);
  registerAutoCompact(wrappedPi);
  registerCompactTools(wrappedPi);
}
