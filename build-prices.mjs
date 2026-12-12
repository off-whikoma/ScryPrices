// Node 20+. Run with: node build-prices.mjs site/prices.json
// Preserve the original full file and publish a small status page and one JSON per set.
import { spawnSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const CS = 'https://www.cardsphere.com/rest/v2/bulk-data/pricing';
const CK = 'https://api.cardkingdom.com/api/v2/pricelist';
const MP = 'https://manapool.com/api/v1/prices/singles';
const UA = 'ScryfallEnhanced-PriceJob/2.1 (+https://github.com/off-whikoma/scryprices)';
const amount = v => (typeof v === 'number' || typeof v === 'string') &&
  Number.isFinite(Number(v)) && Number(v) > 0;
const dollars = cents => (Number(cents) / 100).toFixed(2);
const cleanId = v => typeof v === 'string' ? v.trim().toLowerCase() : '';
function keyFor(set, number) {
  const code = String(set ?? '').trim().toLowerCase();
  const cn = String(number ?? '').trim();
  return /^[a-z0-9_-]+$/.test(code) && cn ? code + '/' + cn : null;
}

function productUrl(value, base) {
  if (typeof value !== 'string' || !value.trim()) return;
  try {
    const u = new URL(value.trim(), base);
    if (u.protocol === 'https:' && u.hostname.replace(/^www\./, '') === new URL(base).hostname.replace(/^www\./, '')) return u.href;
  } catch { /* the userscript can still search by name */ }
}

export function parseCardsphereJsonl(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const p = JSON.parse(line);
    const id = cleanId(p.scryfall_id);
    const key = keyFor(p.sf_set_code, p.collector_number);
    if (!id || !key || !['N','F'].includes(p.finish)) continue;
    out.push({ id, key, foil: p.finish === 'F', cents: p.price });
  }
  return out;
}

export function parseCardKingdom(json) {
  if (!Array.isArray(json?.data)) throw new Error('Unexpected Card Kingdom response');
  const out = [];
  for (const p of json.data) {
    const id = cleanId(p.scryfall_id);
    if (!id || !amount(p.price_retail)) continue;
    out.push({ id, foil: String(p.is_foil).toLowerCase() === 'true',
      usd: Number(p.price_retail), url: productUrl(p.url, 'https://www.cardkingdom.com/') });
  }
  return out;
}

export function parseManaPool(json) {
  const rows = Array.isArray(json) ? json : json?.data;
  if (!Array.isArray(rows)) throw new Error('Unexpected Mana Pool response');
  const out = [];
  for (const p of rows) {
    const id = cleanId(p.scryfall_id);
    const key = keyFor(p.set_code, p.number);
    if (!id && !key) continue;
    const url = productUrl(p.url, 'https://manapool.com/');
    // Use the same price basis for each finish. Missing values stay blank.
    for (const [finish, field] of [['nonfoil','price_cents'], ['foil','price_cents_foil'], ['etched','price_cents_etched']]) {
      if (amount(p[field])) out.push({ id, key, finish, price: dollars(p[field]), url });
    }
  }
  return out;
}

// Read both documented representations of the in-stock singles export.
// curl is already on ubuntu-latest. Keep the wire bytes until we know the format.
// This avoids handing gzip bytes, a short transfer, or HTML straight to JSON.parse.
const MP_LIMIT = 256 * 1024 * 1024;

