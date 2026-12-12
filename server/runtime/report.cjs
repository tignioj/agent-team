// Trusted Docker entry point. User content arrives as JSON for one request only.
const { createServer } = require('node:http');
const { createHash } = require('node:crypto');

function cells(line) {
  const values = [];
  let cell = '';
  let pipes = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && ['\\', '|'].includes(line[i + 1])) {
      cell += line[++i];
    } else if (ch === '|') {
      if (i) values.push(cell.trim());
      pipes++;
      cell = '';
    } else cell += ch;
  }
  if (cell) values.push(cell.trim());
  return pipes ? values : [];
}

// Only contiguous, rectangular pipe tables are eligible. Never silently
// truncate rows or infer missing values before computing aggregates.
function firstTable(lines) {
  let fence;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i - 1].trim();
    const marker = /^[\x60]{3,}|^~{3,}/.exec(line)?.[0];
    if (marker && !fence) { fence = marker; continue; }
    if (fence) {
      if (marker?.startsWith(fence) && marker === line) fence = null;
      continue;
    }
    if (!line.includes('|') || !lines[i].includes('-')) continue;
    const divider = cells(lines[i].trim());
    if (divider.length < 2 || !divider.every(cell => /^:?-+:?$/.test(cell))) continue;
    const columns = cells(line);
    if (columns.length !== divider.length) continue;
    if (columns.length > 16 || columns.some(c => c.length > 120)) return { issue: 'limit' };
    const rows = [];
    for (let j = i + 1; j < lines.length; j++) {
      const row = cells(lines[j].trim());
      if (!row.length) break;
      if (row.length !== columns.length) return { issue: 'shape' };
      if (rows.length === 1000) return { issue: 'limit' };
      rows.push(row);
    }
    if (rows.length) return { columns, rows };
  }
  return {};
}

// Fixed scale avoids rounding totals. Identifiers with leading zeros and
// mixed units stay text. Blank cells sort last and do not contribute.
function decimal(value) {
  const match = /^([+-]?)(0|[1-9]\d{0,11})(?:\.(\d{1,6}))?$/.exec(value);
  return match ? BigInt(match[1] + match[2] + (match[3] || '').padEnd(6, '0')) : null;
}

function format(value) {
  const digits = (value < 0n ? -value : value).toString().padStart(7, '0');
  const fraction = digits.slice(-6).replace(/0+$/, '');
  return (value < 0n ? '-' : '') + digits.slice(0, -6) + (fraction ? '.' + fraction : '');
}

function dashboard({ columns, rows }, { column, sort, descending, offset }, needle) {
  if (!columns || column >= columns.length || sort >= columns.length) return { invalid: true };
  const matches = rows.filter(row => !needle || row.some((cell, i) =>
    (column < 0 || column === i) && cell.toLowerCase().includes(needle)));
  const sums = columns.map((_, i) => {
    if (rows.some(row => row[i] && decimal(row[i]) == null)) return null;
    let total = null;
    for (const row of matches) {
      if (row[i]) total = (total ?? 0n) + decimal(row[i]);
    }
    return total === null ? null : format(total);
  });
  if (sort >= 0) {
    const collator = new Intl.Collator('zh-CN', { numeric: true });
    matches.sort((a, b) => {
      const x = a[sort], y = b[sort];
      if (!x || !y) return Number(!x) - Number(!y);
      const order = sums[sort] === null ? collator.compare(x, y) : Number(decimal(x) - decimal(y));
      return descending ? -order : order;
    });
  }
  return { columns, sums, count: rows.length, total: matches.length, offset, items: matches.slice(offset, offset + 10) };
}

function search(input) {
  const { content, q, section, offset } = input;
  const lines = content.split(/\r\n?|\n/);
  const needle = q.toLowerCase();
  const table = firstTable(lines);
  if (input.view === 'table') return dashboard(table, input, needle);
  const sections = [];
  const matches = [];
  let group = 0;
  let count = 0;
  for (const [index, line] of lines.entries()) {
    const text = line.trim();
    if (!text) continue;
    count++;
    const heading = /^#{1,6}\s+(.+)/.exec(text);
    if (heading && sections.length < 50) {
      group = index + 1;
      sections.push({ id: group, name: heading[1].slice(0, 80) });
    } else if (heading) group = 0;
    if (section && group !== section) continue;
    if (needle && !text.toLowerCase().includes(needle)) continue;
    matches.push({ line: index + 1, text });
  }
  return { sections, count, total: matches.length, offset, items: matches.slice(offset, offset + 10),
    has_table: !!table.columns, table_issue: table.issue };
}

function start() {
  createServer(async (req, res) => {
    try {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 500000) throw Error();
      }
      const input = JSON.parse(body);
      if (!input.health && createHash('sha256').update(input.content).digest('hex') !== process.argv[1]) throw Error();
      res.end(JSON.stringify(input.health ? { hash: process.argv[1] } : search(input)));
    } catch {
      res.writeHead(400).end();
    }
  }).listen(8080, '127.0.0.1');
}

module.exports = { start, search };
