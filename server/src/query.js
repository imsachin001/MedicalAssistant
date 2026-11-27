// query.js
import "dotenv/config";
import { Pinecone } from "@pinecone-database/pinecone";
import { pipeline } from "@xenova/transformers";

// -------- CONFIG ----------
const INDEX_NAME = process.env.PINECONE_INDEX_NAME || "medical-knowledge";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.0-flash";
const PINECONE_API_KEY = process.env.PINECONE_API_KEY;
const TOPK = 8;
const RELEVANCE_THRESHOLD = 0.20; // semantic threshold for "relevant" (tuneable)
const MEDICAL_TOPIC_PATTERN = /\b(?:medical|health|symptom|symptoms|signs?|pain|ache|hurt|condition|disease|diagnos\w*|treat\w*|medication|medicine|drug|dose|dosage|paracetamol|acetaminophen|ibuprofen|antibiotic|fever|cough|cold|flu|diabetes|asthma|blood pressure|heart|knee|headache|migraine|stomach|abdomen|nausea|vomit\w*|diarrh\w*|dehydrat\w*|burn|wound|injur\w*|bleed\w*|rash|allerg\w*|infection|pregnan\w*|diet|nutrition|food|exercise|sleep|anxiety|depression|first aid|breath\w*|chest|stroke|seizure|overdose|poison\w*|doctor|clinician|therapy|vaccine|cholesterol|kidney|liver)\b/i;
const EMERGENCY_PATTERN = /\b(?:chest pain|chest pressure|cannot breathe|can't breathe|difficulty breathing|trouble breathing|face droop(?:ing)?|stroke|sudden (?:weakness|numbness)|unconscious|not waking|seizure|overdose|poisoning|severe bleeding|choking|suicid\w*)\b/i;
const NEGATED_EMERGENCY_PATTERN = /\b(?:no|not|without|denies|never|don't|doesn't|do not|does not)\s+(?:(?:have|having|experience|experiencing)\s+)?(?:any\s+)?(?:chest pain|chest pressure|difficulty breathing|trouble breathing|face droop(?:ing)?|sudden (?:weakness|numbness)|severe bleeding|suicid\w*)\b/gi;
// ---------------------------

// Init Pinecone client
const pc = new Pinecone({ apiKey: PINECONE_API_KEY });
const index = pc.index(INDEX_NAME);

// Xenova extractor lazy-load
let extractor = null;
async function getExtractor() {
  if (!extractor) {
    console.log("⏳ Loading Xenova embedding model...");
    extractor = await pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2");
    console.log("✅ Embedding model loaded");
  }
  return extractor;
}

export async function embedText(text) {
  const ext = await getExtractor();
  const res = await ext(text, { pooling: "mean", normalize: true });
  return Array.from(res.data);
}

function cosineSimilarity(a = [], b = []) {
  if (!a || !b || a.length === 0 || b.length === 0) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

async function queryGemini(prompt, responseMimeType) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is required to generate answers");
  }

  const model = process.env.GEMINI_MODEL || GEMINI_MODEL;
  const generationConfig = {
    temperature: 0.3,
    topP: 0.8,
    maxOutputTokens: 1024
  };
  if (responseMimeType) {
    generationConfig.responseMimeType = responseMimeType;
  }

  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey
    },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig
    }),
    signal: AbortSignal.timeout(300000)
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error?.message || `Gemini request failed: ${res.status} ${res.statusText}`);
  }

  const text = data.candidates?.[0]?.content?.parts
    ?.map(part => part.text || "")
    .join("")
    .trim();
  if (!text) {
    throw new Error("Gemini returned no answer text");
  }
  return text;
}

