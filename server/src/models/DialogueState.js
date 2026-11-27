// Dialogue State Management for Medical AI
// Maintains structured conversation state and message history

class DialogueState {
  constructor() {
    this.topic = null;
    this.last_intent = null;
    this.urgency = null;
    this.started_at = new Date().toISOString();
    this.key_facts = [];
    this.asked_questions = []; // Track what we've already asked
    this.message_history = []; // Array of {role, text, timestamp}
    this.memory_summary = "";
  }

  // Add message to history and manage length
  addMessage(role, text) {
    const message = {
      role,
      text,
      timestamp: new Date().toISOString()
    };
    
    this.message_history.push(message);
    
    // Compress history if too long
    if (this.message_history.length > 12) {
      this.compressHistory();
    }
  }

  // Get last N messages for LLM context
  getRecentMessages(count = 6) {
    return this.message_history.slice(-count);
  }

  // Compress older messages into summary
  compressHistory() {
    if (this.message_history.length <= 6) return;
    
    const olderMessages = this.message_history.slice(0, -6);
    const recentMessages = this.message_history.slice(-6);
    
    // Create simple summary of older conversation
    const topics = new Set();
    const symptoms = new Set();
    
    olderMessages.forEach(msg => {
      if (msg.role === 'user') {
        // Extract key medical terms for summary
        const medicalTerms = msg.text.toLowerCase().match(/\b(headache|fever|pain|cough|nausea|dizzy|tired|chest|stomach|back|neck|throat|breathing|heart|blood|pressure)\b/g);
        if (medicalTerms) {
          medicalTerms.forEach(term => symptoms.add(term));
        }
      }
    });
    
    if (symptoms.size > 0) {
      this.memory_summary = `Earlier discussed: ${Array.from(symptoms).join(', ')}. `;
    }
    
    // Keep only recent messages
    this.message_history = recentMessages;
    
    console.log(`💾 History compressed. Summary: "${this.memory_summary}"`);
  }

  // Update dialogue state from user message
  updateFromMessage(message, intent) {
    this.last_intent = intent;
    
    // Simple topic detection
    const lowerMsg = message.toLowerCase();
    const topics = {
      'cardiac': /\b(heart|chest pain|troponin|cardiac|coronary|angina|palpitation)\b/,
      'respiratory': /\b(breathing|breath|lung|cough|asthma|copd|pneumonia)\b/,
      'gastrointestinal': /\b(stomach|bowel|digestion|nausea|vomiting|diarrhea|constipation)\b/,
      'neurological': /\b(headache|migraine|dizzy|seizure|stroke|brain|nerve)\b/,
      'musculoskeletal': /\b(back pain|neck pain|joint|muscle|bone|arthritis)\b/,
      'fever': /\b(fever|temperature|hot|chills|infection)\b/,
      'pain': /\b(pain|ache|hurt|sore)\b/,
      'general': /\b(tired|fatigue|weakness|symptom)\b/
    };
    
    for (const [topicName, pattern] of Object.entries(topics)) {
      if (pattern.test(lowerMsg)) {
        this.topic = topicName;
        break;
      }
    }
    
    // Update urgency based on keywords
    if (/\b(severe|terrible|unbearable|emergency|urgent|immediate)\b/.test(lowerMsg)) {
      this.urgency = 'high';
    } else if (/\b(moderate|concerning|worried|bad)\b/.test(lowerMsg)) {
      this.urgency = 'medium';
    } else if (/\b(mild|slight|little|manageable)\b/.test(lowerMsg)) {
      this.urgency = 'low';
    }
    
    // Extract key facts
    this.extractKeyFacts(message);
  }

