// Node 20+. Run with: node build-prices.mjs site/prices.json
// Preserve the original full file and publish a small status page and one JSON per set.
import { spawnSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const CS = 'https://www.cardsphere.com/rest/v2/bulk-data/pricing';
const CK = 'https://api.cardkingdom.com/api/v2/pricelist';
const MP = 'https://manapool.com/api/v1/prices/';
const UA = 'ScryfallEnhanced-PriceJob/2.9.2 (+https://github.com/off-whikoma/ScryPrices)';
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
    // A printing can have different Cardsphere IDs for each finish.
    const csId = Number(p.cardsphere_id);
    const url = /^[1-9]\d*$/.test(String(p.cardsphere_id)) && Number.isSafeInteger(csId)
      ? 'https://www.cardsphere.com/cards/' + csId : undefined;
    out.push({ id, key, foil: p.finish === 'F', cents: p.price, url });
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
      if (amount(p[field])) {
        const product = productNumber(p.tcgplayer_product_id);
        out.push({ id, key, finish, price: dollars(p[field]), url, ...(product ? { tcgId: product } : {}) });
      }
    }
  }
  return out;
}

// Read both documented representations of the in-stock singles export.
// curl is already on ubuntu-latest. Keep the wire bytes until we know the format.
// This avoids handing gzip bytes, a short transfer, or HTML straight to JSON.parse.
const MP_LIMIT = 480 * 1024 * 1024;

