import { NextResponse } from "next/server";
import { callAI, parseJsonLoose, MODEL } from "@/lib/ai";
import { checkRateLimit, clientIp } from "@/lib/rateLimit";
import { dropChipsWithNoProducts } from "@/lib/chipAvailability";
import { gateByRequestedTerms } from "@/lib/relevanceGate";
import { planClarificationWithGPT, planSmallTalkResponse } from "@/lib/conciergeDialogPlanner";
import { detectIntent, mentionsOutOfCatalogueProduct, CATEGORIES, type ProductCategory } from "@/lib/concierge";
import {
  buildIntentClarificationFollowups,
  buildRecommendationFollowups,
  getProductClarificationMessage,
  shouldAskBeforeProductRecommendations,
} from "@/lib/intentFollowupChips";
import {
  generateFollowupQuestion,
  shouldAskLeadQuestion,
  extractLeadData,
  updateLeadRecord,
  deriveInterestedProducts,
  defaultFollowupAfterRecommendations,
  recentlyAskedForLeadDetails,
  recentlyAskedNameAndPhoneCapture,
  shouldPersistContactFieldsFromUserTurn,
  userMessageHasPhoneOrEmail,
  buildContactCaptureFollowupChip,
  STAGE_RANK,
  type FollowupResult,
  type RecommendationLite,
  type ConversationMessage,
} from "@/lib/followupEngine";
import { detectSalesIntent } from "@/lib/intentDetection";
import { matchProductsByName } from "@/lib/productNameMatch";
import { answerCollectionQuestion, collectionPieces } from "@/lib/farmhouseCollection";
import {
  clearDeferredProductQuery,
  getDeferredProductQuery,
} from "@/services/deferredRecommendationService";
import { hybridSearch } from "@/lib/hybridSearch";
import { enhanceQuery } from "@/lib/queryEnhancement";
import { verifyGroundedResponse } from "@/lib/grounding";
import { storeAnalyticsEvent, storeAnalyticsEventAsync } from "@/services/analyticsService";
import {
  calculateLeadScore,
  contactInfoForLeadDatabaseUpdate,
  getLeadContactSnapshot,
  getLeadFollowupStage,
  mergeContactForRuntime,
} from "@/services/leadService";
import { createSession, storeChatEvent, storeChatEventAsync } from "@/services/sessionService";
import { upsertVisitor } from "@/services/visitorService";
import {
  ingestUserTurn,
  updateConversationState,
  type ConversationTurnSignals,
} from "@/services/conversationStateService";
import { buildConciergePrompt } from "@/lib/promptBuilder";
import { getPrompt } from "@/lib/prompts";
import { flush as flushEventBus } from "@/lib/eventBus";
import { logRetrieval, logShown, logRefinement, logIgnoredProducts } from "@/services/recommendationAnalyticsService";
import { recordSignalsFromTurn } from "@/services/leadScoringService";
import { generateNextQuestion } from "@/lib/followupPlanner";
import type { FunnelStage } from "@/types/funnel";
import type { RecommendationFollowupReason } from "@/types/recommendationEvent";
import type { ChatEventType, ContactInfo } from "@/types/lead";
import type { ConversationState } from "@/types/conversationState";
import {
  type Dealer,
  allDealers,
  findDealers,
  dealerCoverageSummary,
  formatLocation,
  dealerFollowupQuestion,
  inferDealerLocationFromMessage,
  knownDealerStates,
  normalizeLoc,
  pickBestDealer,
} from "./handlers/dealer";
import {
  type Product,
  dedupeProductsById,
  fetchAllActiveProducts,
  filterByIntent,
  getSearchCategories,
  enrichProductIntent,
} from "./handlers/product";

type DirectCard = {
  id: string;
  name: string;
  category: string;
  price?: string;
  image_url?: string | null;
  url?: string;
  description?: string;
};
import {
  NOT_A_DEALER_CITY_REPLY,
  toTitleCaseLocation,
  inferProductContextFromText,
  resolveFollowupIntent,
  looksLikeDisplayComplaint,
  looksLikeRangeOverviewQuery,
  isContinuationReply,
  lastSubstantiveUserRequest,
  inferFollowupProductFilters,
} from "./handlers/intent";
import {
  userProvidedLeadSignals,
  recentlyOfferedDealerConnect,
  isAffirmativeLeadReply,
  hasContactInfo,
  hasValidIndianMobileInText,
  looksLikeDeferredContactCaptureReply,
} from "./handlers/contact";
import {
  sanitizeFollowupQuestion,
  stripCatalogueEchoFromIntro,
  stripTrailingFollowup,
} from "./handlers/response";
import { answerInstallationQuery } from "./handlers/installation";
import { answerArchitectQuery } from "./handlers/architect";
import { getCategoryRange, getTopLevelRange } from "@/lib/catalogueRange";
import { logRagEvent } from "@/lib/ragObservability";

const GREETING_PATTERN = /^(hi|hello|hey|hi there|hello there|good\s+(morning|afternoon|evening)|howdy|greetings?|thanks|thank\s+you|ok|okay)\s*[\.\!]?\s*$/i;

// Off by default for now — scope is product recommendation + dealer routing only.
// The handlers, prompts, and scraped data stay in place; flip these on later.
const installationSupportEnabled =
  process.env.ENABLE_INSTALLATION_SUPPORT === "true" || process.env.ENABLE_INSTALLATION_SUPPORT === "1";
const architectAssistantEnabled =
  process.env.ENABLE_ARCHITECT_ASSISTANT === "true" || process.env.ENABLE_ARCHITECT_ASSISTANT === "1";

function sanitizeHistory(rawHistory: unknown): ConversationMessage[] {
  if (!Array.isArray(rawHistory)) return [];
  return rawHistory
    .map((entry) => {
      if (!entry || typeof entry !== "object") return null;
      const role = (entry as { role?: unknown }).role;
      const content = String((entry as { content?: unknown }).content || "").trim().slice(0, 2000);
      if ((role !== "user" && role !== "assistant") || !content) return null;
      return { role, content } as ConversationMessage;
    })
    .filter((entry): entry is ConversationMessage => entry !== null)
    .slice(-8);
}

function formatPlannerHistory(history: ConversationMessage[]): string {
  return history
    .slice(-6)
    .map((entry) => `${entry.role === "user" ? "User" : "AskCary"}: ${entry.content}`)
    .join("\n");
}

/**
 * Scans a small window (not just the single most-recent turn) because a
 * question and a later, separate follow-up bubble (e.g. the soft contact-ask
 * chip) both land as distinct assistant history entries — checking only the
 * last one would miss a budget question asked one bubble earlier.
 */
function recentAssistantMentionedBudget(history: ConversationMessage[]): boolean {
  const blob = history
    .slice(-4)
    .filter((entry) => entry.role === "assistant")
    .map((entry) => entry.content)
    .join("\n");
  return /\bbudget\b|\bprice\b|\bcost\b/i.test(blob);
}

/** Vercel: let the full pipeline (several AI calls + search + writes) run up to a minute instead of the 10 s default. */
export const maxDuration = 60;

const MAX_MESSAGE_CHARS = 1500;
/** Under maxDuration, so WE answer with a friendly message instead of the host cutting the request off. */
const TURN_DEADLINE_MS = 50_000;
// Per IP. Deliberately generous: many Indian mobile users share one public IP (carrier-grade NAT), so a tight
// cap would lock out real customers. A script hammering the endpoint sends far more than this.
const RATE_LIMIT_PER_MINUTE = 120;

