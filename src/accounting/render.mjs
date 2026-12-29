const count = (value) => (value === null || value === undefined ? 'unknown' : value.toLocaleString('en-US'));
const usd = (value) => (value === null || value === undefined ? 'unknown' : `$${value.toFixed(value < 10 ? 4 : 2)}`);
export const AS_OF_READING = 'as of the reading: a session is still running, this may grow';
const unknownLine = (item) => `unknown: ${item.reason} ${item.model ? `${item.model} ` : ''}x${item.count}`;

export function formatCost(report) {
  const lines = [
    `${report.sessions} sessions, ${report.answers} answers`,
    `list price: ${usd(report.usd)}${report.usd === null || report.complete ? '' : report.as_of_reading ? ` (${AS_OF_READING})` : ' (incomplete, see unknown)'}  (prices ${report.price_version})`,
    ...(report.status_line_usd === null ? [] : [`status line's own cost: ${usd(report.status_line_usd)} (the same spend as the agent saw it, not added to the list price), covers ${report.status_line_coverage.sessions} of ${report.status_line_coverage.of} sessions`]),
    `tokens: input ${count(report.tokens.input)}, cache read ${count(report.tokens.cache_read)}, cache write ${count(report.tokens.cache_write)}, output ${count(report.tokens.output)}`,
    ...report.models.map((row) => `  ${row.model}: ${usd(row.usd)}, ${row.answers} answers${row.unpriced ? ` (${row.unpriced})` : ''}`),
    `linked: ${Object.entries(report.linked).filter(([, n]) => n).map(([how, n]) => `${how} ${n}`).join(', ') || 'none'}`,
    ...report.unknown.map(unknownLine)
  ];
  return `${lines.join('\n')}\n`;
}

export function formatAgents(report) {
  const rows = report.kind === 'agents' ? report.agents : [report];
  const lines = rows.map((row) => `${row.agent_id}${row.agent_type ? ` (${row.agent_type})` : ''}: ${usd(row.usd)}, ${row.answers} answers, ${row.first_ts ?? '-'} to ${row.last_ts ?? '-'}${row.includes ? `, with ${row.includes.length} nested` : ''}${row.complete ? '' : row.as_of_reading ? ` (${AS_OF_READING})` : ' (incomplete)'}`);
  if (report.total) lines.push(`total: ${usd(report.total.usd)}, ${report.total.answers} answers`);
  lines.push(`list price (prices ${report.price_version})`, ...report.unknown.map(unknownLine));
  return `${lines.join('\n')}\n`;
}

export function formatTree(report) {
  const lines = [];
  const walk = (node, indent) => {
    const name = node.kind === 'session' ? `session ${node.id}` : `${node.agent_type ?? 'subagent'} ${node.id}`;
    const nested = node.children.length ? ` (own ${usd(node.own.usd)})` : '';
    lines.push(`${indent}${name}: ${usd(node.total.usd)}${nested}, ${node.total.answers} answers${node.models?.length ? `, ${node.models.join(' + ')}` : ''}${node.how === 'session' ? '' : `, ${node.how}`}`);
    for (const child of node.children) walk(child, `${indent}  `);
  };
  if (report.tree) walk(report.tree, '');
  lines.push(`list price (prices ${report.price_version})${report.as_of_reading ? ` (${AS_OF_READING})` : ''}`, ...report.unknown.map(unknownLine));
  return `${lines.join('\n')}\n`;
}
