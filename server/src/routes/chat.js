// chat.js (Express router)
import express from "express";
import ChatSession from "../models/ChatSession.js";
import { requireAuth } from "../middleware/auth.js";
import {
  generateAnswer,
  getRelevantChunks,
  classifyMessage,
  getRecentConversationHistory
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

router.post("/", async (req, res) => {
  const { message, history = [], sessionId, name } = req.body;
  if (!message) return res.status(400).json({ error: "Message is required" });

  try {
    console.log(`📨 New chat request: "${message.substring(0, 50)}..."`);
    const recentHistory = getRecentConversationHistory(history, message);
    let contextChunks = [];
    let medicalResult;
    let intent = "general";

    const routing = await classifyMessage(message, recentHistory);
    intent = routing.intent;
    console.log(`🎯 Route: ${routing.route} | intent: ${intent}`);

    if (routing.route === "medical" || routing.route === "followup") {
      const retrieval = await getRelevantChunks(routing.searchQuery, intent, 10);
      contextChunks = retrieval.matches;
      console.log(`📚 Found ${contextChunks.length} context chunks, max score: ${retrieval.maxScore.toFixed(3)}`);
      medicalResult = await generateAnswer({
        message,
        history: recentHistory,
        intent
      }, contextChunks);
    } else {
      medicalResult = {
        ok: true,
        type: routing.route,
        message: routing.response,
        model_used: routing.model_used,
        priority: routing.route === "emergency" ? "critical" : "normal"
      };
    }
    
    if (!medicalResult.ok) {
      console.error("[chat] Groq answer generation failed:", medicalResult.raw || medicalResult.reason);
      return res.status(503).json({
        error: "The assistant could not generate a response. Please try again.",
        details: process.env.NODE_ENV === "development" ? medicalResult.raw : undefined
      });
    }

    const assistantResponse = {
      message: medicalResult.message,
      model_used: medicalResult.model_used,
      context_count: medicalResult.context_count || contextChunks.length,
      sources: medicalResult.sources || [],
      type: medicalResult.type,
      priority: medicalResult.priority || "normal"
    };

    console.log("[chat] Response metadata:", {
      model: assistantResponse.model_used || "unknown model",
      type: assistantResponse.type,
      passages: assistantResponse.context_count,
      sources: assistantResponse.sources
    });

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
    const isAiProviderError = /groq|api\.groq\.com|quota|rate limit/i.test(err.message || "");
    return res.status(isAiProviderError ? 503 : 500).json({
      error: isAiProviderError
        ? "The AI service is temporarily unavailable. Please try again later."
        : "I encountered an error processing your request. Please try again.",
      details: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
  }
});

export default router;