function downloadManaPool(accept, kind = 'singles') {
  const response = spawnSync('curl', [
    '--silent', '--show-error', '--location', '--proto', '=https',
    '--connect-timeout', '20', '--max-time', '180',
    '--user-agent', UA, '--header', 'Accept: ' + accept,
    '--header', 'Accept-Encoding: identity',
    '--write-out', '\n%{response_code} %{content_type}', MP + kind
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
    'price_cents', 'price_cents_foil', 'price_cents_etched', 'tcgplayer_product_id'];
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

// Separate the four sources. Only /prices/singles belongs in the regular
// price column. Variant lows exclude buyer fees, and unique copies have
// individual asking prices. Sealed products do not have collector numbers.
function* variantCsv(body) {
  const rows = csvRows(body);
  const names = (rows.next().value || []).map(s => s.toLowerCase().replace(/[^a-z0-9]/g, ''));
  const map = ['scryfall_id', 'set_code', 'number', 'finish_id', 'language_id',
    'condition_id', 'low_price', 'available_quantity', 'product_type', 'url']
    .map(field => [field, names.indexOf(field.replaceAll('_', ''))]);
  const missing = k => !names.includes(k);
  if ((missing('scryfallid') && (missing('setcode') || missing('number'))) ||
      ['finishid', 'languageid', 'conditionid', 'lowprice', 'availablequantity'].some(missing)) {
    throw new Error('Unexpected variant CSV header');
  }
  for (const row of rows) {
    if (row.length !== names.length) throw new Error('Incomplete variant CSV row');
    const record = {};
    for (const [field, index] of map) if (index !== -1) record[field] = row[index];
    yield record;
  }
}

function uniqueLabel(info = {}) {
  const tags = [];
  if (info.grading) tags.push([info.grading.grader, info.grading.grade].filter(Boolean).join(' ') || 'Graded');
  if (info.serialization) tags.push('Serialized');
  if (info.is_misprint) tags.push('Misprint');
  if (info.is_artist_proof) tags.push('Artist proof');
  if (info.alteration) tags.push('Altered');
  if (info.signatures?.length) tags.push('Signed');
  if (info.stamped_store_name) tags.push('Stamped');
  return tags.join(', ') || 'Unique copy';
}

const shortCode = s => String(s ?? '').trim().toUpperCase();
const mpUrl = url => productUrl(url, 'https://manapool.com/');
export function groupExtras(kind, rows, keys) {
  const cards = new Map();
  const sealed = [];
  let count = 0;
  let seen = 0;
  for (const p of rows) {
    seen++;
    const qty = Number(p.available_quantity);
    const cents = Number(kind === 'unique' ? p.price_cents : p.low_price);
    if (!Number.isSafeInteger(qty) || qty <= 0 || !Number.isSafeInteger(cents) || cents <= 0) continue;
    const language = shortCode(p.language_id);
    if (kind === 'sealed') {
      if (!p.product_id || !p.name) continue;
      sealed.push({
        id: String(p.product_id), tcgplayer: p.tcgplayer_product_id || undefined,
        set: String(p.set_code || '').toLowerCase(), name: String(p.name),
        language, cents, qty, url: mpUrl(p.url)
      });
    } else {
      if (p.product_type && p.product_type !== 'mtg_single') continue;
      const key = keys.get(cleanId(p.scryfall_id)) || keyFor(p.set_code, p.number);
      if (!key) continue;
      if (!cards.has(key)) cards.set(key, []);
      const finish = shortCode(p.finish_id);
      const condition = shortCode(p.condition_id);
      if (kind === 'variants') {
        // Store a compact tuple per in-stock language, condition and finish.
        cards.get(key).push([language, condition, finish, cents, qty]);
      } else {
        cards.get(key).push({
          language, finish, condition, cents, qty,
          id: p.unique?.unique_product_id || p.product_id,
          label: uniqueLabel(p.unique || {}), url: mpUrl(p.unique?.url)
        });
      }
    }
    count++;
  }
  if (seen && !count) throw new Error('No usable records among ' + seen + ' rows');
  for (const list of cards.values()) list.sort((a,b) => kind === 'variants' ? a[3] - b[3] : a.cents - b.cents);
  sealed.sort((a,b) => a.name.localeCompare(b.name) || a.cents - b.cents);
  return { count, cards, sealed };
}

function readExtra(kind, keys, accept, download) {
  const { body, gzip, details } = download(accept, kind);
  const format = body.startsWith('{') || body.startsWith('[') ? 'json' : 'csv';
  let rows;
  if (format === 'csv' && kind === 'variants') {
    rows = variantCsv(body);
  } else {
    if (format !== 'json') throw new Error(details + ', expected JSON');
    let json;
    try { json = JSON.parse(body); } catch { throw new Error(details + ', invalid JSON'); }
    rows = Array.isArray(json) ? json : json?.data;
    if (!Array.isArray(rows)) throw new Error(details + ', missing data array');
  }
  const { count, cards, sealed } = groupExtras(kind, rows, keys);
  return { cards, sealed, report: { count, format, gzip } };
}

export function collectExtras(keys, report, download = downloadManaPool) {
  const bySet = new Map();
  let sealed;
  const blocked = e => /HTTP (401|403|429)\b/.test(e);
  let paused = report.errors?.some(blocked) && !report.format;
  for (const kind of ['sealed', 'unique', 'variants']) {
    const errors = [];
    // Prefer the smaller CSV for the largest export. JSON is a fallback.
    const formats = kind === 'variants' ? ['text/csv','application/json'] : ['application/json'];
    if (paused) errors.push('Skipped after an access or rate limit response');
    for (const accept of formats) {
      if (paused) break;
      try {
        const extra = readExtra(kind, keys, accept, download);
        report[kind] = { ...extra.report, errors };
        if (kind === 'sealed') sealed = extra.sealed;
        for (const [key, list] of extra.cards) {
          const set = key.split('/')[0];
          if (!bySet.has(set)) bySet.set(set, Object.create(null));
          const bucket = bySet.get(set);
          (bucket[key] ??= {})[kind] = list;
        }
        console.log('Mana Pool', kind, extra.report.count, 'entries');
        break;
      } catch (err) {
        errors.push(accept + ' | ' + err.message);
        if (blocked(err.message)) paused = true;
      }
    }
    if (!report[kind]) {
      report[kind] = { count: 0, format: null, errors };
      console.warn('::warning::Mana Pool ' + kind + ' unavailable. ' + errors.join(' / '));
    }
  }
  report.detailSets = [...bySet.keys()].sort();
  return { bySet, sealed };
}

export function build(cs, ck, mp = [], keys = new Map()) {
  const prices = Object.create(null);
  const slot = key => prices[key] ??= { cs: {}, ck: {} };
  for (const r of cs) {
    keys.set(r.id, r.key);
    if (amount(r.cents)) {
      const price = dollars(r.cents);
      // Store the URL with its own quote. Old exports without IDs still work.
      slot(r.key).cs[r.foil ? 'foil' : 'nonfoil'] = r.url ? { price, url: r.url } : price;
    }
  }
  for (const r of mp) {
    // Prefer Cardsphere's Scryfall numbering when the two providers disagree.
    const key = keys.get(r.id) || r.key;
    if (!key) continue;
    if (r.id) keys.set(r.id, key);
    if (r.tcgId) slot(key).tcgId = r.tcgId;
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

// TCGCSV mirrors TCGplayer once a day. Only request Magic group prices, in
// series, and reuse the last published export between fresh Actions runners.
const TCG_BASE = 'https://tcgcsv.com/';
const TCG_CACHE = 'https://off-whikoma.github.io/ScryPrices/tcg.json';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const productNumber = val => Number.isSafeInteger(Number(val)) && Number(val) > 0 ? Number(val) : null;
const validStamp = s => typeof s === 'string' && Number.isFinite(Date.parse(s));
const validCatalog = c => c?.schema === 2 && c.market && Object.keys(c.market).length > 0 && validStamp(c.asOf) && c.prices &&
  typeof c.prices === 'object' && !Array.isArray(c.prices) && Object.keys(c.prices).length > 0;

// Each product uses integer USD cents in [normal, foil, etched] order.
// A missing low never inherits the product's market price or another finish.
export function mergeTcgPrices(prices, rows, field = 'lowPrice') {
  for (const p of rows) {
    const id = productNumber(p.productId);
    const type = String(p.subTypeName || '').toLowerCase().replace(/[\s-]/g, '');
    const offset = ['normal','nonfoil'].includes(type) ? 0 : type === 'foil' ? 1 :
      ['etched','etchedfoil','foiletched'].includes(type) ? 2 : -1;
    if (!id || offset < 0 || !amount(p[field])) continue;
    const cents = Math.round(Number(p[field]) * 100);
    if (!Number.isSafeInteger(cents) || cents <= 0) continue;
    const row = prices[id] ??= [];
    row[offset] = Math.min(row[offset] ?? Infinity, cents);
  }
}

async function requestTcg(url, plain = false) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: plain ? 'text/plain' : 'application/json' },
    signal: AbortSignal.timeout(30000)
  });
  if (!res.ok) throw Object.assign(new Error('HTTP ' + res.status), { status: res.status });
  if (plain) return (await res.text()).trim();
  return res.json();
}

