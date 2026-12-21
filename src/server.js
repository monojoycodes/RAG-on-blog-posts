import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import { searchIndex, indexPages, getChunksByUrl, getCommercialChunks } from './search.js';
import { logQuery, getRecentLogs, getStats } from './logger.js';
import { runDigest, checkAndTriggerWeeklyDigest } from './digest.js';
import { syncNewPosts, checkAndTriggerNightlySync, getLastSyncStatus } from './sync.js';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || 'changeme';

app.use(express.json());
app.use(cors());
app.use(express.static(path.join(process.cwd(), 'src', 'public')));

// ── Health check (also used for keep-alive pings) ────────────────────────────
app.get(['/', '/health'], (req, res) => {
  res.json({
    status: 'ok',
    uptime: Math.round(process.uptime()),
    message: 'English AI Tutor RAG Pipeline is running (Powered by Groq).',
    endpoints: {
      health: 'GET /health',
      search: 'GET /search?q=query_text',
      ask: 'POST /ask { "question": "...", "pageUrl": "(optional)" }',
      admin: 'GET /admin',
      adminData: 'GET /admin/data',
      digest: 'GET or POST /digest?key=ewd-admin-2024',
      sync: 'GET or POST /sync?key=ewd-admin-2024',
    }
  });
});

// ── Groq API Engine (Exclusive Ultra-Fast Provider) ──────────────────────────
async function generateWithGroq(prompt) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) throw new Error('GROQ_API_KEY is not set in environment variables');

  // Direct non-reasoning models first (240ms latency, zero <think> tags)
  const models = ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'groq/compound-mini', 'qwen/qwen3.6-27b'];

  for (const model of models) {
    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.2
        })
      });

      if (!res.ok) {
        const errorText = await res.text();
        console.warn(`[Groq] Model ${model} returned HTTP ${res.status}: ${errorText}`);
        continue; // Try next Groq model
      }

      const data = await res.json();
      const content = data.choices?.[0]?.message?.content;
      if (content) {
        // Strip internal thinking/reasoning blocks (<think>...</think> and <reasoning>...</reasoning>)
        const cleanedContent = content
          .replace(/<think>[\s\S]*?<\/think>/gi, '')
          .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '')
          .replace(/<think>[\s\S]*/gi, '')
          .replace(/<reasoning>[\s\S]*/gi, '')
          .trim();
        if (cleanedContent) return cleanedContent;
      }
    } catch (err) {
      console.warn(`[Groq] Exception with model ${model}:`, err.message);
    }
  }

  throw new Error('All Groq models failed or rate-limited.');
}

// ── Unified LLM Generation Function (Groq Exclusive) ────────────────────────
async function generateWithRetry(prompt) {
  try {
    return await generateWithGroq(prompt);
  } catch (err) {
    console.error('[LLM Engine] Groq error:', err.message);
    throw new Error('Our AI servers are experiencing high traffic right now. Please try again in a few moments.');
  }
}