// Basic intent detection (simple keywords)
export function detectIntent(message = "") {
  const lower = (message || "").toLowerCase();
  if (/\b(symptom|sign|present|presenting)\b/.test(lower)) return "symptoms";
  if (/\b(treat|therapy|management|medication|drug|medicine|cure)\b/.test(lower)) return "treatments";
  if (/\b(food|diet|eat|avoid|nutrition)\b/.test(lower)) return "food";
  if (/\b(suggest(?:ion|ions|ed|ing|s)?|advice|should i|what should i|tips?)\b/.test(lower)) return "suggestions";
  if (/\b(cause|risk|etiology)\b/.test(lower)) return "causes";
  if (/\b(doctor|see a doctor|consult)\b/.test(lower)) return "when_to_see_doctor";
  // greetings/followups -> message (non-structured conversational)
  if (/^(hi|hello|hey|thanks|thank you|are these|is this|is that|is it|can you|please)/i.test(lower)) return "message";
  return "general";
}

export function getRecentConversationHistory(history = [], currentMessage = "") {
  const recentHistory = Array.isArray(history)
    ? history
      .filter(entry =>
        entry &&
        (entry.role === "user" || entry.role === "assistant") &&
        entry.text !== undefined &&
        entry.text !== null
      )
      .map(entry => ({
        role: entry.role,
        text: typeof entry.text === "string"
          ? entry.text
          : typeof entry.text.message === "string"
            ? entry.text.message
            : JSON.stringify(entry.text)
      }))
      .filter(entry => entry.text)
    : [];

  const lastEntry = recentHistory[recentHistory.length - 1];
  if (lastEntry?.role === "user" && lastEntry.text.trim() === currentMessage.trim()) {
    recentHistory.pop();
  }

  return recentHistory.slice(-6);
}

export function buildRetrievalQuery(history = [], currentMessage = "") {
  const previousQuestions = getRecentConversationHistory(history, currentMessage)
    .filter(entry => entry.role === "user")
    .slice(-2)
    .map(entry => entry.text.slice(0, 300));

  return [...previousQuestions, currentMessage].join("\n");
}