async function previousCatalog(out) {
  try {
    const prior = JSON.parse(await readFile(join(dirname(out), 'tcg.json'), 'utf8'));
    if (validCatalog(prior)) return prior;
  } catch { /* first run or clean working directory */ }
  if (process.env.GITHUB_ACTIONS === 'true') {
    try {
      const prior = await requestTcg(TCG_CACHE + '?check=' + Date.now());
      if (validCatalog(prior)) return prior;
    } catch (err) {
      if (err.status !== 404) console.warn('TCGplayer cache unavailable:', err.message);
    }
  }
  return null;
}

export async function loadTcg(out, request = requestTcg, wait = pause, previous = previousCatalog) {
  let prior = null;
  try {
    const timestamp = await request(TCG_BASE + 'last-updated.txt', true);
    if (!validStamp(timestamp)) throw new Error('Invalid TCGCSV timestamp');
    const asOf = new Date(timestamp).toISOString();
    prior = await previous(out);
    if (!validCatalog(prior)) prior = null;
    const same = prior && Date.parse(prior.asOf) >= Date.parse(asOf);
    if (same && !prior.missing?.length) {
      console.log('Reusing unchanged TCGCSV snapshot', prior.asOf);
      return { catalog: prior, reused: true };
    }
    const results = async path => {
      await wait(125);
      const body = await request(TCG_BASE + 'tcgplayer/1/' + path);
      if (body?.success === false || !Array.isArray(body?.results)) throw new Error('Invalid response for ' + path);
      return body.results;
    };
    // A retry of a partial build downloads only the groups that failed.
    const ids = same ? prior.missing : (await results('groups')).map(group => group.groupId);
    const groups = [...new Set(ids.map(productNumber).filter(Boolean))];
    if (!groups.length) throw new Error('No Magic groups in TCGCSV');
    const market = same ? { ...prior.market } : Object.create(null);
    const prices = same ? { ...prior.prices } : Object.create(null);
    const missing = [];
    let consecutiveErrors = 0;
    console.log('Loading TCGCSV pricing for', groups.length, 'Magic groups');
    for (const [i, id] of groups.entries()) {
      if (i && i % 100 === 0) console.log('TCGCSV progress', i, 'of', groups.length);
      try {
        const rows = await results(id + '/prices');
        mergeTcgPrices(prices, rows);
        mergeTcgPrices(market, rows, 'marketPrice');
        consecutiveErrors = 0;
      } catch (err) {
        missing.push(id);
        console.warn('TCGCSV group', id, err.message);
        if ([401,403,429].includes(err.status) || ++consecutiveErrors >= 4) {
          missing.push(...groups.slice(i + 1));
          break;
        }
      }
    }
    if (!Object.keys(prices).length) throw new Error('No usable TCGplayer lows');
    if (missing.length) console.warn('::warning::TCGCSV missing ' + missing.length + ' groups. Unmatched links keep Scryfall prices.');
    if (!Object.keys(market).length) throw new Error('No usable TCGplayer market prices');
    const catalog = { schema: 2, market, asOf, groups: same ? prior.groups : groups.length, missing, prices };
    console.log('TCGplayer Low and Market via TCGCSV', asOf, Object.keys(prices).length, 'priced products');
    return { catalog };
  } catch (error) {
    console.warn('::warning::TCGCSV unavailable: ' + error.message + '. Keeping Scryfall prices.');
    return { catalog: null, error: error.message };
  }
}

