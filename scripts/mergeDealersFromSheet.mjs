/**
 * Merges the dealer sheet into data/dealers.json (the list the chatbot's dealer
 * lookup reads at runtime - see app/api/ai/concierge/handlers/dealer.ts).
 *
 *  - Existing dealers keep their id, city, state and products_supported; only
 *    EMPTY address / phone / email are filled from the sheet. Nothing is removed.
 *  - Sheet dealers that are not in the list yet are appended.
 *
 * Input is the sheet already cleaned (city + state resolved, duplicates merged),
 * as written by the website repo's `scripts/import-dealers-from-sheet.mjs --emit`.
 *
 *   node scripts/mergeDealersFromSheet.mjs --input normalised.json           # dry run
 *   node scripts/mergeDealersFromSheet.mjs --input normalised.json --apply   # writes data/dealers.json
 *
 * After applying: node scripts/buildDealerGeo.mjs (new cities need coordinates),
 * then redeploy - the data ships inside the build. `npm run import:dealers`
 * loads the same file into the Postgres `dealers` table.
 */
import fs from "node:fs";
import path from "node:path";

const arg = (n) => {
  const i = process.argv.indexOf(n);
  return i > -1 ? process.argv[i + 1] : undefined;
};
const APPLY = process.argv.includes("--apply");
const input = arg("--input");
if (!input) {
  console.error("Missing --input <normalised.json>");
  process.exit(1);
}

const file = path.resolve(import.meta.dirname, "..", "data/dealers.json");
const dealers = JSON.parse(fs.readFileSync(file, "utf8"));
const sheet = JSON.parse(fs.readFileSync(input, "utf8"));

const key = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const slug = (s) =>
  String(s ?? "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .normalize("NFKD")
    .replace(/[^\x00-\x7f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

const byNameCity = new Map(dealers.map((d) => [`${key(d.name)}|${key(d.city)}`, d]));
const usedIds = new Set(dealers.map((d) => d.id));
// The sheet's City column changes spelling between exports ("Tura Bus Tura" / "Tura"), so name + phone also identifies.
const phoneKey = (name, phone) => (key(phone).length >= 8 ? `${key(name)}|${key(phone)}` : "");
const byNamePhone = new Map(dealers.filter((d) => phoneKey(d.name, d.phone)).map((d) => [phoneKey(d.name, d.phone), d]));
let filled = 0;
let added = 0;

for (const r of sheet) {
  if (!r.name || !r.city || !r.state) continue;
  const existing = byNameCity.get(`${key(r.name)}|${key(r.city)}`) ?? byNamePhone.get(phoneKey(r.name, r.phone));
  if (existing) {
    let touched = false;
    if (!existing.address && r.address) (existing.address = r.address), (touched = true);
    if (!existing.phone && r.phone) (existing.phone = r.phone), (touched = true);
    if (!existing.contact_email && r.email) (existing.contact_email = r.email), (touched = true);
    if (touched) filled++;
    continue;
  }
  let id = slug(`${r.name} ${r.city}`);
  for (let n = 2; usedIds.has(id); n++) id = `${slug(`${r.name} ${r.city}`)}-${n}`;
  usedIds.add(id);
  const dealer = {
    id,
    name: r.name,
    address: r.address ?? "",
    city: r.city,
    state: r.state,
    products_supported: [],
    contact_email: r.email ?? "",
    phone: r.phone ?? "",
  };
  dealers.push(dealer);
  byNameCity.set(`${key(r.name)}|${key(r.city)}`, dealer);
  if (phoneKey(r.name, r.phone)) byNamePhone.set(phoneKey(r.name, r.phone), dealer);
  added++;
}

const states = {};
for (const d of dealers) states[d.state] = (states[d.state] ?? 0) + 1;
console.log(`dealers.json: ${dealers.length - added} -> ${dealers.length} (${added} added, ${filled} existing filled)`);
console.log("by state:", Object.entries(states).sort((a, b) => b[1] - a[1]).map(([s, n]) => `${s} ${n}`).join(", "));

if (!APPLY) {
  console.log("Dry run - data/dealers.json not written. Re-run with --apply.");
} else {
  fs.writeFileSync(file, JSON.stringify(dealers, null, 2) + "\n");
  console.log("Wrote data/dealers.json");
}
