// query.js
import "dotenv/config";
import { Pinecone } from "@pinecone-database/pinecone";
import { pipeline } from "@xenova/transformers";

// -------- CONFIG ----------
const INDEX_NAME = process.env.PINECONE_INDEX_NAME || "medical-knowledge";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.0-flash";
const PINECONE_API_KEY = process.env.PINECONE_API_KEY;
const TOPK = 8;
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
    maxOutputTokens: 512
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

export async function classifyMessage(message, history = []) {
  const recentHistory = getRecentConversationHistory(history, message);
  const conversation = recentHistory
    .map(entry => `${entry.role === "user" ? "User" : "Assistant"}: ${entry.text}`)
    .join("\n");
  const prompt = [
    "Classify the latest message for a health information chatbot. Return only a JSON object with route, intent, searchQuery, and response fields.",
    "Choose route from: medical, followup, emergency, social, general, unrelated.",
    "Use the full conversation to resolve short follow-ups. A followup is a health-related continuation; use medical for a new health question.",
    "Classify natural health and wellbeing statements by meaning, not by a fixed list of medical keywords. Feeling dizzy or unwell is medical; low or negative mood is a wellbeing concern; positive energy is a general conversational statement. Never classify these as unrelated just because they lack a medical term.",
    "Use emergency only when the user describes a possible current urgent danger, not when asking educationally about an emergency or condition.",
    "For emergency messages, treat the situation as current unless the wording clearly makes it hypothetical or past; advise local emergency services immediately and do not ask routine medical follow-up questions. Distinguish negated symptoms (for example 'I do not have chest pain') from active ones.",
    "Use social for greetings, thanks, and ordinary pleasantries. Use unrelated for requests clearly outside health or wellbeing support.",
    "intent must be one of: general, symptoms, treatments, food, causes, suggestions, when_to_see_doctor.",
    "For medical or followup, provide a concise standalone searchQuery that preserves the user's current concern and resolves references from conversation. For other routes, use an empty searchQuery.",
    "For emergency, social, general, and unrelated routes, response is the user-facing reply, not a classification explanation. Keep it brief, empathetic, and safe; do not diagnose or prescribe. For possible emergencies, clearly advise contacting local emergency services immediately. For wellbeing concerns, be empathetic and avoid making a diagnosis. For unrelated requests, politely explain the health-focused scope and offer a health-related alternative. For medical and followup routes, response may be empty.",
    "",
    "Recent conversation (oldest first):",
    conversation || "(No previous messages.)",
    "",
    `Latest user message: ${message}`
  ].join("\n");
  const raw = await queryGemini(prompt, "application/json");

  let classification;
  try {
    classification = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Gemini returned invalid routing JSON: ${error.message}`);
  }

  const routes = ["medical", "followup", "emergency", "social", "general", "unrelated"];
  const intents = ["general", "symptoms", "treatments", "food", "causes", "suggestions", "when_to_see_doctor"];
  if (!routes.includes(classification.route) || !intents.includes(classification.intent)) {
    throw new Error("Gemini returned an unsupported route or intent");
  }
  if (typeof classification.searchQuery !== "string" || typeof classification.response !== "string") {
    throw new Error("Gemini routing response is missing searchQuery or response text");
  }
  if (["medical", "followup"].includes(classification.route) && !classification.searchQuery.trim()) {
    throw new Error("Gemini did not provide a search query for a health request");
  }
  if (!["medical", "followup"].includes(classification.route) && !classification.response.trim()) {
    throw new Error("Gemini did not provide a response for a direct conversational route");
  }

  return { ...classification, model_used: GEMINI_MODEL };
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
 * Generates a grounded conversational answer from the message, history, and retrieved context.
 */
export async function generateAnswer({ message, history = [], intent = "general" }, contextChunks = []) {
  try {
    const recentHistory = getRecentConversationHistory(history, message);
    const preferred = contextChunks.slice(0, 6).filter(chunk =>
      typeof chunk.metadata?.text === "string" && chunk.metadata.text.trim()
    );
    const contextText = preferred.map((c, i) => {
      const meta = c.metadata || {};
      const head = meta.disease ? `${meta.disease} (${meta.section || "general"})` : `${meta.section || "general"}`;
      return `#Context ${i + 1} - ${head}:\n${meta.text || ""}`;
    }).join("\n\n");

    const promptLines = [];
    promptLines.push("You are a medical information assistant. Be warm, clear, cautious, and concise.");
    promptLines.push("Answer only what the user asked, using recent conversation to understand short follow-ups. Do not repeat prior answers or add background explanations, lists of possible causes, or medical terminology unless asked.");
    promptLines.push("Use retrieved passages only when directly relevant, as the primary source for medical facts. Never dump or summarize passages that are not needed to answer the question. Do not invent facts, citations, or source support.");
    promptLines.push("If no relevant retrieved passages are provided, say briefly that the available references do not answer the question. You may offer cautious general safety guidance, clearly identified as general guidance, and ask a focused clarifying question when useful. Do not fill the gap with unsupported medical explanations.");
    promptLines.push("Never diagnose, prescribe personalized medication or dosages, or advise stopping prescribed medication. Do not reassure users that potentially serious symptoms are harmless. For severe, worsening, persistent, or concerning symptoms, recommend appropriate professional care.");
    promptLines.push("For a symptom report, prioritize immediate safety and ask at most one or two focused triage questions; do not give an unsolicited explanation of possible causes. For a direct factual question, answer it directly.");
    promptLines.push("Response format: plain conversational text, usually 2-4 short sentences and no more than 100 words. Use bullets only when they materially improve clarity.");
    promptLines.push(`The AI router classified this as a ${intent} request.`);
    promptLines.push("");
    promptLines.push("Recent conversation (oldest first):");
    promptLines.push(recentHistory.map(entry => `${entry.role === "user" ? "User" : "Assistant"}: ${entry.text}`).join("\n") || "(No previous messages.)");
    promptLines.push("");
    promptLines.push("Retrieved medical context:");
    promptLines.push(contextText || "No relevant reference passages were found. Answer with safe, general information.");
    promptLines.push("");
    promptLines.push(`Latest user message: ${message}`);

    const raw = await queryGemini(promptLines.join("\n"));
    return {
      ok: true,
      type: "medical",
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