export function classifyMessage(message = "", history = []) {
  const normalizedMessage = message.trim();
  const recentHistory = getRecentConversationHistory(history, normalizedMessage);
  const lowerMessage = normalizedMessage.toLowerCase();

  const emergencyCheckText = lowerMessage.replace(NEGATED_EMERGENCY_PATTERN, "");
  const asksAboutEmergencyAsATopic = /^(?:what (?:is|are|causes?|does|can)|why\b|explain\b|tell me about\b|difference between\b|symptoms? of\b|signs? of\b|causes? of\b|how (?:does|do) .+ (?:happen|occur|work|cause))\b/i.test(normalizedMessage);
  const describesAnActiveEmergency = /\b(?:i(?:'m| am) (?:having|experiencing)|i have|someone (?:is|appears to be) (?:having|experiencing)|they are having)\b/i.test(normalizedMessage);
  if (EMERGENCY_PATTERN.test(emergencyCheckText) && (!asksAboutEmergencyAsATopic || describesAnActiveEmergency)) {
    return { route: "emergency", intent: "emergency" };
  }

  if (/^(?:hi|hello|hey|good morning|good afternoon|good evening|thanks|thank you|thx|you're welcome|goodbye|bye)[!.,\s]*$/i.test(normalizedMessage)) {
    return { route: "social", intent: "message" };
  }

  const previousUserMessages = recentHistory
    .filter(entry => entry.role === "user")
    .map(entry => entry.text)
    .join("\n");
  const hasMedicalContext = MEDICAL_TOPIC_PATTERN.test(previousUserMessages);
  const isFollowUp = /^(?:yes|yeah|yep|no|okay|ok|sure|please do|what should i do|what do i do|and then|what about|how about|tell me more|more details|explain more|why|how so|can you elaborate|can you explain that|give me (?:some )?(?:suggestions|advice|tips)|(?:suggestions|advice|tips))\b/i.test(normalizedMessage);

  if (isFollowUp && hasMedicalContext) {
    return { route: "followup", intent: detectIntent(normalizedMessage) };
  }

  if (MEDICAL_TOPIC_PATTERN.test(normalizedMessage) || /\b(?:can i take|should i take|what causes|what is the difference|first aid)\b/i.test(normalizedMessage)) {
    return { route: "medical", intent: detectIntent(normalizedMessage) };
  }

  return { route: "unrelated", intent: "unrelated" };
}

// Detect which structured sections user likely wants
function detectSections(message = "") {
  const lower = (message || "").toLowerCase();
  const sections = [];
  if (/\b(symptom|sign|present)\b/.test(lower)) sections.push("symptoms");
  if (/\b(treat|therapy|manage|medication)\b/.test(lower)) sections.push("treatments");
  if (/\b(food|diet|nutrition|eat|avoid)\b/.test(lower)) sections.push("food");
  if (/\b(cause|risk|etiology)\b/.test(lower)) sections.push("causes");
  if (/\b(doctor|see a doctor|consult)\b/.test(lower)) sections.push("when_to_see_doctor");
  if (sections.length === 0) sections.push("message");
  return sections;
}

/**
 * Retrieve relevant chunks from Pinecone.
 * If an intent (section) is passed, we apply a metadata filter { section: intent }.
 * Returns { matches, maxScore }.
 */
export async function getRelevantChunks(query, intent = null, topK = TOPK) {
  const qvec = await embedText(query);
  const filter = intent && ["symptoms", "treatments", "food"].includes(intent)
    ? { section: intent }
    : undefined;

  const res = await index.query({
    vector: qvec,
    topK,
    includeMetadata: true,
    filter
  });

  const matches = (res?.matches || []).map(m => {
    // Normalize representation: some clients return score or values
    return {
      id: m.id,
      score: typeof m.score === "number" ? m.score : null,
      values: m.values || m.vector || null,
      metadata: m.metadata || {}
    };
  });

  // compute semantic similarity (if values present)
  let maxScore = 0;
  for (const m of matches) {
    if (Array.isArray(m.values) && m.values.length > 0) {
      const sim = cosineSimilarity(qvec, m.values);
      if (sim > maxScore) maxScore = sim;
      m._sim = sim;
    } else {
      m._sim = m.score ?? 0;
      if (m._sim > maxScore) maxScore = m._sim;
    }
  }

  return { matches, maxScore, qvec };
}

/**
 * Main generator function for medical answers.
 * - Expects the caller to pass relevant context chunks (or let it fetch them).
 * - Returns an object:
 *    { ok: true, type: 'medical', structured: <object>, message: <string> }
 *    OR { ok: false, reason: 'no_context'|'redirect'|'parse_error', raw: <string> }
 */
export async function generateAnswer({ message, history = [] }, contextChunks = []) {
  try {
    const recentHistory = getRecentConversationHistory(history, message);

    // If no context was passed, try to retrieve it automatically w/o filter
    if (!contextChunks || contextChunks.length === 0) {
      const { matches, maxScore } = await getRelevantChunks(message, null, TOPK);
      contextChunks = matches;
      // if below threshold, we treat as no context (caller can fallback)
      if (maxScore < RELEVANCE_THRESHOLD) {
        return { ok: false, reason: "no_context", raw: null };
      }
    }

    // Determine requested sections / intent
    const intent = detectIntent(message);
    const sections = detectSections(message); // e.g., ['symptoms'] or ['message']

    // Try to prefer chunks with metadata.section matching requested sections
    let preferred = contextChunks.filter(c => c.metadata && sections.some(s => (c.metadata.section || "").toLowerCase().includes(s)));
    if (preferred.length === 0) {
      // fallback to top-n by semantic sim
      preferred = contextChunks.slice(0, Math.min(5, contextChunks.length));
    } else {
      preferred = preferred.slice(0, Math.min(6, preferred.length));
    }

    // Build context text (cleaned)
    const contextText = preferred.map((c, i) => {
      const meta = c.metadata || {};
      const head = meta.disease ? `${meta.disease} (${meta.section || "general"})` : `${meta.section || "general"}`;
      return `#Context ${i + 1} - ${head}:\n${meta.text || ""}`;
    }).join("\n\n");

    // Build JSON schema string if structured sections are requested
    const requestedStructured = sections.some(s => ["symptoms", "treatments", "food", "causes", "when_to_see_doctor", "exercise"].includes(s));
    let jsonSchema = '{\n';
    const parts = [];
    if (sections.includes("symptoms")) parts.push('  "symptoms": ["..."]');
    if (sections.includes("treatments")) parts.push('  "treatments": ["..."]');
    if (sections.includes("food")) parts.push('  "food": {"eat": ["..."], "avoid": ["..."]}');
    if (sections.includes("causes")) parts.push('  "causes": ["..."]');
    if (sections.includes("when_to_see_doctor")) parts.push('  "when_to_see_doctor": ["..."]');
    if (sections.includes("exercise")) parts.push('  "exercise": ["..."]');
    if (sections.includes("message")) parts.push('  "message": "..."');

    jsonSchema += parts.join(',\n') + '\n}';

    // Build prompt
    const promptLines = [];
    promptLines.push("You are a helpful medical information assistant. Give practical, safe, general health information in a warm, direct tone.");
    promptLines.push("Follow instructions exactly.");
    promptLines.push("Do not refuse or say you cannot provide medical advice merely because the topic is medical. Answer reasonable questions with general educational information and low-risk self-care suggestions.");
    promptLines.push("Use relevant retrieved documents as evidence, combine them with reliable general medical knowledge when useful, and synthesize both into one clear answer. Do not claim that a recommendation came from a document unless it is present there.");
    promptLines.push("Use conversation history to understand pronouns and short follow-ups. Answer the latest request specifically, and do not repeat the previous answer unless asked.");
    promptLines.push("Do not diagnose the user, prescribe medication, or recommend risky treatment. Mention urgent warning signs and when to seek professional care when relevant. Keep disclaimers brief and do not let them replace useful guidance.");
    promptLines.push(`User query (intent detection): ${intent}`);
    promptLines.push("");
    if (requestedStructured) {
      promptLines.push("Output FORMAT: Respond ONLY with valid JSON matching this schema (no extra commentary):");
      promptLines.push(jsonSchema);
      promptLines.push("");
      promptLines.push("Rules:");
      promptLines.push("- Use arrays of short strings for each bullet (each bullet max 1-2 sentences).");
      promptLines.push("- For 'food', separate 'eat' and 'avoid' lists as shown.");
      promptLines.push("- If a section is not relevant or not present in the context, return an empty array or empty object for that section.");
      promptLines.push("- If relying on knowledge outside the context, prefix the item with '[inferred] ' in the string.");
      promptLines.push("- Still provide safe, useful general health information when the retrieved context does not contain every detail; do not return empty content solely because the topic is medical.");
      promptLines.push("- Be concise and avoid repetition.");
    } else {
      promptLines.push("Output FORMAT: Provide a concise conversational answer (no JSON) limited to the user's request.");
      promptLines.push("- If it's a non-medical casual question (greeting/follow-up), respond naturally.");
      promptLines.push("- For common health concerns, provide clear, practical, low-risk self-care suggestions even if the documents are incomplete; add relevant warning signs and care-seeking guidance.");
      promptLines.push("- When asked for suggestions, give a few concrete steps tailored to the health concern established in conversation.");
      promptLines.push("- If the retrieved documents are not relevant, do not force them into the answer; answer from general knowledge and make that limitation clear only when it matters.");
    }
    promptLines.push("");
    promptLines.push("Conversation history (most recent last):");
    if (recentHistory.length > 0) {
      const hist = recentHistory.map(h => `${h.role === "user" ? "User" : "Assistant"}: ${h.text}`).join("\n");
      promptLines.push(hist);
    }
    promptLines.push("");
    promptLines.push("Context (relevant documents):");
    promptLines.push(contextText || "No context available.");
    promptLines.push("");
    promptLines.push(`Now answer the user query: "${message}"`);
    promptLines.push("");
    const prompt = promptLines.join("\n");

    // Generate from the retrieved medical context using Gemini.
    const raw = await queryGemini(prompt, requestedStructured ? "application/json" : undefined);

    // Quick redirect detection (user-limited model message)
    const rawLower = (raw || "").toLowerCase();
    if (/i(?:'|’)?m here as your medical assistant|i (?:can'?t|cannot) help with that|i am only able to provide medical|i cannot provide non-medical|i only (?:specialize|focus)/i.test(rawLower)) {
      // medical model refused or redirected
      return { ok: false, reason: "redirect", raw };
    }

    // Try parse JSON if requestedStructured
    if (requestedStructured) {
      try {
        const start = raw.indexOf("{");
        const end = raw.lastIndexOf("}") + 1;
        if (start !== -1 && end !== -1 && end > start) {
          const substr = raw.slice(start, end);
          const parsed = JSON.parse(substr);
          // If all fields empty, treat as no useful content
          const allEmpty = Object.values(parsed).every(v => {
            if (Array.isArray(v)) return v.length === 0;
            if (v && typeof v === "object") return Object.keys(v).length === 0;
            return v === "" || v === null || v === undefined;
          });
          if (allEmpty) {
            return { ok: false, reason: "empty_structured", raw };
          }
          return {
            ok: true,
            type: "medical",
            structured: parsed,
            message: JSON.stringify(parsed),
                model_used: GEMINI_MODEL,
                context_count: preferred.length,
                sources: [...new Set(preferred.map(chunk => chunk.metadata?.source).filter(Boolean))]
          };
        } else {
          // couldn't find JSON, return parse_error
          return { ok: false, reason: "parse_error", raw };
        }
      } catch (e) {
        return { ok: false, reason: "parse_error", raw };
      }
    }

    // Not structured -> return plain text answer
    return {
      ok: true,
      type: "text",
      message: raw,
      model_used: GEMINI_MODEL,
      context_count: preferred.length,
      sources: [...new Set(preferred.map(chunk => chunk.metadata?.source).filter(Boolean))]
    };
  } catch (err) {
    console.error("[generateAnswer] error:", err);
    return { ok: false, reason: "exception", raw: err.message || String(err) };
  }
}

/** Fallback generator (general conversational model). 
 *  Use this when the medical model refuses/redirects or there's no context.
 *  Returns { ok: true, type: 'fallback', message: string }.
 */
export async function generateFallback({ message, history = [] }, contextChunks = []) {
  const recentHistory = getRecentConversationHistory(history, message);
  const hist = recentHistory.map(h => `${h.role === "user" ? "User" : "Assistant"}: ${h.text}`).join("\n");
  const contextText = contextChunks
    .slice(0, 6)
    .map((chunk, index) => {
      const metadata = chunk.metadata || {};
      const heading = metadata.disease
        ? `${metadata.disease} (${metadata.section || "general"})`
        : metadata.section || "general";
      return `#Context ${index + 1} - ${heading}:\n${metadata.text || ""}`;
    })
    .filter(context => !context.endsWith(":\n"))
    .join("\n\n");
  const prompt = [
    "You are a helpful medical information assistant. Give practical, safe, general health information in a warm, direct tone.",
    "Do not refuse or say you cannot provide medical advice merely because the topic is medical. Offer low-risk self-care suggestions for common concerns, and mention urgent warning signs when relevant.",
    "Do not diagnose, prescribe medication, or recommend risky treatment. If the question needs an in-person assessment, explain why while still giving useful general guidance.",
    "Use relevant retrieved documents as evidence and combine them with reliable general medical knowledge when helpful. Do not force irrelevant context into the answer.",
    "",
    "Conversation history:",
    hist,
    "",
    "Retrieved medical reference context:",
    contextText || "No relevant retrieved context is available. Answer with safe, general health information.",
    "",
    `User: ${message}`,
    "",
    "Answer conversationally in 1-3 short sentences."
  ].join("\n");
  try {
    const raw = await queryGemini(prompt);
    console.log("[Fallback model reply]", raw);
    return {
      ok: true,
      type: "fallback",
      message: raw || "I'm here to help! Please ask your question again.",
      model_used: GEMINI_MODEL
    };
  } catch (e) {
    console.error("[generateFallback] error:", e);
    return {
      ok: false,
      type: "fallback",
      error: "Gemini is unavailable. Check the API key, model access, and billing configuration.",
      details: e.message || String(e)
    };
  }
}
