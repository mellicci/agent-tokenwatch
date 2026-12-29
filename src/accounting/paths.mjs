import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';

// The accounting store lives beside the ledger and
// never inside it: one file per session, rebuilt from that session's own files,
// plus small notes the hooks and `tokenwatch run` append. The ledger's rows are
// not touched, so removing this one directory undoes everything it added.
export function accountingDir(config) {
  return path.join(path.dirname(config.dataFile), 'accounting');
}

export function sessionKey(agent, sessionId) {
  return `${agent}-${crypto.createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 24)}`;
}

export const recordFile = (config, agent, sessionId) => path.join(accountingDir(config), 'sessions', `${sessionKey(agent, sessionId)}.json`);
export const noteFile = (config, agent, sessionId) => path.join(accountingDir(config), 'notes', `${sessionKey(agent, sessionId)}.jsonl`);
export const runsDir = (config) => path.join(accountingDir(config), 'runs');
export const statusFile = (config) => path.join(accountingDir(config), 'status.json');
export const sweepStampFile = (config) => path.join(accountingDir(config), 'sweep-started');

// Whether a hook ever said anything of this session.
export const hasNote = (config, agent, sessionId) => fs.existsSync(noteFile(config, agent, sessionId));