async function handleConciergePost(request: Request) {
  const ip = clientIp(request);
  if (ip !== "unknown") {
    const limit = checkRateLimit(`chat:${ip}`, RATE_LIMIT_PER_MINUTE, 60_000);
    if (!limit.ok) {
      return NextResponse.json(
        { error: "You're sending messages very quickly — please wait a few seconds and try again." },
        { status: 429, headers: { "Retry-After": String(limit.retryAfterSec) } }
      );
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<Response>((resolve) => {
    timer = setTimeout(
      () =>
        resolve(
          NextResponse.json({
            result: "Sorry, that is taking longer than expected. Please send your message again in a moment.",
            recommendations: [],
            dealers: [],
            reasoning: null,
            aiUsed: false,
            error: "timeout",
            followups: [],
          })
        ),
      TURN_DEADLINE_MS
    );
  });
  try {
    return await Promise.race([handleConcierge(request), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function handleConcierge(request: Request): Promise<Response> {
  try {
    const body = await request.json();
    const userRawMessage = String(body?.message || "").trim();
    if (userRawMessage.length > MAX_MESSAGE_CHARS) {
      return NextResponse.json(
        { error: `That message is a bit long — please keep it under ${MAX_MESSAGE_CHARS} characters.` },
        { status: 400 }
      );
    }
    const history = sanitizeHistory(body?.history);
    const incomingVisitorId =
      typeof body?.visitorId === "string" && body.visitorId.trim().length > 0
        ? body.visitorId.trim()
        : undefined;
    const activeSessionId = await createSession({
      sessionId: typeof body?.sessionId === "string" ? body.sessionId : undefined,
      source: typeof body?.source === "string" ? body.source : "chat_widget",
      deviceType: typeof body?.deviceType === "string" ? body.deviceType : undefined,
      visitorId: incomingVisitorId,
    });
    if (incomingVisitorId) {
      // Best-effort, non-blocking visitor row touch.
      void upsertVisitor(incomingVisitorId);
    }
    if (!userRawMessage) {
      return NextResponse.json(
        { error: "Missing message", sessionId: activeSessionId },
        { status: 400 }
      );
    }

    let leadSnapshotForWrite = await getLeadContactSnapshot(activeSessionId);
    // Read before any `updateLeadRecord` call could fire this turn (the deferred-lead-capture
    // branch further down writes a new stage but doesn't always return early), so this reflects
    // the *prior* turn's persisted stage — used to gate the soft contact-ask on "recommendations
    // were already shown before" without scanning rendered assistant text.
    const priorFollowupStage = await getLeadFollowupStage(activeSessionId);
    const allowContactPersist = shouldPersistContactFieldsFromUserTurn(history);

    const deferredQuery = await getDeferredProductQuery(activeSessionId);
    const completingDeferred =
      Boolean(deferredQuery) &&
      recentlyAskedForLeadDetails(history) &&
      hasContactInfo(extractLeadData(userRawMessage, undefined, history)) &&
      (() => {
        const contactOnly = extractLeadData(userRawMessage, undefined, []);
        const afterNamePhoneAsk = recentlyAskedNameAndPhoneCapture(history);
        const leadSignalsOk = afterNamePhoneAsk
          ? Boolean(
              contactOnly.phone || contactOnly.email || userMessageHasPhoneOrEmail(userRawMessage)
            )
          : userProvidedLeadSignals(userRawMessage, contactOnly);
        return leadSignalsOk;
      })();
    const pipelineMessage = completingDeferred && deferredQuery ? deferredQuery : userRawMessage;

    // High-volume per-turn analytics row — batched via the async event bus.
    storeChatEventAsync({
      sessionId: activeSessionId,
      role: "user",
      message: userRawMessage,
      eventType: "user_message",
      metadata: { historyCount: history.length, completingDeferred, deferredQuery: Boolean(deferredQuery) },
    });

    // Structured AI memory: extract slots from the latest user turn and merge
    // into conversation_state. Always best-effort — a failure must never block
    // the rest of the pipeline. The returned memory is used downstream by the
    // prompt builder (Part C) and the follow-up planner (Part F).
    let memory: ConversationState | null = null;
    let memoryIntentConfidence: number | null = null;
    let memoryBuyingConfidence: number | null = null;
    let turnSignals: ConversationTurnSignals = {
      greeting: false,
      farewell: false,
      gratitude: false,
      smallTalk: false,
      frustration: false,
      sentiment: null,
      dealerRequest: false,
      installationRequest: false,
      warrantyRequest: false,
      comparisonRequest: false,
      recommendationRequest: false,
      declinesRefinement: false,
      confidence: null,
    };
    // detectIntent needs only the message, not the memory update, so start it now and let the two AI calls
    // overlap (they ran strictly one after the other: ~1 s per turn). Turns answered by rules, or that return
    // early below, simply never use it.
    const speculativeIntent = resolveFollowupIntent(userRawMessage, history)
      ? null
      : detectIntent(pipelineMessage).catch(() => null);
    try {
      const ingest = await ingestUserTurn(activeSessionId, userRawMessage, history);
      memory = ingest.memory;
      turnSignals = ingest.extraction.turnSignals;
      if (typeof ingest.extraction.intentConfidence === "number") {
        memoryIntentConfidence = ingest.extraction.intentConfidence;
      }
      if (typeof ingest.extraction.buyingConfidence === "number") {
        memoryBuyingConfidence = ingest.extraction.buyingConfidence;
      }
    } catch (memoryError) {
      console.error("[concierge] memory ingest failed", memoryError);
    }

    // Name is durable memory, independent of full lead capture (phone/email) —
    // acknowledged at most once per session by whichever response branch
    // actually speaks to the user this turn.
    const nameAcknowledged = Boolean(
      memory?.preferences && (memory.preferences as Record<string, unknown>).name_acknowledged_at
    );
    const acknowledgeNameIfNeeded = async () => {
      if (!memory?.userName || nameAcknowledged) return;
      try {
        await updateConversationState(activeSessionId, {
          preferences: { name_acknowledged_at: new Date().toISOString() },
        });
      } catch (nameAckError) {
        console.error("[concierge] failed to mark name acknowledged", nameAckError);
      }
    };

    // A phone-shaped reply to our contact ask that isn't a valid Indian mobile (e.g. "4848447474" —
    // mobiles start with 6-9). Outside the deferred-query flow this used to be dropped silently: nothing was
    // saved, the bot never said so, and it kept asking for the number the user believed they had given.
    const attemptedInvalidMobile =
      recentlyAskedForLeadDetails(history) &&
      !hasValidIndianMobileInText(userRawMessage) &&
      !/[\w.+-]+@[\w.-]+\.[a-z]{2,}/i.test(userRawMessage) &&
      userRawMessage.replace(/\D/g, "").length >= 8;
    if (
      (deferredQuery &&
        recentlyAskedForLeadDetails(history) &&
        !completingDeferred &&
        !hasValidIndianMobileInText(userRawMessage) &&
        looksLikeDeferredContactCaptureReply(userRawMessage, history, true)) ||
      attemptedInvalidMobile
    ) {
      const partial = extractLeadData(userRawMessage, undefined, history);
      const digits = userRawMessage.replace(/\D/g, "");
      const wrongOrPlaceholderMobile = digits.length >= 8;
      const knownName = partial.name || memory?.userName || null;
      if (knownName) {
        const salesIntentEarly = detectSalesIntent(userRawMessage, undefined, history);
        await updateLeadRecord({
          sessionId: activeSessionId,
          contactInfo: contactInfoForLeadDatabaseUpdate(
            { name: knownName },
            leadSnapshotForWrite,
            true
          ),
          salesIntent: salesIntentEarly,
          stage: "lead_requested",
          extraScore: 0,
        });
        leadSnapshotForWrite = await getLeadContactSnapshot(activeSessionId);
      }
      const nameFrag = knownName ? `Thanks, ${knownName}. ` : "";
      const reply = wrongOrPlaceholderMobile
        ? `${nameFrag}That number doesn't look like a valid Indian mobile (10 digits starting with 6, 7, 8, or 9). Please send it again — for example: 9876543210.`
        : `${nameFrag}Please share your 10-digit Indian mobile number (starting with 6–9) so I can show your catalogue recommendations.`;
      const trimmed = reply.trim();
      await storeChatEvent({
        sessionId: activeSessionId,
        role: "assistant",
        message: trimmed,
        eventType: "assistant_message",
        metadata: { followupStage: "lead_requested", invalidOrMissingMobile: true },
      });
      return NextResponse.json({
        result: trimmed,
        recommendations: [],
        dealers: [],
        reasoning: null,
        aiUsed: true,
        error: undefined,
        followups: [],
        assistantMessages: [{ result: trimmed, dealers: [], aiUsed: true }],
        sessionId: activeSessionId,
      });
    }

    const earlyContactInfo = extractLeadData(userRawMessage, undefined, history);
    const contactFromUserMessageOnly = extractLeadData(userRawMessage, undefined, []);
    const afterNamePhoneAsk = recentlyAskedNameAndPhoneCapture(history);
    const leadSignalsOk = afterNamePhoneAsk
      ? Boolean(
          contactFromUserMessageOnly.phone ||
            contactFromUserMessageOnly.email ||
            userMessageHasPhoneOrEmail(userRawMessage)
        )
      : userProvidedLeadSignals(userRawMessage, contactFromUserMessageOnly);
    // The contact ask must be one of the last few messages. Looking 8 back meant that once a phone number or city had
    // appeared, every later short reply ("Ok", "So", "No") counted as the shopper submitting their details.
    if (recentlyAskedForLeadDetails(history.slice(-3)) && hasContactInfo(earlyContactInfo) && leadSignalsOk) {
      const salesIntent = detectSalesIntent(userRawMessage, undefined, history);
      await updateLeadRecord({
        sessionId: activeSessionId,
        contactInfo: contactInfoForLeadDatabaseUpdate(earlyContactInfo, leadSnapshotForWrite, true),
        salesIntent,
        stage: "lead_captured",
        extraScore: 5,
      });
      leadSnapshotForWrite = await getLeadContactSnapshot(activeSessionId);
      if (!completingDeferred) {
        await storeChatEvent({
          sessionId: activeSessionId,
          role: "assistant",
          message: "Thanks, I have shared your details with the Carysil team.",
          eventType: "assistant_message",
          metadata: { leadCaptured: true, followupStage: "lead_captured" },
        });
      }
      await storeChatEvent({
        sessionId: activeSessionId,
        role: "system",
        message: "Lead captured",
        eventType: "lead_captured",
        metadata: earlyContactInfo,
      });
      await storeAnalyticsEvent({
        sessionId: activeSessionId,
        query: userRawMessage,
        detectedIntent: salesIntent.intent,
        category: salesIntent.category,
        budgetType: salesIntent.budget_type,
        city: earlyContactInfo.city || salesIntent.city,
        eventType: "lead_captured",
        metadata: {
          followupStage: "lead_captured",
          hasPhone: Boolean(earlyContactInfo.phone),
          hasEmail: Boolean(earlyContactInfo.email),
          hasCity: Boolean(earlyContactInfo.city),
        },
      });
      if (!completingDeferred) {
        return NextResponse.json({
          result: "Thanks, I have your details. Our Carysil team will reach out shortly with pricing, availability, or dealer support.",
          recommendations: [],
          dealers: [],
          reasoning: null,
          aiUsed: true,
          error: undefined,
          sessionId: activeSessionId,
        });
      }
      await clearDeferredProductQuery(activeSessionId);
    }

    if (recentlyOfferedDealerConnect(history) && isAffirmativeLeadReply(userRawMessage)) {
      const salesIntent = detectSalesIntent(userRawMessage, undefined, history);
      const reply = "Great — please share your city and phone number, and our Carysil partner can help you with availability, pricing, and the nearest dealer.";
      await updateLeadRecord({
        sessionId: activeSessionId,
        contactInfo: {},
        salesIntent,
        stage: "lead_requested",
        extraScore: 2,
      });
      await storeChatEvent({
        sessionId: activeSessionId,
        role: "assistant",
        message: reply,
        eventType: "assistant_message",
        metadata: { leadPrompted: true, followupStage: "lead_requested" },
      });
      await storeChatEvent({
        sessionId: activeSessionId,
        role: "system",
        message: "Lead details requested",
        eventType: "lead_prompted",
        metadata: { reason: "user_accepted_dealer_connect" },
      });
      await storeAnalyticsEvent({
        sessionId: activeSessionId,
        query: userRawMessage,
        detectedIntent: salesIntent.intent,
        category: salesIntent.category,
        budgetType: salesIntent.budget_type,
        city: salesIntent.city,
        eventType: "lead_prompted",
        metadata: { reason: "user_accepted_dealer_connect" },
      });
      return NextResponse.json({
        result: reply,
        recommendations: [],
        dealers: [],
        reasoning: null,
        aiUsed: true,
        error: undefined,
        sessionId: activeSessionId,
      });
    }

    // Pure small talk (greeting/farewell/gratitude/chit-chat with no product or
    // dealer request) → warm LLM-generated reply, no catalogue search. The
    // analyzer already commits to `smallTalk: false` whenever a message mixes
    // a greeting with a real request (e.g. "hello, looking for a sink"); the
    // cheap regex/keyword checks below are a belt-and-suspenders guard against
    // routing an actionable message down this fast path.
    const hasNoActionableIntent =
      !turnSignals.dealerRequest &&
      !turnSignals.installationRequest &&
      !turnSignals.warrantyRequest &&
      !turnSignals.comparisonRequest &&
      !turnSignals.recommendationRequest;
    const isPureSmallTalk =
      (turnSignals.smallTalk ||
        turnSignals.greeting ||
        turnSignals.farewell ||
        turnSignals.gratitude ||
        GREETING_PATTERN.test(userRawMessage)) &&
      hasNoActionableIntent &&
      !inferProductContextFromText(userRawMessage);

    if (isPureSmallTalk) {
      const planned = await planSmallTalkResponse({
        userMessage: userRawMessage,
        historyLines: formatPlannerHistory(history),
        greeting: turnSignals.greeting || GREETING_PATTERN.test(userRawMessage),
        farewell: turnSignals.farewell,
        gratitude: turnSignals.gratitude,
        smallTalk: turnSignals.smallTalk,
        userName: memory?.userName ?? null,
        nameAcknowledged,
        sentiment: turnSignals.sentiment,
      });
      void acknowledgeNameIfNeeded();
      const salesIntent = detectSalesIntent(userRawMessage, undefined, history);
      await storeChatEvent({
        sessionId: activeSessionId,
        role: "assistant",
        message: planned.message,
        eventType: "assistant_message",
        metadata: { smallTalk: true, dialogPlannerGpt: planned.gptUsed },
      });
      await storeAnalyticsEvent({
        sessionId: activeSessionId,
        query: userRawMessage,
        detectedIntent: salesIntent.intent,
        category: salesIntent.category,
        budgetType: salesIntent.budget_type,
        city: salesIntent.city,
      });
      return NextResponse.json({
        result: planned.message,
        recommendations: [],
        dealers: [],
        reasoning: null,
        aiUsed: true,
        error: undefined,
        followups: planned.followups,
        sessionId: activeSessionId,
      });
    }

    // Two answers that need no AI call, so they also work when intent detection is unavailable:
    // the Bobby Deol / Farmhouse Collection (lib/farmhouseCollection.ts), and a typed product name such as
    // "serene d100b" (lib/productNameMatch.ts). Both reply with product cards.
    const collectionAnswer = answerCollectionQuestion(userRawMessage);
    let direct: { reply: string; cards: DirectCard[]; followups: string[]; reason: string } | null = collectionAnswer
      ? {
          reply: collectionAnswer.message,
          cards: collectionAnswer.pieces,
          followups: collectionAnswer.followups,
          reason: "farmhouseCollection",
        }
      : null;
    if (!direct) {
      const catalog: DirectCard[] = await fetchAllActiveProducts().catch(() => []);
      const inCatalog = new Set(catalog.map((p) => p.id));
      const named = matchProductsByName(userRawMessage, [
        ...catalog,
        ...collectionPieces.filter((p) => !inCatalog.has(p.id)),
      ]);
      if (named.length > 0) {
        const shown = named.slice(0, 4);
        direct = {
          reply:
            named.length === 1
              ? `Here’s the ${shown[0].name}. Would you like help finding a dealer for it?`
              : `I found ${named.length} products matching that name. Here ${shown.length < named.length ? "are the closest" : "they are"}. Which one do you mean?`,
          cards: shown,
          followups: [],
          reason: "productNameMatch",
        };
      }
    }
    if (direct) {
      const salesIntent = detectSalesIntent(userRawMessage, undefined, history);
      await storeChatEvent({
        sessionId: activeSessionId,
        role: "assistant",
        message: direct.reply,
        eventType: "assistant_message",
        metadata: { [direct.reason]: true, productIds: direct.cards.map((p) => p.id) },
      });
      await storeAnalyticsEvent({
        sessionId: activeSessionId,
        query: userRawMessage,
        detectedIntent: salesIntent.intent,
        category: salesIntent.category ?? direct.cards[0]?.category,
        budgetType: salesIntent.budget_type,
        city: salesIntent.city,
      });
      return NextResponse.json({
        result: direct.reply,
        recommendations: direct.cards.map((p) => ({
          id: p.id,
          name: p.name,
          category: p.category,
          price: p.price,
          image_url: p.image_url ?? undefined,
          url: p.url,
          description: p.description,
        })),
        dealers: [],
        reasoning: null,
        aiUsed: false,
        error: undefined,
        followups: direct.followups,
        sessionId: activeSessionId,
      });
    }

    // Step 1: Detect intent (categories + optional clarification)
    const historyIntent = resolveFollowupIntent(userRawMessage, history);
    let intent = historyIntent || (await speculativeIntent) || (await detectIntent(pipelineMessage));
    // A bare "no preference" / "show me options" reply: the product it refers to is in the shopper's earlier request.
    // resolveFollowupIntent can only recognise a few product words, and otherwise falls back to whatever product word
    // the assistant used in its own sentence ("a colander for your sink" → Sink). Classify the earlier request itself.
    const earlierRequest = isContinuationReply(userRawMessage) ? lastSubstantiveUserRequest(history) : null;
    if (earlierRequest && !intent.dealer_intent && !inferProductContextFromText(earlierRequest)) {
      const earlierIntent = await detectIntent(earlierRequest);
      if (!earlierIntent.dealer_intent && earlierIntent.categories.length > 0) {
        intent = {
          ...intent,
          categories: earlierIntent.categories,
          asking_clarification: false,
          clarification_message: null,
          filters: { ...earlierIntent.filters, ...intent.filters },
        };
      }
    }
    // "I can't see the products" — resolveFollowupIntent already recovers the last
    // product category so this re-runs retrieval instead of re-clarifying; this flag
    // just lets the eventual response acknowledge the complaint when it succeeds.
    const isDisplayComplaint = looksLikeDisplayComplaint(userRawMessage);
    // "What all products do you have?" asks about the RANGE, not for specific
    // SKUs. Resolved here (not at the range branch below) because a no-category
    // range question makes detectIntent set asking_clarification, and the
    // clarification branch would otherwise early-return before the range branch
    // is ever reached — sending "what all products do you have" back a "what are
    // you looking for?" question instead of the answer.
    //
    // Skipped when the turn carries concrete constraints ("what quartz sinks do
    // you have under 20000" is a filtered product request, not a range question).
    // Note: hasProductRefinement() is NOT usable as this guard — it returns true
    // for the bare word "appliances", which would suppress the exact case being
    // fixed here.
    const hasConcreteProductFilters =
      Boolean(
        intent.filters?.material ||
          intent.filters?.price_range ||
          intent.filters?.size ||
          intent.filters?.style
      ) || /\b(under|below|above|over|budget|cheap|premium|luxury|₹|rs\.?\s*\d|\d{4,})\b/i.test(userRawMessage);
    // "What bath tubs do you have?" reads as a range question, but the honest
    // answer is "we don't stock those" — leave those to the clarification branch,
    // which already says so and then lists what we do have.
    const isRangeOverviewQuery =
      !intent.dealer_intent &&
      !hasConcreteProductFilters &&
      !mentionsOutOfCatalogueProduct(userRawMessage) &&
      looksLikeRangeOverviewQuery(userRawMessage);
    const messageHasProductContext = Boolean(
      inferProductContextFromText(userRawMessage) || inferProductContextFromText(pipelineMessage)
    );
    const isOpenPreferenceReply =
      /\b(any|anything|any\s+one|no\s+preference|no\s+preferences|whatever)\b/i.test(userRawMessage) ||
      /\b(any|anything|any\s+one|no\s+preference|no\s+preferences|whatever)\b/i.test(pipelineMessage);
    const resolvedAsContextReply = Boolean(historyIntent) && (!messageHasProductContext || isOpenPreferenceReply);
    const salesIntent = detectSalesIntent(completingDeferred ? pipelineMessage : userRawMessage, intent, history);
    const contactInfo = extractLeadData(userRawMessage, salesIntent, history);
    // The regex-based name extractor in leadService doesn't cover every phrasing
    // (e.g. "myself Vijay"). Prefer the analyzer's memory.userName when the
    // regex chain found nothing this turn — same PII-persist gating still
    // applies downstream via contactInfoForLeadDatabaseUpdate/allowContactPersist.
    if (!contactInfo.name && memory?.userName) {
      contactInfo.name = memory.userName;
    }
    const interestedProduct = intent.categories?.length ? intent.categories.join(", ") : salesIntent.category;
    if (intent.dealer_intent && (!intent.location || (!intent.location.city && !intent.location.state))) {
      const inferredLocation = inferDealerLocationFromMessage(userRawMessage, NOT_A_DEALER_CITY_REPLY);
      if (inferredLocation) {
        intent.location = inferredLocation;
        intent.asking_clarification = false;
        intent.clarification_message = null;
      }
    }

    // Clarification loop guard: `detectIntent`/`shouldAskBeforeProductRecommendations`
    // are pure per-message checks with no memory of prior turns, so a vague-but-declining
    // reply ("no preference", "just sinks") gets re-asked the same question forever.
    // Reuse the analyzer's `declinesRefinement` signal plus a small per-category attempt
    // counter (persisted in the existing `preferences` JSONB — no new column) to force at
    // most one clarification attempt per category, then always fall through to recommendations.
    //
    // A decline reply that drops the product word entirely (e.g. "anything is fine" after
    // "I want a faucet") loses `intent.categories` too, since detectIntent/resolveFollowupIntent
    // only look at the current message. Recover the category from the durable `memory.category`
    // slot (populated by the same analyzer, preserved across turns via COALESCE) in that case.
    //
    // Same context-loss shape shows up for a genuine (non-declining) answer that's just a bare
    // number replying to a budget question ("5000") — recover the category the same way, gated
    // on the assistant having recently asked about budget/price/cost so an unprompted phone
    // number or pincode doesn't get misread as a budget answer.
    const isBareNumericBudgetReply =
      /^\s*(?:rs\.?|₹)?\s*[\d,]+\s*$/i.test(userRawMessage) && recentAssistantMentionedBudget(history);
    if (
      !intent.dealer_intent &&
      intent.categories.length === 0 &&
      (turnSignals.declinesRefinement || isBareNumericBudgetReply) &&
      memory?.category &&
      (CATEGORIES as readonly string[]).includes(memory.category)
    ) {
      intent.categories = [memory.category as ProductCategory];
    }
    const clarificationMemo =
      (memory?.preferences as { clarification?: { category?: string; attempts?: number } } | undefined)
        ?.clarification ?? null;
    const clarificationCategory = intent.categories?.[0] ?? null;
    const clarificationAttemptsExhausted = Boolean(
      clarificationCategory &&
        clarificationMemo?.category === clarificationCategory &&
        (clarificationMemo.attempts ?? 0) >= 1
    );
    const suppressClarification =
      !intent.dealer_intent &&
      intent.categories.length === 1 &&
      (turnSignals.declinesRefinement || clarificationAttemptsExhausted || isBareNumericBudgetReply);
    if (suppressClarification) {
      intent.asking_clarification = false;
      intent.clarification_message = null;
    }

    await storeAnalyticsEvent({
      sessionId: activeSessionId,
      query: userRawMessage,
      detectedIntent: salesIntent.intent,
      category: salesIntent.category,
      budgetType: salesIntent.budget_type,
      city: contactInfo.city || salesIntent.city,
    });

    const broadProductFollowups = buildRecommendationFollowups(pipelineMessage, intent);
    if (!suppressClarification && shouldAskBeforeProductRecommendations(pipelineMessage, intent, resolvedAsContextReply, history)) {
      const planned = await planClarificationWithGPT({
        mode: "pre_catalogue",
        userMessage: userRawMessage,
        historyLines: formatPlannerHistory(history),
        intent: {
          categories: intent.categories,
          asking_clarification: intent.asking_clarification,
          dealer_intent: intent.dealer_intent,
          filters: intent.filters,
        },
        salesIntent: {
          intent: salesIntent.intent,
          category: salesIntent.category ?? undefined,
          budget_type: salesIntent.budget_type,
        },
        backendOpeningHint: getProductClarificationMessage(intent),
        backendSuggestedChips: broadProductFollowups,
        userVolunteeredPhone: hasValidIndianMobileInText(userRawMessage),
        userName: memory?.userName ?? null,
        nameAcknowledged,
        sentiment: turnSignals.sentiment,
      });
      const reply = planned.message;
      void acknowledgeNameIfNeeded();
      if (clarificationCategory) {
        void updateConversationState(activeSessionId, {
          preferences: {
            clarification: {
              category: clarificationCategory,
              attempts: (clarificationMemo?.attempts ?? 0) + 1,
            },
          },
        });
      }
      await updateLeadRecord({
        sessionId: activeSessionId,
        contactInfo: contactInfoForLeadDatabaseUpdate(contactInfo, leadSnapshotForWrite, allowContactPersist),
        salesIntent,
        interestedProductLabel: interestedProduct ?? null,
        stage: "preferences_collected",
      });
      await storeChatEvent({
        sessionId: activeSessionId,
        role: "assistant",
        message: reply,
        eventType: "assistant_message",
        metadata: {
          followups: planned.followups,
          detectedIntent: salesIntent.intent,
          followupStage: "preferences_collected",
          dialogPlannerGpt: planned.gptUsed,
        },
      });
      return NextResponse.json({
        result: reply,
        recommendations: [],
        dealers: [],
        reasoning: null,
        aiUsed: true,
        error: undefined,
        followups: planned.followups,
        sessionId: activeSessionId,
      });
    }

    // "Show all dealers" / "India" after dealer prompt → return full dealer list.
    const wantsAllDealers =
      /\b(all\s+dealers|show\s+all\s+dealers|list\s+(all\s+)?dealers)\b/i.test(userRawMessage) ||
      /\b(india|pan\s*india|all\s+india|across\s+india|anywhere\s+in\s+india)\b/i.test(userRawMessage);
    if (intent.dealer_intent && wantsAllDealers) {
      const result = "Here are Carysil dealers across India. You can contact them for availability and pricing. Pick a city below to see dealers near you, or contact any from the list.";
      const dealers = allDealers.slice(0, 30);
      const allIndiaFollowup = dealerFollowupQuestion({
        dealerCount: dealers.length,
        cityShort: null,
        locationLabel: "",
        allIndia: true,
      });
      await updateLeadRecord({
        sessionId: activeSessionId,
        contactInfo: contactInfoForLeadDatabaseUpdate(contactInfo, leadSnapshotForWrite, allowContactPersist),
        salesIntent,
        interestedProductLabel: interestedProduct ?? null,
        dealersShown: dealers.length,
        stage: "dealer_offered",
      });
      await storeChatEvent({
        sessionId: activeSessionId,
        role: "assistant",
        message: `${result}\n\n${allIndiaFollowup}`,
        eventType: "assistant_message",
        metadata: {
          dealerCount: dealers.length,
          allIndia: true,
          followupStage: "dealer_offered",
          followups: [allIndiaFollowup],
        },
      });
      await storeChatEvent({
        sessionId: activeSessionId,
        role: "system",
        message: "Dealer results shown",
        eventType: "dealer_results_shown",
        metadata: { dealerCount: dealers.length, allIndia: true },
      });
      await storeAnalyticsEvent({
        sessionId: activeSessionId,
        query: userRawMessage,
        detectedIntent: salesIntent.intent,
        category: salesIntent.category,
        budgetType: salesIntent.budget_type,
        city: contactInfo.city || salesIntent.city,
        eventType: "dealer_request",
        metadata: { dealerCount: dealers.length, allIndia: true },
      });
      await storeChatEvent({
        sessionId: activeSessionId,
        role: "system",
        message: allIndiaFollowup,
        eventType: "followup_question_asked",
        metadata: { context: "dealer_all_india" },
      });
      return NextResponse.json({
        result,
        recommendations: [],
        dealers,
        reasoning: null,
        aiUsed: true,
        error: undefined,
        followups: [allIndiaFollowup],
        followupQuestion: allIndiaFollowup,
        sessionId: activeSessionId,
      });
    }

    // Feature-flagged off for now (product recommendation + dealer routing only) —
    // set ENABLE_INSTALLATION_SUPPORT=true to re-enable. Handler/prompt/data stay
    // in place; disabled here just skips the branch so these intents fall through
    // to the normal recommendation flow like any other message.
    if (
      installationSupportEnabled &&
      !intent.dealer_intent &&
      salesIntent.intent === "installation_inquiry"
    ) {
      const installationCategory = intent.categories.length > 0 ? intent.categories.join(", ") : null;
      // Grounded in real carysil.com FAQ content (see lib/documentSearch.ts +
      // handlers/installation.ts) instead of a canned clarifying question —
      // answers directly when we have a confirmed source, otherwise escalates
      // to a dealer/support contact rather than guessing at installation steps.
      const installationAnswer = await answerInstallationQuery(userRawMessage, installationCategory);
      await updateLeadRecord({
        sessionId: activeSessionId,
        contactInfo: contactInfoForLeadDatabaseUpdate(contactInfo, leadSnapshotForWrite, allowContactPersist),
        salesIntent,
        interestedProductLabel: interestedProduct ?? null,
        stage: "preferences_collected",
      });
      await storeChatEvent({
        sessionId: activeSessionId,
        role: "assistant",
        message: installationAnswer.message,
        eventType: "assistant_message",
        metadata: {
          installationSupport: true,
          detectedIntent: salesIntent.intent,
          matched: installationAnswer.matched,
          sources: installationAnswer.sources,
        },
      });
      await storeAnalyticsEvent({
        sessionId: activeSessionId,
        query: userRawMessage,
        detectedIntent: salesIntent.intent,
        category: salesIntent.category,
        budgetType: salesIntent.budget_type,
        city: contactInfo.city || salesIntent.city,
        // Distinct from the generic "installation_request" intent-tracking event above —
        // this tells the dashboard whether the FAQ knowledge base actually covered the
        // question, which is the signal for deciding whether to invest in sourcing real
        // internal manuals (see plans/for-ask-cary-spicy-planet.md Phase 1).
        eventType: installationAnswer.matched ? "installation_answered" : "installation_escalated",
        metadata: { categories: intent.categories, sources: installationAnswer.sources },
      });
      return NextResponse.json({
        result: installationAnswer.message,
        recommendations: [],
        dealers: [],
        reasoning: null,
        aiUsed: true,
        error: undefined,
        followups: installationAnswer.followups,
        sessionId: activeSessionId,
      });
    }

    // Architect/designer/contractor persona (see resolvePersona in
    // services/conversationStateService.ts — sticky once detected, folded into
    // memory.preferences.persona rather than a new column). Only takes over when
    // there's also a concrete product category this turn; pure chit-chat from a
    // professional still goes through the normal small-talk path below.
    // Feature-flagged off for now — set ENABLE_ARCHITECT_ASSISTANT=true to
    // re-enable; handler/prompt stay in place, this just skips the branch.
    const userPersona = (memory?.preferences as { persona?: string } | undefined)?.persona;
    if (
      architectAssistantEnabled &&
      userPersona === "professional" &&
      !intent.dealer_intent &&
      !turnSignals.smallTalk &&
      intent.categories.length > 0
    ) {
      const architectAnswer = await answerArchitectQuery(userRawMessage, intent.categories);
      await updateLeadRecord({
        sessionId: activeSessionId,
        contactInfo: contactInfoForLeadDatabaseUpdate(contactInfo, leadSnapshotForWrite, allowContactPersist),
        salesIntent,
        interestedProductLabel: interestedProduct ?? null,
        stage: "preferences_collected",
      });
      await storeChatEvent({
        sessionId: activeSessionId,
        role: "assistant",
        message: architectAnswer.message,
        eventType: "assistant_message",
        metadata: { architectAssistant: true, sources: architectAnswer.sources },
      });
      await storeAnalyticsEvent({
        sessionId: activeSessionId,
        query: userRawMessage,
        detectedIntent: salesIntent.intent,
        category: salesIntent.category,
        budgetType: salesIntent.budget_type,
        city: contactInfo.city || salesIntent.city,
        eventType: "architect_query_answered",
        metadata: { categories: intent.categories, sources: architectAnswer.sources },
      });
      return NextResponse.json({
        result: architectAnswer.message,
        recommendations: [],
        dealers: [],
        reasoning: null,
        aiUsed: true,
        error: undefined,
        followups: architectAnswer.followups,
        sessionId: activeSessionId,
      });
    }

    if (intent.asking_clarification && intent.clarification_message && !isRangeOverviewQuery) {
      const backendChips = await buildIntentClarificationFollowups(intent, userRawMessage);
      const planned = await planClarificationWithGPT({
        mode: "intent_clarification",
        userMessage: userRawMessage,
        historyLines: formatPlannerHistory(history),
        intent: {
          categories: intent.categories,
          asking_clarification: intent.asking_clarification,
          dealer_intent: intent.dealer_intent,
          filters: intent.filters,
          clarification_hint: intent.clarification_message,
        },
        salesIntent: {
          intent: salesIntent.intent,
          category: salesIntent.category ?? undefined,
          budget_type: salesIntent.budget_type,
        },
        backendOpeningHint: intent.clarification_message,
        backendSuggestedChips: backendChips,
        userVolunteeredPhone: hasValidIndianMobileInText(userRawMessage),
        userName: memory?.userName ?? null,
        nameAcknowledged,
        sentiment: turnSignals.sentiment,
      });
      void acknowledgeNameIfNeeded();
      if (clarificationCategory) {
        void updateConversationState(activeSessionId, {
          preferences: {
            clarification: {
              category: clarificationCategory,
              attempts: (clarificationMemo?.attempts ?? 0) + 1,
            },
          },
        });
      }

      await updateLeadRecord({
        sessionId: activeSessionId,
        contactInfo: contactInfoForLeadDatabaseUpdate(contactInfo, leadSnapshotForWrite, allowContactPersist),
        salesIntent,
        interestedProductLabel: interestedProduct ?? null,
        stage: "preferences_collected",
      });
      await storeChatEvent({
        sessionId: activeSessionId,
        role: "assistant",
        message: planned.message,
        eventType: "assistant_message",
        metadata: {
          followups: planned.followups,
          detectedIntent: salesIntent.intent,
          dialogPlannerGpt: planned.gptUsed,
        },
      });
      return NextResponse.json({
        result: planned.message,
        recommendations: [],
        dealers: [],
        reasoning: null,
        aiUsed: true,
        error: undefined,
        followups: planned.followups,
        sessionId: activeSessionId,
      });
    }

    // Step 2: Dealer intent — filter dealers by location and return
    if (intent.dealer_intent && intent.location && (intent.location.city || intent.location.state)) {
      // Locality-aware: ranks dealers whose address matches the area the user named
      // ("near Palasia in Indore") ahead of the rest of the city.
      const lookup = findDealers(intent.location, userRawMessage, { nearest: intent.nearest });
      const dealers = lookup.dealers;
      // Dealers from a *different* city (the "nearest ones" answer) are shown on request only —
      // never auto-assigned, so a Hyderabad lead isn't silently routed to a dealer 300 km away.
      const showingNearbyCities = Boolean(intent.nearest && lookup.unservedPlace && dealers.length > 0);
      const bestDealer = showingNearbyCities
        ? null
        : pickBestDealer(dealers, intent.categories?.[0] ?? salesIntent.category ?? null);
      const resolvedCity = lookup.cities[0] ?? null;
      const locationLabel = resolvedCity ?? lookup.state ?? lookup.unservedPlace ?? formatLocation(intent.location);
      const parentPlace = resolvedCity ?? lookup.unservedPlace ?? null;
      const areaPlace = lookup.areaLabel
        ? `${lookup.areaLabel}${parentPlace ? `, ${parentPlace}` : ""}`
        : null;
      const nearbyList = (lookup.nearbyCities ?? [])
        .map((n) => `${n.city} (~${n.km} km)`)
        .join(", ")
        .replace(/, ([^,]*)$/, " and $1");
      const resultMessage = showingNearbyCities
        ? `We don't have a dealer in ${locationLabel} yet. The closest Carysil dealers are in ${nearbyList}. Distances are in a straight line, so by road it will be longer. You can call or email them for availability and pricing.`
        : dealers.length === 0
          ? `We don't have a listed dealer in ${areaPlace ?? locationLabel} yet. Our dealers are currently in ${dealerCoverageSummary()}. You can also reach our team at carysil.com/reach-us.`
          : lookup.areaMatchCount > 0
            ? `Here are Carysil dealers near ${areaPlace ?? locationLabel}. The closest matches are listed first — you can call or email them for availability and pricing.`
            : lookup.areaLabel
              ? `I couldn't find a dealer listed specifically near ${lookup.areaLabel}, so here are Carysil dealers in ${locationLabel}. You can call or email them for availability and pricing.`
              : `Here are Carysil dealers in ${locationLabel}. You can call or email them for availability and pricing.`;
      const cityShort = resolvedCity ?? lookup.unservedPlace ?? intent.location.city?.trim() ?? null;
      const postDealerFollowup = dealerFollowupQuestion({
        dealerCount: dealers.length,
        cityShort,
        locationLabel,
        allIndia: false,
        offerNearestTo:
          !intent.nearest && lookup.unservedPlace && (lookup.nearbyCities?.length ?? 0) > 0
            ? lookup.unservedPlace
            : undefined,
      });
      const cityForLead = contactInfo.city || resolvedCity || intent.location.city || intent.location.state;
      await updateLeadRecord({
        sessionId: activeSessionId,
        contactInfo: contactInfoForLeadDatabaseUpdate(
          { ...contactInfo, city: cityForLead ?? undefined },
          leadSnapshotForWrite,
          allowContactPersist
        ),
        salesIntent,
        interestedProductLabel: interestedProduct ?? null,
        dealersShown: dealers.length,
        stage: "dealer_offered",
        assignedDealerId: bestDealer?.id ?? null,
      });
      await storeChatEvent({
        sessionId: activeSessionId,
        role: "assistant",
        message: `${resultMessage}\n\n${postDealerFollowup}`,
        eventType: "assistant_message",
        metadata: {
          dealerCount: dealers.length,
          location: intent.location,
          followupStage: "dealer_offered",
          followups: [postDealerFollowup],
        },
      });
      await storeChatEvent({
        sessionId: activeSessionId,
        role: "system",
        message: "Dealer results shown",
        eventType: "dealer_results_shown",
        metadata: { dealerCount: dealers.length, location: intent.location },
      });
      if (bestDealer) {
        await storeChatEvent({
          sessionId: activeSessionId,
          role: "system",
          message: "Lead routed to dealer",
          eventType: "dealer_assigned",
          metadata: {
            dealerId: bestDealer.id,
            dealerName: bestDealer.name,
            city: bestDealer.city,
            state: bestDealer.state,
          },
        });
      }
      await storeChatEvent({
        sessionId: activeSessionId,
        role: "system",
        message: postDealerFollowup,
        eventType: "followup_question_asked",
        metadata: { context: "dealer_location", location: intent.location },
      });
      await storeAnalyticsEvent({
        sessionId: activeSessionId,
        query: userRawMessage,
        detectedIntent: salesIntent.intent,
        category: salesIntent.category,
        budgetType: salesIntent.budget_type,
        city: cityForLead,
        eventType: "dealer_request",
        metadata: { dealerCount: dealers.length, location: intent.location },
      });
      await storeAnalyticsEvent({
        sessionId: activeSessionId,
        query: userRawMessage,
        detectedIntent: salesIntent.intent,
        category: salesIntent.category,
        budgetType: salesIntent.budget_type,
        city: cityForLead,
        eventType: "followup_question_asked",
        metadata: { context: "dealer_location", question: postDealerFollowup },
      });
      return NextResponse.json({
        result: resultMessage,
        recommendations: [],
        dealers: dealers.slice(0, 10),
        assignedDealer: bestDealer ? { id: bestDealer.id, name: bestDealer.name } : null,
        reasoning: null,
        aiUsed: true,
        error: undefined,
        followups: [postDealerFollowup],
        followupQuestion: postDealerFollowup,
        sessionId: activeSessionId,
      });
    }

    // Recommendations are never gated on contact info — the assistant helps
    // first and only offers to capture a phone/email afterwards (see the
    // follow-up decision below, which reuses shouldAskLeadQuestion /
    // buildContactCaptureFollowupChip). `hasFullContact` is still tracked for
    // scoring and for the follow-up engine's own contact-aware branches.
    leadSnapshotForWrite = await getLeadContactSnapshot(activeSessionId);
    const contactMergedForCatalog = mergeContactForRuntime(
      contactInfo,
      leadSnapshotForWrite,
      allowContactPersist
    );
    const hasFullContact = Boolean(contactMergedForCatalog.phone || contactMergedForCatalog.email);
    const contactForEngine: ContactInfo = contactMergedForCatalog;

    // Answer range questions from live catalogue data (lib/catalogueRange.ts)
    // instead of 4 arbitrary product cards, then let the user drill into a
    // sub-type. `isRangeOverviewQuery` is resolved up at intent detection so the
    // clarification branch can defer to it — see the comment there.
    if (isRangeOverviewQuery && !turnSignals.smallTalk) {
      const rangeCategory = intent.categories.length === 1 ? intent.categories[0] : null;
      // Categories with a single sub-type (Faucet, Disposer) have no meaningful
      // breakdown to show — a one-item "range" reads worse than just showing
      // products, so those fall through to the normal recommendation flow.
      const subTypes = rangeCategory ? await getCategoryRange(rangeCategory) : [];
      const topLevel = rangeCategory ? [] : await getTopLevelRange();
      const entries = rangeCategory ? subTypes : topLevel;

      if (entries.length >= 2) {
        const scopeLabel = rangeCategory
          ? `${rangeCategory === "Appliance" ? "kitchen appliance" : rangeCategory.toLowerCase()} range`
          : "range";
        // Built deterministically rather than via the LLM — same grounding
        // discipline as handlers/installation.ts: a model rephrasing a factual
        // stock list is pure hallucination risk for no benefit.
        const rangeLines = entries.map((entry) => `• ${entry.label}`).join("\n");
        const rangeMessage = `Here's our ${scopeLabel}:\n\n${rangeLines}\n\nWhich of these would you like to explore?`;
        const rangeFollowups = entries.slice(0, 6).map((entry) => entry.label);

        void acknowledgeNameIfNeeded();
        await updateLeadRecord({
          sessionId: activeSessionId,
          contactInfo: contactInfoForLeadDatabaseUpdate(contactInfo, leadSnapshotForWrite, allowContactPersist),
          salesIntent,
          interestedProductLabel: interestedProduct ?? null,
          stage: "preferences_collected",
        });
        await storeChatEvent({
          sessionId: activeSessionId,
          role: "assistant",
          message: rangeMessage,
          eventType: "assistant_message",
          metadata: { rangeOverview: true, scope: rangeCategory ?? "all", subTypes: entries.length },
        });
        await storeAnalyticsEvent({
          sessionId: activeSessionId,
          query: userRawMessage,
          detectedIntent: salesIntent.intent,
          category: salesIntent.category,
          budgetType: salesIntent.budget_type,
          city: contactInfo.city || salesIntent.city,
          eventType: "range_overview_shown",
          metadata: { scope: rangeCategory ?? "all", subTypes: entries.length },
        });
        return NextResponse.json({
          result: rangeMessage,
          recommendations: [],
          dealers: [],
          reasoning: null,
          aiUsed: true,
          error: undefined,
          followups: rangeFollowups,
          sessionId: activeSessionId,
        });
      }
    }

    // Step 3: hybrid retrieval (vector + FTS) for recommendations.
    // Query is enhanced with conversation state context before retrieval.
    // After a clarifying question the reply is often just "no preference" / "show me options". Search on the earlier
    // request it answers ("apron sink", "wall mounted faucet") so that detail isn't lost.
    const inheritedRequest = isContinuationReply(pipelineMessage) ? lastSubstantiveUserRequest(history) : null;
    const retrievalMessage = inheritedRequest ? `${inheritedRequest} ${pipelineMessage}` : pipelineMessage;
    let recommendationIntent = enrichProductIntent(retrievalMessage, intent);
    if (inheritedRequest && recommendationIntent.categories.length === 1) {
      const inheritedFilters = inferFollowupProductFilters(inheritedRequest, {
        category: recommendationIntent.categories[0] as ProductCategory,
      });
      if (inheritedFilters?.keywords?.length) {
        const existing = Array.isArray(recommendationIntent.filters?.keywords)
          ? (recommendationIntent.filters.keywords as string[])
          : [];
        recommendationIntent = {
          ...recommendationIntent,
          filters: { ...recommendationIntent.filters, keywords: Array.from(new Set([...existing, ...inheritedFilters.keywords])) },
        };
      }
    }
    const enhancedQuery = enhanceQuery(retrievalMessage, memory);
    let relevantProducts: Product[] = [];
    let retrievedMatches: import("@/lib/vectorSearch").SimilarProduct[] = [];
    const pipelineStartedAt = Date.now();
    const skipVectorEmbedding =
      process.env.SKIP_VECTOR_EMBEDDING === "true" || process.env.SKIP_VECTOR_EMBEDDING === "1";
    try {
      {
        // SKIP_VECTOR_EMBEDDING used to mean "no search at all": the product list was just the first rows of the
        // category, which is why shoppers asking for double-bowl sinks got whatever sink happened to be first. It now
        // means "no embedding service": keyword (full-text) search with the same filters still runs.
        const hybridMatches = await hybridSearch(enhancedQuery, {
          skipVector: skipVectorEmbedding,
          limit: 5,
          categories: getSearchCategories(pipelineMessage, recommendationIntent),
          material: recommendationIntent.filters?.material,
          style: recommendationIntent.filters?.style,
          keywords: recommendationIntent.filters?.keywords,
          size: recommendationIntent.filters?.size ? String(recommendationIntent.filters.size) : undefined,
        });
        retrievedMatches = hybridMatches;
        relevantProducts = hybridMatches.map((row) => ({
          id: row.id,
          name: row.name,
          category: row.category,
          size: row.size ?? undefined,
          style: row.style || "",
          material: row.material || "",
          price_range: "",
          description: row.description || "",
          price: row.price ?? undefined,
          image_url: row.image_url ?? undefined,
          url: row.url ?? undefined,
          facet_text: row.facet_text ?? undefined,
        }));
        if (hybridMatches.length > 0) {
          logRetrieval(
            activeSessionId,
            hybridMatches.map((row) => ({ id: row.id, similarity: row.similarity })),
            pipelineMessage
          );
        }
      }
    } catch (vectorError) {
      console.error("[concierge] hybrid search failed, using intent filter fallback", vectorError);
      relevantProducts = [];
    }
    if (relevantProducts.length === 0) {
      relevantProducts = (await filterByIntent(recommendationIntent)).slice(0, 8);
    }
    relevantProducts = dedupeProductsById(relevantProducts);

    const placeholderJson = JSON.stringify(
      {
        asking_clarification: false,
        message:
          "Here are some products that might work for you. If you share your budget or style, I can narrow it down further.",
        recommended_ids: [] as string[],
        followup_question: "Would you like me to narrow these down by size, finish, or budget?",
      },
      null,
      2
    );

    const categoryLabel =
      recommendationIntent.categories?.length > 0
        ? recommendationIntent.categories.join(", ")
        : "various";

    // Compact prompt: structured memory + summary + last 8 turns + top 5
    // concise products only. The full catalogue and raw history never reach
    // the model — drops token usage and keeps the LRU cache effective.
    const conciergePrompt = buildConciergePrompt({
      systemPrompt: getPrompt("product_recommendation"),
      memory,
      summary: memory?.conversationSummary ?? null,
      recentMessages: history,
      retrievedProducts: relevantProducts.slice(0, 5).map((p) => ({
        id: p.id,
        name: p.name,
        category: p.category,
        material: p.material,
        size: p.size ?? null,
        price: p.price,
        description: p.description,
        facet_text: p.facet_text ?? null,
      })),
      userMessage: pipelineMessage,
      categoryLabel,
      nameAcknowledged,
      sentiment: turnSignals.sentiment,
    });
    void acknowledgeNameIfNeeded();

    const { text, aiUsed, error } = await callAI(
      conciergePrompt.systemPrompt,
      conciergePrompt.userContent,
      placeholderJson
    );

    type ConciergeResponse = {
      asking_clarification?: boolean;
      message?: string;
      recommended_ids?: string[];
      followup_question?: string;
    };

    const parsed = parseJsonLoose<ConciergeResponse>(text);

    // Unparseable reply: show it only if it reads as plain language — never a half-formed JSON blob.
    const fallbackMessage =
      aiUsed && !text.includes("{") ? text : "Here are some options that might suit you.";
    let result: ConciergeResponse;
    if (!parsed) {
      result = {
        asking_clarification: false,
        message: fallbackMessage,
        recommended_ids: [],
      };
    } else if (!parsed.message) {
      result = {
        ...parsed,
        message: fallbackMessage,
      };
    } else {
      result = parsed;
    }

    // Grounding check: verify the AI message doesn't mention prices not in retrieved products.
    let groundingIssues: string[] = [];
    if (result.message && retrievedMatches.length > 0) {
      const grounding = verifyGroundedResponse(result.message, { products: retrievedMatches });
      if (!grounding.valid) {
        console.warn("[concierge] grounding issues:", grounding.issues);
        groundingIssues = grounding.issues;
        result = { ...result, message: grounding.safeResponse };
      }
    }

    const recommendedIds = Array.isArray(result.recommended_ids)
      ? result.recommended_ids
      : [];
    // Recommended ids must come from the products we actually retrieved this
    // turn (hybrid search / intent filter), looked up from that same set —
    // not a separate global catalogue — so DB-sourced ids always resolve.
    const relevantProductById = new Map(relevantProducts.map((product) => [product.id, product]));
    const recommendations = recommendedIds
      .map((id) => {
        const p = relevantProductById.get(id);
        if (!p) return null;
        return {
          id: p.id,
          name: p.name,
          category: p.category,
          price: p.price,
          image_url: p.image_url,
          url: p.url,
          description: p.description,
        };
      })
      .filter((rec): rec is NonNullable<typeof rec> => rec !== null);

    logRagEvent({
      stage: "product_recommendation",
      sessionId: activeSessionId,
      query: pipelineMessage,
      retrieved: retrievedMatches.map((m) => ({ id: m.id, similarity: m.similarity })),
      contextItemCount: relevantProducts.length,
      answerPreview: result.message ?? "",
      citations: recommendations.map((r) => r.id),
      groundingIssues,
      aiUsed,
      model: MODEL,
      embeddingModel: "all-MiniLM-L6-v2",
      latencyMs: Date.now() - pipelineStartedAt,
    });

    if (((!aiUsed && relevantProducts.length > 0) || recommendedIds.length > 0) && recommendations.length === 0) {
      recommendations.push(
        ...relevantProducts.slice(0, 4).map((p) => ({
          id: p.id,
          name: p.name,
          category: p.category,
          price: p.price,
          image_url: p.image_url,
          url: p.url,
          description: p.description,
        }))
      );
    }

    // Drop padding: if the shopper named something specific ("island", "barbecue", "warming drawer") and only some of
    // the picks contain it, the rest are filler (see lib/relevanceGate.ts).
    if (recommendations.length > 1) {
      const textById = new Map(
        relevantProducts.map((p) => [p.id, `${p.name} ${p.description ?? ""} ${p.material ?? ""} ${p.facet_text ?? ""}`])
      );
      const gated = gateByRequestedTerms(recommendations, textById, retrievalMessage);
      if (gated.length !== recommendations.length) recommendations.splice(0, recommendations.length, ...gated);
    }

    // Guard against the bug where the model returns `recommended_ids: []` (a
    // correct "no good match" signal per the product_recommendation prompt)
    // while still writing confident/upbeat text — the "always warm
    // acknowledgment" and "say so if no matches" prompt rules are independent,
    // so nothing upstream cross-checks them, and the UI renders zero cards
    // under a message that implies success. Every turn in this recommendation
    // path is generated by the same prompt, so forcing an honest "no match"
    // framing here whenever recommendations end up empty is always correct.
    //
    // …but only when there is truly nothing to show. If retrieval did find products in the category and the model
    // simply judged none a perfect fit, a dead-end "couldn't find an exact match" is the worst answer: the shopper
    // came for products and we have them. Show the closest ones, framed honestly, so the chat keeps moving.
    if (recommendations.length === 0 && relevantProducts.length > 0) {
      const closestCategoryPhrase = categoryLabel === "various" ? "catalogue" : categoryLabel.toLowerCase();
      recommendations.push(
        ...relevantProducts.slice(0, 4).map((p) => ({
          id: p.id,
          name: p.name,
          category: p.category,
          price: p.price,
          image_url: p.image_url,
          url: p.url,
          description: p.description,
        }))
      );
      result = {
        ...result,
        message: `Here are the closest matches from our ${closestCategoryPhrase} range — tell me a finish, size or budget and I'll narrow them down.`,
      };
    } else if (recommendations.length === 0) {
      const fallbackCategoryPhrase = categoryLabel === "various" ? "catalogue" : categoryLabel.toLowerCase();
      result = {
        ...result,
        message: `I couldn't find an exact match for that in our ${fallbackCategoryPhrase} range — want me to show close alternatives, or adjust the budget/material?`,
      };
    } else if (isDisplayComplaint) {
      // Retrieval succeeded on retry — acknowledge the earlier display issue
      // rather than silently re-showing products as if nothing happened.
      result = {
        ...result,
        message: `Sorry about that — here they are again:\n\n${result.message ?? ""}`.trim(),
      };
    }

    const recommendationConfidence: "low" | "medium" | "high" =
      recommendations.length === 0
        ? "low"
        : recommendations.length < 2
          ? "medium"
          : "high";

    const lightRecommendations: RecommendationLite[] = recommendations.map((rec) => ({
      id: rec.id,
      name: rec.name,
      category: rec.category,
      description: rec.description,
    }));

    const engineResult: FollowupResult = generateFollowupQuestion({
      message: pipelineMessage,
      history,
      intent: recommendationIntent,
      salesIntent,
      recommendations: lightRecommendations,
      contactInfo: contactForEngine,
      recommendationConfidence,
      // Same decline/exhaustion signals that gate the pre-catalogue clarification guard
      // above (line ~537) — without this, the post-recommendation engine would re-open
      // the same "keep asking for filters" loop that guard was built to close.
      declinesRefinement: turnSignals.declinesRefinement || clarificationAttemptsExhausted,
    });

    const aiFollowup = sanitizeFollowupQuestion(result.followup_question);
    const wantsLead = engineResult.shouldRequestContact || shouldAskLeadQuestion({
      message: pipelineMessage,
      history,
      intent: recommendationIntent,
      salesIntent,
      recommendations: lightRecommendations,
      contactInfo: contactForEngine,
    });

    const engineLeadQuestion = wantsLead ? engineResult.question : null;
    const primaryCategory = (recommendationIntent.categories?.[0] ?? null) as ProductCategory | null;

    // Resolve the funnel stage early so the planner (and the follow-up
    // arbitration below) has access to it. `generateFollowupQuestion`'s stage
    // describes what KIND of question it chose (several branches return
    // "preferences_collected"/"cross_sell_offered" even when recommendations
    // were just shown), so it can rank below "recommendations_shown" despite
    // recs being shown this turn. Take the higher of the two via STAGE_RANK —
    // the persisted stage must never regress below what factually happened —
    // mirroring the same monotonic-progression pattern `maxStage` already
    // uses inside `lib/followupEngine.ts`.
    const stage: FollowupResult["stage"] = recommendations.length > 0
      ? STAGE_RANK[engineResult.stage] >= STAGE_RANK.recommendations_shown
        ? engineResult.stage
        : "recommendations_shown"
      : "preferences_collected";

    // LLM-driven planner runs alongside the rules engine. When the feature
    // flag is on AND the planner picked a high-quality question targeting a
    // missing slot, prefer it. Lead-capture questions still go through the
    // existing engine path so the contact gate semantics stay unchanged.
    let plannerQuestion: string | null = null;
    let followupReason: RecommendationFollowupReason = "none";
    try {
      const planner = await generateNextQuestion({
        sessionId: activeSessionId,
        state: memory,
        summary: memory?.conversationSummary ?? null,
        recentMessages: history,
        recommendationsShown: lightRecommendations,
        leadStage: stage,
        funnelStage: null as FunnelStage | null,
        intent: recommendationIntent,
        salesIntent,
        hasContact: hasFullContact,
      });
      if (planner.aiUsed && planner.action === "ask" && planner.question && !wantsLead) {
        plannerQuestion = planner.question;
      }
      followupReason = planner.reason;
    } catch (plannerError) {
      console.error("[concierge] follow-up planner failed", plannerError);
    }

    // Single arbitration point: exactly one of these candidates survives, in priority
    // order (explicit lead-request > soft contact-ask > planner slot-fill > AI's own
    // follow-up > the rules engine's question > generic fallback).
    //
    // The soft contact-ask MUST outrank `aiFollowup`. The product_recommendation prompt
    // tells the model to always return a `followup_question` (and the no-API placeholder
    // hardcodes one), while `sanitizeFollowupQuestion` strips anything mentioning
    // phone/mobile/email — so `aiFollowup` is truthy on virtually every recommendation
    // turn and can never itself be a contact ask. Ranked below it, the soft ask never got
    // a turn to win, and lead capture silently stopped: zero rows ever reached
    // `followup_stage = 'lead_requested'`.
    //
    // This also retires the old `meaningfulEngineQuestion` / `GENERIC_ENGINE_RATIONALES`
    // denylist, which existed only to rank engine questions against the soft ask. It
    // listed 2 of ~20 rationales, so `buying_intent_fallback` (fires on lead_probability
    // >= 0.45 — exactly the buying sessions worth capturing) also shadowed the ask. With
    // the soft ask above it, that split collapses back into plain `engineResult.question`.
    //
    // Fires from the FIRST product turn (no prior-stage gate); `recentlyAskedNameAndPhoneCapture`
    // is what stops it repeating, rather than a stage read that a later lower-stage write
    // could clobber.
    const contactCaptureCandidate =
      recommendations.length > 0 && !hasFullContact && !recentlyAskedNameAndPhoneCapture(history)
        ? buildContactCaptureFollowupChip(null, contactForEngine, history)
        : null;
    const followupQuestion =
      engineLeadQuestion ||
      contactCaptureCandidate ||
      plannerQuestion ||
      aiFollowup ||
      engineResult.question ||
      (recommendations.length > 0
        ? defaultFollowupAfterRecommendations(primaryCategory, lightRecommendations)
        : null);
    const softContactAskWon = Boolean(contactCaptureCandidate) && followupQuestion === contactCaptureCandidate;
    // When the soft ask wins, this turn IS the contact request — persist that stage so
    // `leads.followup_stage` reflects it. Without this the stage stayed at
    // "recommendations_shown" and `lead_requested` never appeared in the funnel at all.
    const persistedStage: FollowupResult["stage"] = softContactAskWon ? "lead_requested" : stage;

    let introBody = (result.message || "").trim();
    if (followupQuestion) {
      introBody = stripTrailingFollowup(introBody, followupQuestion);
    }
    introBody = stripCatalogueEchoFromIntro(introBody, recommendations.length > 0);
    const finalMessage = introBody;
    const productLeadIn = "Here are a few options from Carysil:";
    const assistantMessages: Array<{
      result: string;
      recommendations?: typeof recommendations;
      dealers: Dealer[];
      followups?: string[];
      aiUsed: boolean;
      error?: string;
    }> = [
      { result: finalMessage, dealers: [], aiUsed },
      ...(recommendations.length > 0
        ? [{ result: productLeadIn, recommendations, dealers: [] as Dealer[], aiUsed }]
        : []),
      ...(followupQuestion ? [{ result: followupQuestion, dealers: [] as Dealer[], aiUsed }] : []),
    ];

    const scoreDelta = calculateLeadScore({
      salesIntent,
      contactInfo: contactForEngine,
      recommendationsShown: recommendations.length,
    });

    await updateLeadRecord({
      sessionId: activeSessionId,
      contactInfo: contactInfoForLeadDatabaseUpdate(contactInfo, leadSnapshotForWrite, allowContactPersist),
      salesIntent,
      interestedProductLabel: interestedProduct ?? null,
      recommendations: lightRecommendations,
      recommendationsShown: recommendations.length,
      stage: persistedStage,
      extraScore: Math.max(scoreDelta - calculateLeadScore({ salesIntent, contactInfo: contactForEngine }), 0),
      intentConfidence: memoryIntentConfidence,
      buyingConfidence: memoryBuyingConfidence,
    });

    // Behavioral signal capture (Part D). Non-blocking — keeps the per-turn
    // path fast while feeding the decayed scoring view.
    const isRefinementTurn = Boolean(historyIntent) && !isOpenPreferenceReply;
    void recordSignalsFromTurn({
      sessionId: activeSessionId,
      salesIntent,
      contactInfo: contactForEngine,
      message: userRawMessage,
      recommendationsShown: recommendations.length,
      refinement: isRefinementTurn,
    });
    if (isRefinementTurn && retrievedMatches.length > 0) {
      const previousUserMessage =
        history.filter((m) => m.role === "user").slice(-1)[0]?.content ?? null;
      logRefinement(
        activeSessionId,
        retrievedMatches.map((m) => m.id),
        pipelineMessage,
        previousUserMessage
      );
    }

    storeChatEventAsync({
      sessionId: activeSessionId,
      role: "assistant",
      message: finalMessage,
      eventType: "assistant_message",
      metadata: {
        chunk: "intro",
        recommendationCount: recommendations.length,
        followupCategory: engineResult.category,
        followupRationale: engineResult.rationale,
        followupStage: persistedStage,
        detectedIntent: salesIntent.intent,
        leadOffered: engineResult.shouldOfferLead,
      },
    });
    if (recommendations.length > 0) {
      storeChatEventAsync({
        sessionId: activeSessionId,
        role: "assistant",
        message: productLeadIn,
        eventType: "assistant_message",
        metadata: {
          chunk: "products",
          recommendationCount: recommendations.length,
          recommendationIds: recommendations.map((rec) => rec.id),
        },
      });
    }
    if (followupQuestion) {
      storeChatEventAsync({
        sessionId: activeSessionId,
        role: "assistant",
        message: followupQuestion,
        eventType: "assistant_message",
        metadata: {
          chunk: "followup",
          followupCategory: engineResult.category,
          followupStage: persistedStage,
        },
      });
    }
    if (recommendations.length > 0) {
      // Structured impression log (one row per product). Used by
      // v_best_converting_products / v_failed_recommendations.
      logShown(
        activeSessionId,
        recommendations.map((rec) => rec.id),
        { query: pipelineMessage.slice(0, 200) }
      );
      storeChatEventAsync({
        sessionId: activeSessionId,
        role: "system",
        message: "Recommendations shown",
        eventType: "recommendations_shown",
        metadata: {
          recommendationIds: recommendations.map((rec) => rec.id),
          interestedProducts: deriveInterestedProducts(lightRecommendations),
        },
      });
      storeAnalyticsEventAsync({
        sessionId: activeSessionId,
        query: userRawMessage,
        detectedIntent: salesIntent.intent,
        category: salesIntent.category,
        budgetType: salesIntent.budget_type,
        city: contactForEngine.city || salesIntent.city,
        eventType: "recommendations_shown",
        metadata: { count: recommendations.length, ids: recommendations.map((rec) => rec.id) },
      });
    }
    if (followupQuestion) {
      const followupEventType: ChatEventType =
        engineResult.shouldRequestContact || softContactAskWon
          ? "lead_prompted"
          : engineResult.category === "cross_sell"
            ? "cross_sell_offered"
            : "followup_question_asked";
      storeChatEventAsync({
        sessionId: activeSessionId,
        role: "system",
        message: followupQuestion,
        eventType: followupEventType,
        metadata: {
          category: engineResult.category,
          rationale: engineResult.rationale,
          stage: persistedStage,
          followup_reason: followupReason,
          planner_used: plannerQuestion ? true : false,
          soft_contact_ask: softContactAskWon,
        },
      });
      storeAnalyticsEventAsync({
        sessionId: activeSessionId,
        query: userRawMessage,
        detectedIntent: salesIntent.intent,
        category: salesIntent.category,
        budgetType: salesIntent.budget_type,
        city: contactForEngine.city || salesIntent.city,
        eventType: engineResult.shouldRequestContact || softContactAskWon ? "lead_prompted" : "followup_question_asked",
        metadata: {
          followupCategory: engineResult.category,
          followupRationale: engineResult.rationale,
          followupStage: persistedStage,
          question: followupQuestion,
          followup_reason: followupReason,
          planner_used: plannerQuestion ? true : false,
          soft_contact_ask: softContactAskWon,
        },
      });
    }

    // Trigger an immediate (best-effort) drain of the event bus so the
    // background batch fires before the serverless host can suspend us. The
    // bus itself has retries, so a partial flush is still safe.
    const eventBusFlush = flushEventBus();
    void eventBusFlush.catch(() => {});
    if (retrievedMatches.length > 0) {
      // logIgnoredProducts reads rows this same turn's retrieved/shown logs
      // just wrote — must wait for the batched event-bus flush above first,
      // or it'll find nothing and silently no-op.
      void eventBusFlush.then(() => logIgnoredProducts(activeSessionId)).catch(() => {});
    }

    return NextResponse.json({
      result: finalMessage,
      recommendations,
      dealers: [],
      reasoning: null,
      aiUsed,
      error,
      followups: [],
      followupQuestion,
      followupStage: persistedStage,
      followupCategory: engineResult.category,
      assistantMessages,
      sessionId: activeSessionId,
    });
  } catch (e) {
    console.error(e);
    return NextResponse.json(
      { error: "Failed to process message" },
      { status: 500 }
    );
  }
}

/**
 * Every reply path in handleConciergePost builds its own `followups`, so the "never offer a chip that leads nowhere"
 * rule lives here, on the way out, instead of in each of them (see lib/chipAvailability.ts).
 */
export async function POST(request: Request) {
  const requestForContext = request.clone();
  const response = await handleConciergePost(request);
  try {
    if (!(response.headers.get("content-type") ?? "").includes("application/json")) return response;
    const data = (await response.clone().json()) as { followups?: unknown; result?: unknown };
    if (!Array.isArray(data.followups) || data.followups.length === 0) return response;

    const body = (await requestForContext.json().catch(() => ({}))) as { message?: unknown; history?: unknown };
    const recentTurns = Array.isArray(body.history)
      ? (body.history as Array<{ content?: unknown }>).slice(-4).map((m) => String(m?.content ?? ""))
      : [];
    const contextText = [...recentTurns, String(body.message ?? "")].join(" \n ");

    const kept = await dropChipsWithNoProducts(data.followups as string[], contextText, String(data.result ?? ""));
    if (kept.length === data.followups.length) return response;

    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return NextResponse.json({ ...data, followups: kept }, { status: response.status, headers });
  } catch (error) {
    console.error("[concierge] chip availability filter failed", error);
    return response;
  }
}
