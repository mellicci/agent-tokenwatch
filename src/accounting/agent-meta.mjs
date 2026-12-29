import fs from 'node:fs';
import { identifierOrUndefined } from '../privacy.mjs';

// Of a sub-agent's meta file: its type, its parent and its depth. The rest of
// it is free text and is never taken.
export function agentMeta(file) {
  try {
    const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
    const out = {};
    const type = identifierOrUndefined(meta.agentType);
    const parent = identifierOrUndefined(meta.parentAgentId);
    if (type) out.type = type;
    if (parent) out.parent = parent;
    if (Number.isInteger(meta.spawnDepth)) out.depth = meta.spawnDepth;
    return out;
  } catch {
    return {};
  }
}