  // Extract and store key facts from message
  extractKeyFacts(message) {
    const lowerMsg = message.toLowerCase();
    
    // Duration facts
    const durationMatch = lowerMsg.match(/\b(for|since|started|began)\s+(\d+\s*(?:hours?|days?|weeks?|months?)|yesterday|today|this morning|last night)\b/);
    if (durationMatch) {
      const durationFact = `Duration: ${durationMatch[2]}`;
      if (!this.key_facts.includes(durationFact)) {
        this.key_facts.push(durationFact);
      }
    }
    
    // Severity facts
    const severityMatch = lowerMsg.match(/\b(very|extremely|really|quite|somewhat|slightly)?\s*(severe|mild|moderate|terrible|bad|painful|uncomfortable)\b/);
    if (severityMatch) {
      const severityFact = `Severity: ${severityMatch[0]}`;
      if (!this.key_facts.includes(severityFact)) {
        this.key_facts.push(severityFact);
      }
    }
    
    // Location facts
    const locationMatch = lowerMsg.match(/\b(in|on|at)\s+(my|the)?\s*(head|chest|stomach|back|neck|arm|leg|throat|side)\b/);
    if (locationMatch) {
      const locationFact = `Location: ${locationMatch[3]}`;
      if (!this.key_facts.includes(locationFact)) {
        this.key_facts.push(locationFact);
      }
    }
    
    // Keep only latest 5 facts
    if (this.key_facts.length > 5) {
      this.key_facts = this.key_facts.slice(-5);
    }
  }

  // Add a question to the asked list
  addAskedQuestion(question) {
    const questionKey = question.toLowerCase().replace(/[?.!]/g, '').trim();
    if (!this.asked_questions.includes(questionKey)) {
      this.asked_questions.push(questionKey);
    }
  }

  // Check if we've already asked this question
  hasAskedQuestion(question) {
    const questionKey = question.toLowerCase().replace(/[?.!]/g, '').trim();
    return this.asked_questions.some(asked => 
      asked.includes(questionKey) || questionKey.includes(asked)
    );
  }

  // Enhanced follow-up detection for natural conversation
  isNaturalFollowUp(message) {
    const tokens = message.trim().split(/\s+/);
    const lowerMsg = message.toLowerCase();
    
    // Very short messages are follow-ups
    if (tokens.length <= 3) return true;
    
    // Short phrases like "on symptom management"
    if (tokens.length <= 5 && /\b(on|about|for|regarding)\b/.test(lowerMsg)) return true;
    
    // Simple responses
    if (/^(yes|no|ok|okay|its?\s+(fine|ok|okay)|sure|maybe|i think so|not really)(\.|$)/i.test(lowerMsg)) return true;
    
    // Question words suggest follow-up
    if (/\b(what|how|should|any|which|when|where|why|can|could|would|will)\b/.test(lowerMsg)) return true;
    
    // Connecting words suggest follow-up  
    if (/^(and|but|also|plus|additionally|however|though|well|so)\b/.test(lowerMsg)) return true;
    
    return false;
  }

  // Check if message shows escalation is needed
  needsEscalation(message) {
    const lowerMsg = message.toLowerCase();
    
    // Severity indicators
    const severityPatterns = [
      /\b(severe|unbearable|excruciating|worst|terrible|cant?\s+(stand|bear|handle))\b/,
      /\b(getting\s+worse|worsening|spreading|increasing|intense)\b/,
      /\b(difficulty\s+breathing|cant?\s+breathe|choking|gasping)\b/,
      /\b(chest\s+pain|heart\s+attack|stroke|seizure|unconscious|bleeding\s+heavily)\b/,
      /\b(emergency|urgent|immediate|asap|right\s+now)\b/,
      /\b(fever\s+(over|above)\s+(39|102|103)|temperature\s+(over|above)\s+(39|102|103))\b/
    ];
    
    return severityPatterns.some(pattern => pattern.test(lowerMsg));
  }

  // Get state as JSON for LLM prompt
  toJSON() {
    return {
      topic: this.topic,
      last_intent: this.last_intent,
      urgency: this.urgency,
      started_at: this.started_at,
      key_facts: this.key_facts,
      asked_questions: this.asked_questions,
      memory_summary: this.memory_summary
    };
  }

  // Reset dialogue state
  reset() {
    this.topic = null;
    this.last_intent = null;
    this.urgency = null;
    this.started_at = new Date().toISOString();
    this.key_facts = [];
    this.asked_questions = [];
    this.message_history = [];
    this.memory_summary = "";
  }
}

export default DialogueState;