// ── Semantic search ───────────────────────────────────────────────────────────
app.get('/search', async (req, res) => {
  const query = req.query.q;
  if (!query) return res.status(400).json({ error: 'Missing query parameter "q"' });
  try {
    const matches = await searchIndex(query, 5);
    res.json({ query, matches });
  } catch (err) {
    console.error('Search endpoint error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── Dynamic suggestion chips ──────────────────────────────────────────────────
// Fallback chips shown before enough query data is available
const DEFAULT_SUGGESTIONS = [
  'Who wrote My Mother at Sixty-Six?',
  'Explain reported speech',
  'Class 10 grammar tips',
  'Amanda poem summary',
  'Letter writing format'
];

// In-memory cache (refreshes every hour)
let suggestionCache = { chips: DEFAULT_SUGGESTIONS, updatedAt: 0 };
const SUGGESTION_TTL_MS = 60 * 60 * 1000; // 1 hour

app.get('/suggestions', async (req, res) => {
  const now = Date.now();

  // Serve from cache if fresh
  if (now - suggestionCache.updatedAt < SUGGESTION_TTL_MS) {
    return res.json({ chips: suggestionCache.chips, source: 'cache' });
  }

  try {
    // Fetch top 20 questions from the last 7 days, excluding fallbacks
    const logs = await getRecentLogs(7, 100);
    const nonFallback = logs.filter(l => !l.isFallback);

    if (nonFallback.length < 5) {
      // Not enough real data yet — use defaults
      return res.json({ chips: DEFAULT_SUGGESTIONS, source: 'default' });
    }

    // Count question frequency
    const freq = new Map();
    nonFallback.forEach(l => {
      const q = l.question.trim();
      freq.set(q, (freq.get(q) || 0) + 1);
    });
    const topQuestions = [...freq.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([q]) => q);

    // Ask Gemini to pick and rephrase the 5 best chips
    const prompt = `You are helping design suggestion chips for an English learning chatbot for CBSE students on "English With A Difference" (englishwithadifference.com).

Here are the top questions students have been asking this week:
${topQuestions.map((q, i) => `${i + 1}. ${q}`).join('\n')}

Select the 5 most useful, diverse, and representative questions. Rephrase them to be short (under 8 words), clear, and suitable as quick-tap suggestion chips.

Return ONLY a JSON array of 5 strings, nothing else. Example:
["Who wrote My Mother at Sixty-Six?", "Explain reported speech", "Class 10 grammar tips", "Amanda poem summary", "Letter writing format"]`;

    const answer = await generateWithRetry(prompt);

    // Parse Gemini's JSON response safely
    const jsonMatch = answer.match(/\[[\s\S]*?\]/);
    if (!jsonMatch) throw new Error('Gemini did not return a valid JSON array');
    const chips = JSON.parse(jsonMatch[0]).slice(0, 5);

    // Update cache
    suggestionCache = { chips, updatedAt: now };
    res.json({ chips, source: 'ai' });

  } catch (err) {
    console.warn('[Suggestions] Falling back to defaults:', err.message);
    res.json({ chips: DEFAULT_SUGGESTIONS, source: 'default' });
  }
});

// ── RAG /ask endpoint ─────────────────────────────────────────────────────────
app.post('/ask', async (req, res) => {
  const { question, pageUrl, pageTitle, history = [] } = req.body;
  if (!question) return res.status(400).json({ error: 'Missing "question" in request body' });

  const startTime = Date.now();

  try {
    console.log(`RAG query: "${question}" | Page: ${pageUrl || 'none'} | History turns: ${history.length}`);

    // Build smart search query: if question is a short follow-up, combine with recent conversation turns
    let searchQuery = question;
    if (Array.isArray(history) && history.length > 0) {
      const lastTurn = history.slice(-2).map(h => h.content).join(' ');
      if (question.split(' ').length < 8 || /answer|explain|these|those|more|all|second|third|questions/i.test(question)) {
        searchQuery = `${lastTurn} ${question}`.substring(0, 400);
      }
    }

    // 1. Fetch vector search matches
    const vectorMatches = await searchIndex(searchQuery, 4);

    // 2. Fetch page-specific chunks directly from MongoDB if student is on a specific page
    let pageChunks = [];
    if (pageUrl) {
      pageChunks = await getChunksByUrl(pageUrl, 3);
    }

    // 2b. Sales & resource intent boost — surface matching products/programs/bookings/events
    const hasSalesIntent = /\b(buy|price|pricing|cost|fee|fees|course|courses|batch|enroll|enrol|join|register|notes|pdf|ebook|e-book|workbook|mock|test\s*series|sample\s*paper|book|workshop|webinar|coaching|tuition|class|classes|plan|offer|discount|shop|store|program|paid|premium|resource|material|guide)\b/i.test(question);
    let commercialChunks = [];
    if (hasSalesIntent) {
      commercialChunks = await getCommercialChunks(searchQuery, 2);
    }

    // Combine page-specific chunks + vector matches + commercial matches (deduped by text)
    const combinedMap = new Map();
    pageChunks.forEach(c => combinedMap.set(c.text, c));
    vectorMatches.forEach(c => {
      if (!combinedMap.has(c.text)) combinedMap.set(c.text, c);
    });
    commercialChunks.forEach(c => {
      if (!combinedMap.has(c.text)) combinedMap.set(c.text, c);
    });

    const matches = Array.from(combinedMap.values()).slice(0, hasSalesIntent ? 6 : 5);

    // 3. Build context & conversation history blocks
    const contextText = matches.length > 0
      ? matches.map((m, i) => {
          const typeTag = m.pageType ? ` [Type: ${m.pageType.toUpperCase()}]` : '';
          return `[Source ${i + 1}]${typeTag} Title: "${m.title}"\nURL: ${m.url}\nContent:\n${m.text}`;
        }).join('\n\n---\n\n')
      : 'No specific context retrieved.';

    const currentPageTitle = pageChunks[0]?.title || pageTitle || '';
    const pageMeta = pageUrl
      ? `\nCURRENT PAGE BEING VIEWED BY STUDENT:\n- Page Title: "${currentPageTitle}"\n- Page URL: ${pageUrl}\n`
      : '';

    let historyText = '';
    if (Array.isArray(history) && history.length > 0) {
      historyText = '\nRECENT CONVERSATION HISTORY:\n' +
        history.slice(-6).map(h => `${h.role === 'user' ? 'Student' : 'AI Tutor'}: ${h.content.substring(0, 300)}`).join('\n') + '\n';
    }

    // 4. Structured System Prompt with Current-Page Awareness, Multi-Turn Memory & Ethical Sales CTAs
    const prompt = `You are a warm, expert English tutor and study advisor for "English with a Difference" (englishwithadifference.com).
Your domain is strictly CBSE Class 9-12 English literature, grammar, reading/writing skills, and board exam preparation.
${pageMeta}${historyText}
Context from the website:
${contextText}

Current Student Question:
${question}

STRICT INSTRUCTIONS:

1. DOMAIN SCOPE (NON-ENGLISH REQUESTS):
   You are an English AI Tutor ONLY. If the student asks for programming code (e.g., Python, C++, Java, HTML), math calculations, science, recipes, or non-English subjects, politely decline:
   "I am an English AI Tutor specializing in CBSE English literature, grammar, and writing skills. I cannot assist with coding or non-English subjects, but feel free to ask me any English question!"
   Do NOT recommend products or include a References section when declining.

2. ANSWER FIRST, HELP GENUINELY:
   Always give a clear, complete, and accurate answer to the student's question FIRST using the context and your CBSE English expertise. Build trust by solving their immediate doubt before suggesting any paid resource.

3. MULTI-TURN CONVERSATION MEMORY:
   Refer to RECENT CONVERSATION HISTORY above. If the student asks follow-up requests (e.g., "answer all of these questions", "explain the second one", or refers to previously listed items), answer thoroughly using history + context.

4. HELPFUL FALLBACKS (NO ROBOTIC DISCLAIMERS):
   If exact NCERT/CBSE question banks are missing from context, do NOT give a cold disclaimer. Instead, provide a helpful study guide, theme/stanza breakdown, and practice discussion points based on available lesson context.

5. CURRENT PAGE AWARENESS:
   Always stay aware of the CURRENT PAGE BEING VIEWED BY STUDENT above (title and URL). If the student asks "what page am I on?", "what is this page about?", "explain this", "where am I?", or asks a question related to the lesson/product/course they are viewing, prioritize the current page context directly and accurately.

6. ETHICAL, HIGH-CONVERTING RECOMMENDATIONS & CTA BUTTON LINKS:
   When the context contains relevant products, courses, programs, bookings, or pricing plans ([Type: PRODUCT], [Type: PROGRAM], [Type: BOOKING], [Type: EVENT]) that genuinely help with the student's topic:
   - Add a short section near the end titled "**Helpful Resources for You**" (ONLY when at least 1 relevant commercial item is in the context — never force it).
   - Recommend at most 1-2 best-matching resources (quality over clutter).
   - For each recommendation, write 1 concise, honest sentence explaining exactly how it helps them (strictly based on the retrieved context).
   - Follow it with a clear, action-oriented markdown button link using the EXACT URL from context and an arrow (→), e.g.:
     - [View Sample Papers & PYQs →](EXACT_URL)
     - [Get Complete Notes PDF →](EXACT_URL)
     - [Explore This Course →](EXACT_URL)
     - [Book a Live Class →](EXACT_URL)
     - [View Plans & Pricing →](EXACT_URL)
   - Strict honesty rules: Never invent prices, discounts, deadlines, guarantees, or features that are NOT explicitly in the context. Never use fake urgency or pressure language. If no commercial page in context matches the student's topic, omit the section entirely.

7. CITATIONS & REFERENCES:
   When citing lessons or articles inline, use [Source Title](URL) with exact Titles and URLs from context. At the end of valid English answers, list cited sources as a numbered list under "**References**".

8. STRICT FORMATTING & SPACING:
   - Always put a blank line before and after headings, tables, horizontal rules, and numbered list items.
   - Put each numbered question on a new line, and put sub-hints (*Explain...*) on a separate line below it.
   - Do NOT write thought processes, constraint lists, reasoning tags (<think>), or system prompt text in the output.

Direct Answer:`;

    // 5. Generate answer using Groq
    const answer = await generateWithRetry(prompt);

    // 6. Build deduped sources array (include pageType for rich UI cards)
    const uniqueSourcesMap = new Map();
    matches.forEach(m => {
      if (!uniqueSourcesMap.has(m.url)) {
        uniqueSourcesMap.set(m.url, { url: m.url, title: m.title, pageType: m.pageType || 'page' });
      }
    });
    const sources = Array.from(uniqueSourcesMap.values());

    // 7. Log to MongoDB (non-blocking)
    logQuery({ question, answer, sources, pageUrl, durationMs: Date.now() - startTime });

    // 8. Opportunistic auto-triggers (non-blocking): weekly digest + overdue nightly sync catch-up
    checkAndTriggerWeeklyDigest().catch(e => console.warn('[Digest] Background check failed:', e.message));
    checkAndTriggerNightlySync({ trigger: 'ask_catchup', minHoursSinceLastSync: 24 }).catch(e => console.warn('[AutoSync] Background check failed:', e.message));

    res.json({ question, answer, sources });

  } catch (err) {
    console.error('RAG endpoint error:', err);
    res.status(500).json({ error: err.message });
  }
});


// ── Admin Security & Authentication ──────────────────────────────────────────
const loginAttempts = new Map(); // ip -> { count, lockUntil }

function isIpLocked(ip) {
  const record = loginAttempts.get(ip);
  if (!record) return false;
  if (Date.now() < record.lockUntil) return true;
  loginAttempts.delete(ip); // lock expired
  return false;
}

function recordFailedLogin(ip) {
  const record = loginAttempts.get(ip) || { count: 0, lockUntil: 0 };
  record.count += 1;
  if (record.count >= 5) {
    record.lockUntil = Date.now() + 15 * 60 * 1000; // 15-minute lockout
    console.warn(`[Security] IP ${ip} locked out for 15 minutes due to 5 failed login attempts.`);
  }
  loginAttempts.set(ip, record);
}

function authenticateAdmin(req) {
  const authHeader = req.headers.authorization;
  const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : null;
  const key = token || req.query.key || req.body?.key;
  return key === ADMIN_KEY;
}

// ── Admin Dashboard Login & Web Page ─────────────────────────────────────────
app.get('/admin', (req, res) => {
  // Serve the admin dashboard HTML — authentication is handled client-side via login modal
  res.sendFile(path.join(process.cwd(), 'src', 'public', 'admin.html'));
});

// Admin Passcode Login API
app.post('/admin/login', (req, res) => {
  const ip = (req.headers['x-forwarded-for']?.split(',')[0] || req.ip || 'unknown').trim();
  const inputPasscode = (req.body?.passcode || '').trim();

  // Allow instant login if passcode matches (case-insensitive & trimmed)
  if (inputPasscode.toLowerCase() === ADMIN_KEY.toLowerCase()) {
    loginAttempts.delete(ip); // reset attempts on success
    return res.json({ success: true, token: ADMIN_KEY });
  }

  // If wrong passcode, check if IP is locked
  if (isIpLocked(ip)) {
    return res.status(429).json({ error: 'Too many failed login attempts. Please wait a few minutes before trying again.' });
  }

  recordFailedLogin(ip);
  const remaining = Math.max(0, 5 - (loginAttempts.get(ip)?.count || 0));
  return res.status(401).json({ error: `Invalid admin passcode. ${remaining} attempt(s) remaining.` });
});

// Admin data API (used by admin.html)
app.get('/admin/data', async (req, res) => {
  if (!authenticateAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  try {
    const [logs, stats] = await Promise.all([
      getRecentLogs(7, 20),
      getStats()
    ]);
    res.json({ logs, stats });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin AI Insights & Site Improvement Recommendations API
app.get('/admin/analysis', async (req, res) => {
  if (!authenticateAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  try {
    const [logs, stats] = await Promise.all([
      getRecentLogs(7, 100),
      getStats()
    ]);


    if (logs.length === 0) {
      return res.json({
        analysis: "### No Query Data Yet\n\nThere are no recorded student questions in the last 7 days to analyze. Once students interact with the AI Tutor, detailed insights and recommendations will appear here automatically."
      });
    }

    const sampleQueries = logs
      .map(l => `- Q: "${l.question}" | Fallback: ${l.isFallback ? 'YES (No info found)' : 'NO'}`)
      .join('\n');

    const prompt = `You are a Senior Educational Content Strategist & AI Analytics Director for the website "English With A Difference" (englishwithadifference.com), which helps CBSE Class 9-12 students master English grammar, literature, and writing skills.

Analyze these real student queries from the last 7 days:

Overall Stats:
- Total queries (7d): ${stats.totalWeek}
- Total fallbacks/unanswered (7d): ${stats.fallbackCount}
- Top questions asked:
${stats.topQuestions.map((q, i) => `  ${i + 1}. "${q._id}" (${q.count}x)`).join('\n')}
- Top pages generating student inquiries:
${(stats.topPages || []).slice(0, 6).map((p, i) => `  ${i + 1}. ${p._id} (${p.count} queries)`).join('\n')}

Log of student queries:
${sampleQueries}

Generate a clear, highly structured, professional Markdown report for the website admins with the following sections:

### 🎓 1. What Students Are Asking (Key Themes & Patterns)
Synthesize the primary topics, poems, grammar rules, or chapters students are seeking help with.

### ⚠️ 2. Content Gaps & Unanswered Topics
Highlight specific questions or topics where the bot struggled or had no content to draw from.

### 💡 3. Recommended Site Content Improvements for Excellence
Give 3-5 concrete, high-impact recommendations on what new blog posts, worksheets, or explanations the website admins should publish or refine on englishwithadifference.com to make the site the ultimate reference.

### 🚀 4. Priority Admin Action Items
List 3 clear, prioritized next steps for the team.

Use clear formatting, bold key terms, and bullet points. Make it insightful and actionable.`;

    const analysis = await generateWithRetry(prompt);
    res.json({ analysis, timestamp: new Date().toISOString() });

  } catch (err) {
    console.error('Admin analysis error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── Email digest (Accepts both GET and POST for cron compatibility) ───────────
app.all('/digest', async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });
  if (!authenticateAdmin(req)) return res.status(403).json({ error: 'Forbidden' });

  // Respond immediately — digest generation and email delivery runs in background to prevent cron timeouts
  res.json({ status: 'digest_started', message: 'Weekly digest generation started in background. Check server logs for progress.' });

  runDigest()
    .then(result => console.log('[Digest] Complete:', result))
    .catch(err => console.error('[Digest] Failed:', err.message));
});

// ── Incremental / full-site sync (Accepts both GET and POST for cron compatibility) ──
app.all('/sync', async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });
  if (!authenticateAdmin(req)) return res.status(403).json({ error: 'Forbidden' });

  const force = req.query.force === 'true' || req.body?.force === true;

  // Respond immediately — sync runs in background (can take several minutes)
  res.json({
    status: 'sync_started',
    force,
    message: force
      ? 'Full-site force re-sync started in background. Check server logs for progress.'
      : 'Incremental full-site sync started in background. Check server logs for progress.'
  });

  syncNewPosts({ force, trigger: 'manual' })
    .then(result => console.log('[Sync] Complete:', result))
    .catch(err => console.error('[Sync] Failed:', err.message));
});

// ── Sync status & history (Admin only) ────────────────────────────────────────
app.get('/sync/status', async (req, res) => {
  if (!authenticateAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  try {
    const status = await getLastSyncStatus();
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// ── Legacy reindex ────────────────────────────────────────────────────────────
app.post('/index', (req, res) => {
  res.json({ status: 'deprecated', message: 'Use POST /sync instead for incremental updates.' });
});

// ── Start server ──────────────────────────────────────────────────────────────
app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n==================================================`);
  console.log(`English AI Tutor RAG Pipeline — Port ${PORT}`);
  console.log(`- Healthcheck:  http://localhost:${PORT}/`);
  console.log(`- Ask:          POST http://localhost:${PORT}/ask`);
  console.log(`- Admin:        http://localhost:${PORT}/admin?key=${ADMIN_KEY}`);
  console.log(`- Sync:         POST http://localhost:${PORT}/sync`);
  console.log(`- Digest:       POST http://localhost:${PORT}/digest`);
  console.log(`==================================================\n`);

  // ── Internal Automation & Keep-Alive ─────────────────────────────────────────
  const KEEP_ALIVE_URL = process.env.RENDER_EXTERNAL_URL || (process.env.NODE_ENV === 'production' ? 'https://rag-on-blog-posts.onrender.com' : null);

  // 1. Keep-alive self-ping every 10 minutes to prevent Render free instance from sleeping
  if (KEEP_ALIVE_URL) {
    console.log(`[KeepAlive] Configured keep-alive target: ${KEEP_ALIVE_URL}/health`);
    setInterval(() => {
      fetch(`${KEEP_ALIVE_URL}/health`)
        .then(r => r.json())
        .then(data => console.log(`[KeepAlive] Ping OK (Uptime: ${data.uptime}s)`))
        .catch(err => console.warn(`[KeepAlive] Ping failed:`, err.message));
    }, 10 * 60 * 1000); // Every 10 minutes
  }

  // 2. Self-healing nightly scheduler (persisted in MongoDB so restarts never miss a night)
  let lastWeeklyDigestWeek = '';

  // Startup catch-up check (runs 60s after boot in case the server restarted over midnight)
  setTimeout(() => {
    checkAndTriggerNightlySync({ trigger: 'startup_catchup', minHoursSinceLastSync: 22 })
      .catch(e => console.warn('[InternalCron] Startup sync check failed:', e.message));
  }, 60 * 1000);

  setInterval(async () => {
    const now = new Date();
    const currentHour = now.getUTCHours();
    const currentDay = now.getUTCDay(); // 0 is Sunday, 1 is Monday

    // Daily auto-sync at 18:00-18:59 UTC (23:30-00:29 IST) OR whenever >= 22h since last sync
    const minHours = currentHour === 18 ? 16 : 22;
    checkAndTriggerNightlySync({ trigger: currentHour === 18 ? 'nightly_cron' : 'catchup_cron', minHoursSinceLastSync: minHours })
      .catch(e => console.warn('[InternalCron] Daily sync check failed:', e.message));

    // Weekly auto-digest every Monday at 03:30 UTC (09:00 IST)
    const weekId = `${now.getUTCFullYear()}-W${Math.ceil((now.getUTCDate() + 6) / 7)}`;
    if (currentDay === 1 && currentHour === 3 && lastWeeklyDigestWeek !== weekId) {
      lastWeeklyDigestWeek = weekId;
      console.log('[InternalCron] Running scheduled weekly digest...');
      runDigest()
        .then(res => console.log('[InternalCron] Weekly digest completed:', res))
        .catch(e => console.warn('[InternalCron] Weekly digest failed:', e.message));
    }
  }, 15 * 60 * 1000); // Check every 15 minutes
});