function downloadManaPool(accept) {
  const response = spawnSync('curl', [
    '--silent', '--show-error', '--location', '--proto', '=https',
    '--connect-timeout', '20', '--max-time', '180',
    '--user-agent', UA, '--header', 'Accept: ' + accept,
    '--header', 'Accept-Encoding: identity',
    '--write-out', '\n%{response_code} %{content_type}', MP
  ], { maxBuffer: MP_LIMIT, timeout: 190000, killSignal: 'SIGKILL' });
  if (response.error) throw new Error('curl ' + (response.error.code || 'launch failed'));
  if (response.status !== 0) throw new Error('curl exit ' + response.status);
  const split = response.stdout.lastIndexOf(10);
  if (split < 0) throw new Error('No HTTP metadata');
  const [code, rawType] = response.stdout.toString('utf8', split + 1).split(/[ ;]/);
  const type = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(rawType) ? rawType : 'unknown';
  let data = response.stdout.subarray(0, split);
  const details = 'HTTP ' + code + ', ' + type + ', ' + data.length + ' bytes';
  if (code !== '200' || !data.length) throw new Error(details);
  let gzip = false;
  if (data[0] === 0x1f && data[1] === 0x8b) {
    gzip = true;
    try { data = gunzipSync(data, { maxOutputLength: MP_LIMIT }); }
    catch { throw new Error(details + ', invalid or incomplete gzip'); }
  }
  const body = data.toString('utf8').replace(/^\uFEFF/, '').trim();
  if (!body || body.startsWith('<')) throw new Error(details + (body ? ', received markup' : ', empty body'));
  return { body, details, gzip };
}

// CSV quoting matters for card names with commas, double quotes or line breaks.
function* csvRows(text) {
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; ++i) {
    const ch = text[i];
    if (ch === '"') {
      if (quoted && text[i + 1] === '"') { field += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && ch === ',') {
      row.push(field);
      field = '';
    } else if (!quoted && (ch === '\n' || ch === '\r')) {
      if (row.length || field) yield [...row, field];
      row = [];
      field = '';
    } else field += ch;
  }
  if (quoted) throw new Error('Incomplete CSV record');
  if (row.length || field) yield [...row, field];
}

export function parseManaPoolCsv(text) {
  const rows = csvRows(text);
  const header = rows.next().value || [];
  const canonical = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const columns = header.map(canonical);
  const wanted = ['scryfall_id', 'set_code', 'number', 'url',
    'price_cents', 'price_cents_foil', 'price_cents_etched'];
  const indices = wanted.map(k => columns.indexOf(canonical(k)));
  if ((indices[0] < 0 && (indices[1] < 0 || indices[2] < 0)) || indices[4] < 0) {
    throw new Error('Unrecognized singles CSV header');
  }
  const records = [];
  for (const row of rows) {
    if (row.length !== header.length) throw new Error('Inconsistent CSV row length');
    const p = {};
    for (let i = 0; i < wanted.length; i++) if (indices[i] >= 0) p[wanted[i]] = row[indices[i]];
    records.push(p);
  }
  return records;
}

export function loadManaPool(download = downloadManaPool) {
  const errors = [];
  for (const accept of ['application/json', 'text/csv']) {
    let details = '';
    try {
      const exportFile = download(accept);
      const { body, gzip } = exportFile;
      details = exportFile.details;
      const format = body.startsWith('{') || body.startsWith('[') ? 'json' : 'csv';
      let json;
      if (format === 'json') {
        try { json = JSON.parse(body); }
        catch { throw new Error('Invalid or incomplete JSON'); }
      } else json = parseManaPoolCsv(body);
      const records = parseManaPool(json);
      if (!records.length) throw new Error('No positive price_cents values matched');
      console.log('Mana Pool:', details, format, gzip ? 'gzip' : 'plain', records.length, 'priced finishes');
      return { records, report: { format, gzip, errors } };
    } catch (err) {
      const message = [accept, details, err.message].filter(Boolean).join(' | ');
      errors.push(message);
      console.log('Mana Pool:', message);
      // Do not repeat an access denial or a rate limit with a different Accept header.
      if (/HTTP (401|403|429)\b/.test(message)) break;
    }
  }
  console.warn('::warning::Mana Pool import failed. ' + errors.join(' / '));
  return { records: [], report: { format: null, errors } };
}

