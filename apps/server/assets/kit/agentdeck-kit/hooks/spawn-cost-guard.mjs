#!/usr/bin/env node
// Keeps subagents on Sonnet by default: a spawn predicted to run on the top model with no stated reason is refused, one with a reason asks before it runs, and "agents without asking for N h" typed in chat lifts the question for single agents (max 24 h).
// Kit hook item: run by the event dispatcher (lib/run.mjs) or on its own; see lib/items.mjs.
import spawnCostGuard from './lib/spawn-cost-guard.mjs';
import { runIfMain, TOOLS } from './lib/items.mjs';

// The dispatcher applies this as updatedInput (a review lane gets the session model, Explore gets sonnet).
import { modelFill } from './lib/spawn-cost-guard.mjs';

export { modelFill };

export const hooks = { pre: { tools: TOOLS.SPAWN, run: spawnCostGuard } };

// `modelFill` rides on the module too: a standalone run reads it from there, and the guard stays
// silent on an Explore spawn counting on that fill.
await runIfMain(import.meta.url, 'spawn-cost-guard', { hooks, modelFill });