async function writeTcg(dir, snapshot) {
  const { catalog, error, reused } = snapshot || {};
  if (!validCatalog(catalog)) return { products: 0, error: error || 'No TCGCSV data' };
  const { prices, market, asOf, groups, missing } = catalog;
  // Keep tcg.json for tomorrow's sync. Each browser needs only small buckets.
  const buckets = new Map();
  // Older userscripts still read "prices" as Low. Keep Market distinct.
  for (const [field, table] of Object.entries({prices, market})) {
    for (const [id, values] of Object.entries(table)) {
      if (!productNumber(id) || !Array.isArray(values)) continue;
      const bucket = Math.floor(Number(id) / 10000);
      if (!buckets.has(bucket)) buckets.set(bucket, {prices:{}, market:{}});
      buckets.get(bucket)[field][id] = values;
    }
  }
  await mkdir(join(dir, 'tcg'), { recursive: true });
  await writeFile(join(dir, 'tcg.json'), JSON.stringify(catalog));
  for (const [bucket, data] of buckets) {
    await writeFile(join(dir, 'tcg', bucket + '.json'), JSON.stringify({ asOf, ...data }));
  }
  return { source: 'TCGCSV', field: 'lowPrice', marketField: 'marketPrice', marketProducts: Object.keys(market).length, asOf, products: Object.keys(prices).length, groups,
    missingGroups: missing?.length || 0, reused: !!reused, buckets: [...buckets.keys()].sort((a,b) => a-b) };
}

// Prefer the actual English listing when it reconciles with the fee-inclusive
// quote for this exact finish. Never switch conditions just to get a cheaper price.
export function attachManaPoolLows(doc, extras) {
  for (const cards of extras.bySet.values()) {
    for (const [key, data] of Object.entries(cards)) {
      const mp = doc.prices[key]?.mp;
      if (!mp) continue;
      for (const [lang, , code, cents] of data.variants || []) {
        const finish = { NF: 'nonfoil', FO: 'foil', EF: 'etched' }[code];
        const quote = finish && mp[finish];
        if (lang !== 'EN' || !quote || quote.beforeFee) continue;
        if (Math.round(cents * 1042 / 1000) === Math.round(Number(quote.price) * 100)) quote.beforeFee = dollars(cents);
      }
    }
  }
}

