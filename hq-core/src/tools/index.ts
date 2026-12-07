import { onlymonsterTools } from "./onlymonster.js";
import { moneyTools } from "./money.js";
import { teamTools } from "./team.js";
import { contentTools } from "./content.js";
import { businessTools } from "./business.js";
import { execTools } from "./exec.js";
import { workspaceTools } from "./workspaces.js";
import { payrollTools } from "./payroll.js";
import { insightTools } from "./insight.js";
import type { ToolSet } from "./common.js";

export type { ToolContext, ToolDef, ToolSet } from "./common.js";

const sets: ToolSet[] = [onlymonsterTools, moneyTools, teamTools, contentTools, businessTools, execTools, workspaceTools, payrollTools, insightTools];

/** Every tool hq-core serves. Each agent only sees the ones agents.json lists for it. */
export const TOOLS: ToolSet = {};
for (const set of sets) {
  for (const [name, def] of Object.entries(set)) {
    if (TOOLS[name]) throw new Error(`duplicate tool name ${name}`);
    TOOLS[name] = def;
  }
}
