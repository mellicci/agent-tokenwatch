import fs from 'node:fs';
import readline from 'node:readline';

// The two things cost reports take from the append-only ledger, in one pass:
// the status line's own cost per session (a second number, never added to the
// list price), and imported rows, for sessions that have no record.
export async function scanLedger(config) {
  const statusLine = new Map();
  const imported = [];
  if (!fs.existsSync(config.dataFile)) return { statusLine, imported };
  const lines = readline.createInterface({ input: fs.createReadStream(config.dataFile, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of lines) {
    const isImport = line.includes('"source":"import"');
    if (!isImport && !line.includes('"provider_reported"')) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (!event.session_id) continue;
    if (event.source === 'import') { imported.push(event); continue; }
    if (event.cost?.basis !== 'provider_reported') continue;
    const usd = event.cost.delta_usd ?? event.cost.amount_usd;
    if (!Number.isFinite(usd)) continue;
    if (!statusLine.has(event.session_id)) statusLine.set(event.session_id, []);
    statusLine.get(event.session_id).push([String(event.ts), usd]);
  }
  return { statusLine, imported };
}

const ID = Buffer.from('"session_id":"');

// The same two things for some sessions only: the file is searched, and only
// their lines are parsed. `ledgerOnly` when a session asked about, or one that
// began in one of `windows`, has history nowhere but in imported rows.
export async function scanLedgerFor(config, { ids, recorded, hasRecord, windows }) {
  const statusLine = new Map();
  let data;
  try { data = fs.readFileSync(config.dataFile); } catch (error) {
    return { statusLine, ledgerOnly: error.code !== 'ENOENT' };
  }
  const unrecorded = new Map();
  for (let at = data.indexOf(ID); at !== -1; at = data.indexOf(ID, at + ID.length)) {
    const from = at + ID.length;
    const sessionId = data.toString('utf8', from, data.indexOf(0x22, from));
    const asked = ids.has(sessionId);
    if (!asked) {
      if (!windows.length) continue;
      if (!unrecorded.has(sessionId)) unrecorded.set(sessionId, !hasRecord(sessionId));
      if (!unrecorded.get(sessionId)) continue;
    }
    const end = data.indexOf(0x0a, from);
    const line = data.toString('utf8', data.lastIndexOf(0x0a, at) + 1, end === -1 ? data.length : end);
    const isImport = line.includes('"source":"import"');
    if (!isImport && (!asked || !line.includes('"provider_reported"'))) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event.session_id !== sessionId) continue;
    if (event.source === 'import') {
      const ts = String(event.ts);
      if (asked ? !recorded.has(sessionId) : windows.some(([since, until]) => ts >= since && ts <= until)) return { statusLine, ledgerOnly: true };
      continue;
    }
    if (event.cost?.basis !== 'provider_reported') continue;
    const usd = event.cost.delta_usd ?? event.cost.amount_usd;
    if (!Number.isFinite(usd)) continue;
    if (!statusLine.has(sessionId)) statusLine.set(sessionId, []);
    statusLine.get(sessionId).push([String(event.ts), usd]);
  }
  return { statusLine, ledgerOnly: false };
}
