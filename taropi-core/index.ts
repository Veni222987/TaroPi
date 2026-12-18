import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { register as registerSubAgents } from "./sub-agents/index.js";
import registerPlan from "./plan/index.js";
import registerArchive from "./archive/index.ts";
import registerPermissions from "./permissions/index.js";
import registerWebAccess from "./web-access/index.ts";
import registerAskUserQuestion from "./ask-user-question/index.ts";
import { registerAsk } from "./ask/index.ts";
import registerCompactTools from "pi-compact-tools/extensions/compact-tools.ts";
import { registerHudFeature } from "./hud-adapt.ts";
import { register as registerModelAlias } from "./model-alias/index.js";
import { register as registerPreamble } from "./preamble/index.ts";
import { registerAutoCompact } from "./auto-compact/index.ts";
import { registerFastResume } from "./fast-resume/index.ts";

// registerTaroPi 注册 TaroPi 核心扩展。
export default function registerTaroPi(pi: ExtensionAPI): void {
  registerHudFeature(pi);
  registerPreamble(pi);

  // registerSubAgents(pi);
  registerAskUserQuestion(pi);
  registerAsk(pi);
  registerPlan(pi);
  registerArchive(pi);
  registerFastResume(pi);
  registerPermissions(pi);
  registerWebAccess(pi);
  registerModelAlias(pi);
  registerAutoCompact(pi);
  registerCompactTools(pi);
}
