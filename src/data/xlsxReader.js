// Minimal, dependency-light .xlsx reader (unzip + XML).
// Handles namespaced XML (x:worksheet), absolute or relative part paths,
// shared strings, inline strings and numbers. Returns { sheetName: rows[][] }.
import { readFileSync } from 'node:fs';
import { unzipSync, strFromU8 } from 'fflate';
import { XMLParser } from 'fast-xml-parser';

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  removeNSPrefix: true,
  parseTagValue: false,
  trimValues: false,
  isArray: (name) => ['sheet', 'Relationship', 'row', 'c', 'si', 'r'].includes(name),
});

const arr = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const text = (node) => {
  if (node == null) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if ('#text' in node) return String(node['#text']);
  if (node.t != null) return text(node.t);
  if (node.r) return arr(node.r).map((r) => text(r.t)).join(''); // rich text runs
  return '';
};

function colIndex(ref) {
  const letters = ref.replace(/\d+/g, '');
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export function readXlsx(path) {
  const files = unzipSync(readFileSync(path));
  const get = (p) => {
    const key = p.replace(/^\//, '');
    const f = files[key];
    if (!f) throw new Error(`xlsx part missing: ${key}`);
    return parser.parse(strFromU8(f).replace(/^\uFEFF/, ''));
  };
  const resolve = (target) => (target.startsWith('/') ? target.slice(1) : `xl/${target}`);

  const wb = get('xl/workbook.xml').workbook;
  const rels = Object.fromEntries(arr(get('xl/_rels/workbook.xml.rels').Relationships.Relationship).map((r) => [r['@Id'], r]));

  const ssRel = Object.values(rels).find((r) => r['@Type'].endsWith('/sharedStrings'));
  const shared = ssRel && files[resolve(ssRel['@Target'])] ? arr(get(resolve(ssRel['@Target'])).sst?.si).map(text) : [];

  const out = {};
  for (const sheet of arr(wb.sheets.sheet)) {
    const rel = rels[sheet['@id']];
    const ws = get(resolve(rel['@Target'])).worksheet;
    const rows = [];
    for (const row of arr(ws.sheetData?.row)) {
      const vals = [];
      arr(row.c).forEach((c, i) => {
        const idx = c['@r'] ? colIndex(c['@r']) : i;
        const t = c['@t'];
        let v;
        if (t === 's') v = shared[Number(text(c.v))];
        else if (t === 'inlineStr') v = text(c.is);
        else if (t === 'str' || t === 'b') v = text(c.v);
        else { const raw = text(c.v); v = raw === '' ? null : Number(raw); }
        vals[idx] = v;
      });
      rows.push(vals);
    }
    out[sheet['@name']] = rows;
  }
  return out;
}
