/**
 * The Farmhouse Collection with Bobby Deol (carysil.com/farmhouse-collection), bundled with the app like the dealer
 * list so AskCary can answer about it without a database update or an AI call.
 *
 * data/farmhouseCollection.json holds the seven pieces, their links and images, and the lifestyle studios.
 */
import data from "@/data/farmhouseCollection.json";

export type CollectionPiece = (typeof data.products)[number];

/** Deliberately not a bare "bobby" (a shopper's name) or "farmhouse" (a sink style). */
const ABOUT_COLLECTION =
  /\bdeol\b|\bbobby(?:'s)?\s+(?:d\b|collection|range|products?)|\bfarm\s*-?\s*house\s+(?:collection|range)\b|\blive\s+(?:the\s+)?carysil\s+life\b|\bbrand\s+ambassador\b/i;

const WHERE_TO_SEE = /\b(where|showrooms?|studios?|experience\s+cent(?:re|er)s?|visit)\b/i;
const DEALER_REQUEST = /\b(dealers?|distributors?|where\s+(?:can\s+i\s+|to\s+)?buy)\b/i;

const PIECE_WORDS: Array<[string, RegExp]> = [
  ["faucet", /\b(faucets?|taps?|6\s*-?\s*in\s*-?\s*1)\b/i],
  ["sink", /\b(sinks?|a100)\b/i],
  ["oven", /\bovens?\b/i],
  ["coffee", /\b(coffee|piccola|espresso)\b/i],
  ["chiller", /\b(wine|chiller|cw\s*77)\b/i],
  ["grill", /\bgrills?\b/i],
  ["barbeque", /\b(barbe[cq]ue|bbq|outdoor\s+kitchen)\b/i],
];

export const collectionPieces: CollectionPiece[] = data.products;

export type CollectionAnswer = { message: string; pieces: CollectionPiece[]; followups: string[] };

/** The reply for a question about the collection, or null when the message is about something else. */
export function answerCollectionQuestion(message: string): CollectionAnswer | null {
  if (!ABOUT_COLLECTION.test(message) || DEALER_REQUEST.test(message)) return null;

  if (WHERE_TO_SEE.test(message)) {
    return {
      message: `You can see ${data.name} at our lifestyle studios:\n${data.studios.map((s) => `• ${s}`).join("\n")}`,
      pieces: [],
      followups: ["Show me the Bobby Deol collection"],
    };
  }

  const asked = PIECE_WORDS.filter(([, pattern]) => pattern.test(message)).map(([piece]) => piece);
  const pieces = asked.length ? data.products.filter((p) => asked.includes(p.piece)) : data.products;
  const preorder = pieces.filter((p) => p.preorder).map((p) => p.name);

  const intro =
    pieces.length === 1
      ? `From ${data.name}, hosted by ${data.host}: ${pieces[0].name}. ${pieces[0].description}`
      : `${data.name} (${data.year}) is Carysil’s farmhouse kitchen range, hosted by ${data.host} - “${data.lockup}”. ` +
        `Here are ${asked.length ? "the pieces you asked about" : "its seven pieces"}.`;
  const note = preorder.length
    ? ` Available to pre-order: ${preorder.join(", ")}.`
    : " Prices are available on request.";

  return {
    message: `${intro}${note} More at ${data.url}`,
    pieces,
    followups: ["Where to see the Farmhouse Collection", "Bobby Deol faucet", "Bobby Deol sink"].filter(
      (chip) => chip.toLowerCase() !== message.trim().toLowerCase()
    ),
  };
}
