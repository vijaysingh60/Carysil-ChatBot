/**
 * Deterministic "the shopper typed a product name" lookup: "serene d100b", "cx serene d100L", "vivaldi".
 *
 * Intent detection only knows product CATEGORIES, so a bare model name used to get "What are you looking for?" - and
 * always did when the AI call failed. This runs before it and needs no model.
 *
 * Deliberately strict, so ordinary requests fall through to the normal flow: every meaningful word of the message must
 * be in the product's name, at least one of them must be more specific than a colour / material / category word, and a
 * name that matches too many products is treated as a browse, not a lookup.
 */

type Named = { id: string; name: string };

/** Words around a product name that say nothing about which product it is. */
const FILLER = new Set(
  (
    "a an the of for on about me my i we you your is are do does have has can could please show see give tell get want " +
    "need looking look find price cost rate details detail info information specs specification model product " +
    "carysil kitchen sink sinks faucet faucets tap taps with and bowl single double drainer series collection " +
    "hi hello hey this that it one"
  ).split(" ")
);

/** Words that appear in names but describe an attribute: not enough on their own to name a product. */
const GENERIC = new Set(
  (
    "black white grey gray beige brown chrome gold rose copper matt matte glossy metallic quartz stainless steel " +
    "granite inox composite glass modern new classic premium small medium large big mini max pro plus pull out wall " +
    "deck mount mounted built auto clean hob hobs chimney chimneys oven ovens disposer disposers dishwasher " +
    "appliance appliances accessory accessories combo burner burners food waste coupling square round corner cm mm hp " +
    "edition home built bath bathroom range set size colour color finish under best cheap options"
  ).split(" ")
);

const MAX_MATCHES = 12;
const MAX_WORDS = 8;

/** Lowercase words, with split model codes rejoined: "D 100 L" / "D100 L" -> "d100l". */
export function nameTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b([a-z]) (\d{3})\b/g, "$1$2")
    .replace(/\b([a-z]{1,3}\d{2,4}) ([bilns])\b/g, "$1$2")
    .split(" ")
    .filter(Boolean);
}

const isModelCode = (t: string) => /^[a-z]{1,3}\d{2,4}[a-z]?$/.test(t);

export function matchProductsByName<T extends Named>(message: string, products: T[]): T[] {
  const words = nameTokens(message);
  if (words.length === 0 || words.length > MAX_WORDS) return [];
  const wanted = words.filter((w) => !FILLER.has(w));
  const identifies = wanted.some((w) => isModelCode(w) || (w.length >= 4 && !GENERIC.has(w) && !/\d/.test(w)));
  if (!identifies) return [];

  const indexed = products.map((product) => ({ product, tokens: nameTokens(product.name) }));
  const matching = (codeMatches: (token: string, word: string) => boolean) =>
    indexed.filter(({ tokens }) =>
      wanted.every((w) => tokens.some((t) => (isModelCode(w) ? codeMatches(t, w) : t === w)))
    );

  // "d100" means D100 itself when it exists; otherwise its variants (D100B, D100L...).
  let hits = matching((t, w) => t === w);
  if (hits.length === 0) hits = matching((t, w) => t.startsWith(w));
  if (hits.length === 0 || hits.length > MAX_MATCHES) return [];

  // Closest name first, and one card per name (the catalogue holds a few duplicate rows).
  const seen = new Set<string>();
  return hits
    .sort((a, b) => a.tokens.length - b.tokens.length || a.product.name.localeCompare(b.product.name))
    .map((h) => h.product)
    .filter((p) => {
      const key = nameTokens(p.name).join(" ");
      return seen.has(key) ? false : (seen.add(key), true);
    });
}
