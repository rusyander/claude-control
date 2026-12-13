#!/usr/bin/env node
// Says once when a session's or a subagent's turns were answered by a weaker model than the one it ran on (a silent safety-classifier fallback).
// Kit hook item: run by the event dispatcher (lib/run.mjs) or on its own; see lib/items.mjs.
import modelFallbackHint from './lib/prompt/model-fallback-hint.mjs';
import { runIfMain } from './lib/items.mjs';

export const hooks = { prompt: modelFallbackHint };

await runIfMain(import.meta.url, 'model-fallback-hint', { hooks });
