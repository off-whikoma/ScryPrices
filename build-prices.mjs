// Daily job: downloads Cardsphere and Card Kingdom price feeds and writes prices.json,
// keyed by "set/collector_number" (lowercase set code, Scryfall collector number).
// Run by a scheduled GitHub Action; the output is published on GitHub Pages.
import { writeFile } from 'node:fs/promises';

const CARDSPHERE_INDEX = 'https://www.cardsphere.com/rest/v2/bulk-data/pricing';
const CARDKINGDOM_LIST = 'https://api.cardkingdom.com/api/v2/pricelist';
const CK_BASE = 'https://www.cardkingdom.com/';
const OUT = process.argv[2] || 'prices.json';
const UA = 'ScryfallEnhanced-PriceJob/1.0 (+https://github.com/)';

// Cardsphere: the index returns a short-lived signed link to a JSONL file. Fetch it straight away.
export function parseCardsphereJsonl(text) {
  const out = []; // { scryfall_id, set, cn, finish, cents }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const r = JSON.parse(line);
    if (!r.scryfall_id || !r.sf_set_code || !r.collector_number) continue;
    if (r.finish !== 'F' && r.finish !== 'N') continue; // ignore codes and sealed
    out.push({ id: r.scryfall_id, set: r.sf_set_code.toLowerCase(), cn: String(r.collector_number), foil: r.finish === 'F', cents: r.price });
  }
  return out;
}

// Card Kingdom: plain JSON, prices are strings, is_foil is "true" / "false".
export function parseCardKingdom(json) {
  return (json.data || []).filter((p) => p.scryfall_id && p.price_retail !== '' && p.price_retail != null)
    .map((p) => ({ id: p.scryfall_id, foil: String(p.is_foil) === 'true', usd: Number(p.price_retail), url: CK_BASE + p.url }));
}

// Join: build set/cn -> { cs: {nonfoil, foil}, ck: {nonfoil, foil, url} }
export function build(csRecords, ckRecords) {
  // Scryfall ID -> "set/cn", learnt from Cardsphere, which carries both
  const keyById = new Map();
  for (const r of csRecords) keyById.set(r.id, `${r.set}/${r.cn}`);

  const out = {};
  const slot = (key) => (out[key] ||= { cs: {}, ck: {} });
  for (const r of csRecords) {
    slot(`${r.set}/${r.cn}`).cs[r.foil ? 'foil' : 'nonfoil'] = (r.cents / 100).toFixed(2);
  }
  for (const r of ckRecords) {
    const key = keyById.get(r.id);
    if (!key) continue; // a card Cardsphere doesn't list: skipped for now
    slot(key).ck[r.foil ? 'foil' : 'nonfoil'] = { price: r.usd.toFixed(2), url: r.url };
  }
  // drop empty entries
  for (const k of Object.keys(out)) if (!Object.keys(out[k].cs).length && !Object.keys(out[k].ck).length) delete out[k];
  return { updated: new Date().toISOString(), prices: out };
}

async function main() {
  const idx = await (await fetch(CARDSPHERE_INDEX, { headers: { 'User-Agent': UA, Accept: 'application/json' } })).json();
  const csText = await (await fetch(idx.url, { headers: { 'User-Agent': UA } })).text(); // fetch promptly: the link expires
  const ckJson = await (await fetch(CARDKINGDOM_LIST, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(300000) })).json();
  const doc = build(parseCardsphereJsonl(csText), parseCardKingdom(ckJson));
  await writeFile(OUT, JSON.stringify(doc));
  console.log(`wrote ${Object.keys(doc.prices).length} printings to ${OUT}`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e); process.exit(1); });
