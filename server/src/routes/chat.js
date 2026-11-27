// chat.js (Express router)
import express from "express";
import ChatSession from "../models/ChatSession.js";
import { requireAuth } from "../middleware/auth.js";
import {
  generateAnswer,
  getRelevantChunks,
  generateFallback,
  classifyMessage,
  getRecentConversationHistory,
  buildRetrievalQuery
} from "../query.js";

const router = express.Router();
router.use(requireAuth);

// Health check and debug route for GET /api/chat
router.get('/', (req, res) => {
  res.json({ message: 'Chat API is working. Use POST to send messages.' });
});

// Get all chat sessions
router.get('/sessions', async (req, res) => {
  try {
    const sessions = await ChatSession.find({ userId: req.user.sub }).sort({ updatedAt: -1 });
    res.json(sessions);
  } catch (err) {
    console.error('Error fetching sessions:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Get a specific chat session by ID
router.get('/sessions/:id', async (req, res) => {
  try {
    const session = await ChatSession.findOne({ _id: req.params.id, userId: req.user.sub });
    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }
    res.json(session);
  } catch (err) {
    console.error('Error fetching session:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Helper: detect common general followup patterns (we treat them as conversational)
function isGeneralFollowup(msg = "") {
  const lower = (msg || "").toLowerCase();
  return /^(are these|is this|is that|is it|can i|should i|do i|does this|is everything|is the above|is this correct|is that correct|is it correct|is this true|is that true)/.test(lower);
}

// Extract Q/A pairs from context chunks for direct matching (if you keep Q/A text inside pdfs)
function extractQA(contextChunks = [], userMessage = "") {
  const qLower = (userMessage || "").trim().toLowerCase();
  const qPattern = /Q\d+:\s*(.+?)\s*A\d+:\s*(.+?)(?=\s*Q\d+:|$)/gis;
  for (const chunk of contextChunks) {
    const text = chunk.metadata && chunk.metadata.text ? chunk.metadata.text : "";
    let match;
    while ((match = qPattern.exec(text)) !== null) {
      const q = (match[1] || "").trim().toLowerCase();
      const a = (match[2] || "").trim();
      if (q === qLower) return a;
    }
  }
  return null;
}

router.post("/", async (req, res) => {
  const { message, history = [], sessionId, name } = req.body;
  if (!message) return res.status(400).json({ error: "Message is required" });

  try {
    console.log(`📨 New chat request: "${message.substring(0, 50)}..."`);
    
    // 1) Classify and route before retrieval so non-medical and urgent messages
    // do not incur a database/model round trip.
    const recentHistory = getRecentConversationHistory(history, message);
    const routing = classifyMessage(message, recentHistory);
    const intent = routing.intent;
    let contextChunks = [];
    let medicalResult;

    console.log(`🎯 Route: ${routing.route} | intent: ${intent}`);

    if (routing.route === "medical" || routing.route === "followup") {
      const retrievalQuery = buildRetrievalQuery(recentHistory, message);
      const retrieval = await getRelevantChunks(retrievalQuery, intent, 10);
      contextChunks = retrieval.matches;
      console.log(`📚 Found ${contextChunks.length} context chunks, max score: ${retrieval.maxScore.toFixed(3)}`);
      medicalResult = await generateAnswer({ message, history: recentHistory, sessionId }, contextChunks);
    } else if (routing.route === "emergency") {
      medicalResult = {
        ok: true,
        type: "emergency",
        message: "Some symptoms you mentioned may need immediate attention. Call your local emergency number or go to the nearest emergency department now. If you feel faint, confused, or severely unwell, ask someone nearby to stay with you and do not drive yourself.",
        model_used: "safety_router",
        priority: "critical"
      };
    } else if (routing.route === "social") {
      const isThanks = /\b(?:thanks|thank you|thx)\b/i.test(message);
      medicalResult = {
        ok: true,
        type: "social",
        message: isThanks
          ? "You're welcome! I'm here if you have another health question."
          : "Hi! I can help with general health information, symptoms, first aid, medications, and nutrition. What would you like to know?",
        model_used: "conversation_router"
      };
    } else {
      medicalResult = {
        ok: true,
        type: "redirect",
        message: "I'm focused on health information, so I can't help with that request. I can explain health topics, symptoms, basic first aid, medication information, or nutrition.",
        model_used: "conversation_router"
      };
    }
    
    let assistantResponse;

    if (medicalResult.ok) {
      // Success case
      assistantResponse = {
        message: medicalResult.message,
        model_used: medicalResult.model_used,
        context_count: medicalResult.context_count || contextChunks.length,
        sources: medicalResult.sources || [],
        type: medicalResult.type,
        priority: medicalResult.priority || "normal"
      };
      
      console.log(`✅ Response generated using ${medicalResult.model_used || 'unknown model'}`);
    } else {
      // Fallback case
      console.log(`⚠️ Medical model failed (${medicalResult.reason}), using fallback...`);
      
      const fallbackResult = await generateFallback({ message, history: recentHistory }, contextChunks);
      if (!fallbackResult.ok) {
        console.error("[chat] Gemini fallback failed:", fallbackResult.details);
        return res.status(503).json({
          error: fallbackResult.error,
          details: process.env.NODE_ENV === "development" ? fallbackResult.details : undefined
        });
      }

      assistantResponse = {
        message: fallbackResult.message,
        type: "fallback",
        model_used: fallbackResult.model_used,
        context_count: contextChunks.length,
        sources: [...new Set(contextChunks.map(chunk => chunk.metadata?.source).filter(Boolean))],
        fallback_reason: medicalResult.reason
      };
    }

    // 4) Save to database
    let chatSession = null;
    if (sessionId) {
      chatSession = await ChatSession.findOne({ _id: sessionId, userId: req.user.sub });
    }
    
    if (!chatSession) {
      const sessionName = name || message.substring(0, 50) + (message.length > 50 ? "..." : "");
      chatSession = new ChatSession({ 
        userId: req.user.sub,
        name: sessionName, 
        messages: [] 
      });
    }

    // Add messages to session
    chatSession.messages.push({ role: "user", text: message });
    chatSession.messages.push({ role: "assistant", text: assistantResponse });
    chatSession.updatedAt = new Date();
    
    await chatSession.save();

    console.log(`💾 Saved to session: ${chatSession._id}`);

    // 5) Return response
    return res.json({ 
      answer: assistantResponse,
      sessionId: chatSession._id,
      intent: intent,
      context_count: contextChunks.length
    });

  } catch (err) {
    console.error("❌ Chat error:", err);
    return res.status(500).json({ 
      error: "I encountered an error processing your request. Please try again.",
      details: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
  }
});

export default router;