export async function publish(doc, out, manaPool, extras, tcgSnapshot) {
  const dir = dirname(out);
  const bySet = new Map();
  const counts = { cs: 0, ck: 0, mp: 0 };
  let example;
  let cardsphereLinks = 0;
  for (const [key, entry] of Object.entries(doc.prices)) {
    const set = key.split('/')[0];
    if (!bySet.has(set)) bySet.set(set, Object.create(null));
    bySet.get(set)[key] = entry;
    const present = Object.keys(counts).filter(k => Object.keys(entry[k] || {}).length);
    for (const store of present) counts[store]++;
    if (Object.values(entry.cs || {}).some(quote => quote?.url)) cardsphereLinks++;
    if (!example && present.length === 3 && /^[a-z0-9]+\/\d+$/.test(key)) {
      example = { card: 'https://scryfall.com/card/' + key, key, prices: entry };
    }
  }
  console.log('Priced printings by store', counts);
  if (!counts.cs || !counts.ck) throw new Error('No matched Cardsphere or Card Kingdom prices. Keeping previous deployment.');
  if (!counts.mp) console.warn('::warning::No Mana Pool prices. Publishing the available stores.');
  const tcgplayer = await writeTcg(dir, tcgSnapshot);
  console.log('TCGplayer products with listing lows', tcgplayer.products);
  const status = { updated: doc.updated, counts, tcgplayer, printings: Object.keys(doc.prices).length,
    cardsphere: { linkedPrintings: cardsphereLinks }, manaPool, example, sets: [...bySet.keys()].sort() };
  await mkdir(join(dir, 'sets'), { recursive: true });
  await writeFile(out, JSON.stringify(doc));
  for (const [set, prices] of bySet) {
    await writeFile(join(dir, 'sets', set + '.json'), JSON.stringify({ updated: doc.updated, prices }));
  }
  if (extras?.sealed) {
    await writeFile(join(dir, 'sealed.json'), JSON.stringify({ updated: doc.updated, products: extras.sealed }));
  }
  if (extras?.bySet.size) {
    await mkdir(join(dir, 'details'), { recursive: true });
    for (const [set, cards] of extras.bySet) {
      await writeFile(join(dir, 'details', set + '.json'), JSON.stringify({ updated: doc.updated, cards }));
    }
  }
  await writeFile(join(dir, 'status.json'), JSON.stringify(status, null, 2));
  console.log('Wrote', status.printings, 'printings to', out, 'and', bySet.size, 'set files');
  if (example) console.log('Compare the three stores on', example.card, example.prices);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFile } = await import('node:fs/promises');
    await appendFile(process.env.GITHUB_STEP_SUMMARY,
      '### Priced printings\n\n| Cardsphere | Card Kingdom | Mana Pool |\n|---:|---:|---:|\n| ' +
      counts.cs + ' | ' + counts.ck + ' | ' + counts.mp + ' |\n\n' +
      'Cardsphere direct links · ' + cardsphereLinks + ' of ' + counts.cs + ' printings\n\n' +
      'TCGplayer Low and Market via TCGCSV · ' + tcgplayer.products + ' products' +
      (tcgplayer.asOf ? ' · ' + tcgplayer.asOf + ' · ' + tcgplayer.missingGroups + ' missing groups' : ' · unavailable') + '\n\n' +
      (extras ? '| Variants | Unique copies | Sealed products |\n|---:|---:|---:|\n| ' +
        ['variants','unique','sealed'].map(k => manaPool[k].format ? manaPool[k].count : 'unavailable').join(' | ') +
        ' |\n\n' : '') +
      (process.env.GITHUB_RUN_ID ? '[Check the deployed counts after deploy finishes](https://off-whikoma.github.io/ScryPrices/status.json?run=' +
        process.env.GITHUB_RUN_ID + '-' + process.env.GITHUB_RUN_ATTEMPT + ')\n\n' : '') +
      (example ? '[Test a printing with all three prices](' + example.card + ')\n' : 'No shared example found.\n'));
  }
}

async function main() {
  const idx = await get(CS, 'Cardsphere index');
  if (!idx?.url || new URL(idx.url).protocol !== 'https:') throw new Error('Missing Cardsphere download URL');
  const cs = parseCardsphereJsonl(await get(idx.url, 'Cardsphere file', true));
  const ck = parseCardKingdom(await get(CK, 'Card Kingdom'));
  const { records, report } = loadManaPool();
  const keys = new Map();
  const doc = build(cs, ck, records, keys);
  const extras = collectExtras(keys, report);
  attachManaPoolLows(doc, extras);
  const out = process.argv[2] || 'prices.json';
  const tcg = await loadTcg(out);
  doc.updated = new Date().toISOString();
  await publish(doc, out, report, extras, tcg);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => { console.error(err.message); process.exitCode = 1; });
}