export function build(cs, ck, mp = []) {
  const keys = new Map();
  const prices = Object.create(null);
  const slot = key => prices[key] ??= { cs: {}, ck: {} };
  for (const r of cs) {
    keys.set(r.id, r.key);
    if (amount(r.cents)) slot(r.key).cs[r.foil ? 'foil' : 'nonfoil'] = dollars(r.cents);
  }
  for (const r of mp) {
    // Prefer Cardsphere's Scryfall numbering when the two providers disagree.
    const key = keys.get(r.id) || r.key;
    if (!key) continue;
    if (r.id) keys.set(r.id, key);
    const store = slot(key).mp ??= {};
    store[r.finish] = { price: r.price, url: r.url };
  }
  for (const r of ck) {
    const key = keys.get(r.id);
    if (key) slot(key).ck[r.foil ? 'foil' : 'nonfoil'] = { price: r.usd.toFixed(2), url: r.url };
  }
  return { updated: new Date().toISOString(), prices };
}

async function get(url, name, asText = false) {
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: asText ? '*/*' : 'application/json' },
    signal: AbortSignal.timeout(300000)
  });
  if (!r.ok) throw new Error(name + ' HTTP ' + r.status);
  try { return asText ? await r.text() : await r.json(); }
  catch { throw new Error('Unreadable response from ' + name); }
}

export async function publish(doc, out, manaPool) {
  const dir = dirname(out);
  const bySet = new Map();
  const counts = { cs: 0, ck: 0, mp: 0 };
  let example;
  for (const [key, entry] of Object.entries(doc.prices)) {
    const set = key.split('/')[0];
    if (!bySet.has(set)) bySet.set(set, Object.create(null));
    bySet.get(set)[key] = entry;
    const present = Object.keys(counts).filter(k => Object.keys(entry[k] || {}).length);
    for (const store of present) counts[store]++;
    if (!example && present.length === 3 && /^[a-z0-9]+\/\d+$/.test(key)) {
      example = { card: 'https://scryfall.com/card/' + key, key, prices: entry };
    }
  }
  console.log('Priced printings by store', counts);
  if (!counts.cs || !counts.ck) throw new Error('No matched Cardsphere or Card Kingdom prices. Keeping previous deployment.');
  if (!counts.mp) console.warn('::warning::No Mana Pool prices. Publishing Cardsphere and Card Kingdom only.');
  const status = { updated: doc.updated, counts, printings: Object.keys(doc.prices).length,
    manaPool, example, sets: [...bySet.keys()].sort() };
  await mkdir(join(dir, 'sets'), { recursive: true });
  await writeFile(out, JSON.stringify(doc));
  for (const [set, prices] of bySet) {
    await writeFile(join(dir, 'sets', set + '.json'), JSON.stringify({ updated: doc.updated, prices }));
  }
  await writeFile(join(dir, 'status.json'), JSON.stringify(status, null, 2));
  console.log('Wrote', status.printings, 'printings to', out, 'and', bySet.size, 'set files');
  if (example) console.log('Compare the three stores on', example.card, example.prices);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFile } = await import('node:fs/promises');
    await appendFile(process.env.GITHUB_STEP_SUMMARY,
      '### Priced printings\n\n| Cardsphere | Card Kingdom | Mana Pool |\n|---:|---:|---:|\n| ' +
      counts.cs + ' | ' + counts.ck + ' | ' + counts.mp + ' |\n\n' +
      (manaPool ? 'Mana Pool export: ' + (manaPool.format || 'unavailable') + '\n\n' : '') +
      (example ? '[Test a printing with all three prices](' + example.card + ')\n' : 'No shared example found.\n'));
  }
}

async function main() {
  const idx = await get(CS, 'Cardsphere index');
  if (!idx?.url || new URL(idx.url).protocol !== 'https:') throw new Error('Missing Cardsphere download URL');
  const cs = parseCardsphereJsonl(await get(idx.url, 'Cardsphere file', true));
  const ck = parseCardKingdom(await get(CK, 'Card Kingdom'));
  const { records, report } = loadManaPool();
  await publish(build(cs, ck, records), process.argv[2] || 'prices.json', report);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => { console.error(err.message); process.exitCode = 1; });
}
