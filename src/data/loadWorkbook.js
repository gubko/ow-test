// Loads the shipper RFP sheet and the client's transit table from the Excel workbook.
import { readXlsx } from './xlsxReader.js';
import { log } from '../events.js';

export const SERVICES = [
  'Temperature controlled (2-8 C)',
  'Dangerous goods',
  'High-value security',
  'Fragile handling',
  'Oversized cargo',
];

// Data rows only: skip header, drop fully empty rows.
const sheetRows = (rows) => rows.slice(1).filter((r) => r.some((c) => c != null && c !== ''));

function findSheet(wb, ...names) {
  const lower = names.map((n) => n.toLowerCase());
  const key = Object.keys(wb).find((k) => lower.some((n) => k.toLowerCase().includes(n)));
  if (!key) throw new Error(`Workbook is missing a sheet named like: ${names.join(' / ')}`);
  return wb[key];
}

export async function loadWorkbook(path) {
  const wb = readXlsx(path);

  const lanes = sheetRows(findSheet(wb, 'rfp', 'shipper')).map((r, i) => ({
    laneId: `L${String(i + 1).padStart(3, '0')}`,
    origin: String(r[0]).trim().toUpperCase(),
    destination: String(r[1]).trim().toUpperCase(),
    tons: Number(r[2]),
    maxTransitDays: Number(r[3]),
    email: String(r[4] ?? '').trim(),
  }));

  const legs = sheetRows(findSheet(wb, 'transit')).map((r) => ({
    origin: String(r[0]).trim().toUpperCase(),
    destination: String(r[1]).trim().toUpperCase(),
    transitDays: Number(r[2]),
    services: String(r[3] ?? '').split(';').map((s) => s.trim()).filter(Boolean),
  }));

  const unknown = legs.flatMap((l) => l.services).filter((s) => !SERVICES.includes(s));
  if (unknown.length) log('DataLoader', 'warn', `Unknown service names in transit table: ${[...new Set(unknown)].join(', ')}`, 'warn');

  log('DataLoader', 'loaded', `${lanes.length} shipper lanes, ${legs.length} flight legs`, 'success');
  return { lanes, legs };
}
