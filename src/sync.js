/**
 * sync.js — Full-site incremental sync from englishwithadifference.com into MongoDB.
 *
 * Strategy:
 *  1. Fetch all URLs (+ lastmod) from all Wix sitemaps (pages, blog posts, products, programs, events).
 *  2. Keep private/utility paths excluded (/account/, /members/, /cart, /checkout, /thank-you).
 *  3. Diff against MongoDB:
 *     - New URLs: scrape, chunk, embed, insert.
 *     - Updated URLs (sitemap lastmod > indexedAt, or force=true): delete old chunks & re-index.
 *     - Removed URLs (no longer in sitemap): delete stale chunks (guarded against empty/partial sitemap).
 *  4. Tag every chunk with pageType (blog | product | program | booking | event | page) for sales-aware retrieval.
 */

import * as cheerio from 'cheerio';
import { pipeline } from '@xenova/transformers';
import { MongoClient } from 'mongodb';
import dotenv from 'dotenv';
dotenv.config();

const BASE_URL = 'https://www.englishwithadifference.com';
const SITEMAP_URL = `${BASE_URL}/sitemap.xml`;

const EXCLUDED_PATHS = [
  '/account/',
  '/cart',
  '/checkout',
  '/thank-you',
  '/paywall',
  '/private-page',
  '/payment-request-page',
  '/blank-3',
  '/search'
];

function isExcludedUrl(url) {
  const lower = (url || '').toLowerCase();
  if (lower.endsWith('/members') || lower.includes('/members/')) return true;
  return EXCLUDED_PATHS.some((p) => lower.includes(p));
}

function normalizeUrl(url) {
  try {
    const u = new URL(url.trim());
    u.hash = '';
    const pathname = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, '') : '';
    return `${u.origin}${pathname}`;
  } catch {
    return (url || '').trim().replace(/\/+$/, '');
  }
}

let isSyncRunning = false;
export function getSyncRunningState() {
  return isSyncRunning;
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Page classification ──────────────────────────────────────────────────────

export function classifyPageType(url) {
  const lower = (url || '').toLowerCase();
  if (lower.includes('/post/')) return 'blog';
  if (lower.includes('/product-page/') || lower.includes('/shop') || lower.includes('/store')) return 'product';
  if (lower.includes('/online-program') || lower.includes('/challenge-page/') || lower.includes('/course') || lower.includes('/pricing-plans')) return 'program';
  if (lower.includes('/booking-') || lower.includes('/service-page/') || lower.includes('/book-online')) return 'booking';
  if (lower.includes('/event-details/') || lower.includes('/events/')) return 'event';
  return 'page';
}

// ── MongoDB ──────────────────────────────────────────────────────────────────

let syncClient = null;
async function getKnowledgeBase() {
  if (!syncClient) {
    syncClient = new MongoClient(process.env.MONGODB_URI);
    await syncClient.connect();
  }
  return syncClient.db('wix_rag_pipeline').collection('knowledge_base');
}

async function getSystemStateCollection() {
  if (!syncClient) {
    syncClient = new MongoClient(process.env.MONGODB_URI);
    await syncClient.connect();
  }
  return syncClient.db('wix_rag_pipeline').collection('system_state');
}

async function getSyncLogsCollection() {
  if (!syncClient) {
    syncClient = new MongoClient(process.env.MONGODB_URI);
    await syncClient.connect();
  }
  return syncClient.db('wix_rag_pipeline').collection('sync_logs');
}

export async function getLastSyncStatus() {
  const stateCol = await getSystemStateCollection();
  const logsCol = await getSyncLogsCollection();
  const state = await stateCol.findOne({ key: 'last_daily_sync' });
  const recentLogs = await logsCol.find({}).sort({ startedAt: -1 }).limit(10).toArray();
  return {
    isRunning: isSyncRunning,
    lastSuccessfulSync: state?.lastRunAt || null,
    lastSummary: state?.summary || null,
    recentLogs
  };
}

// Fetch with timeout and automatic retries for transient network hiccups
async function fetchWithRetry(url, timeout = 15000, retries = 2) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchWithTimeout(url, timeout);
      if (res.status >= 500 && attempt < retries) {
        await delay(1000 * (attempt + 1));
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await delay(1000 * (attempt + 1));
      }
    }
  }
  throw lastErr;
}

// ── Sitemap helpers ──────────────────────────────────────────────────────────

async function fetchWithTimeout(url, timeout = 15000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 EnglishRAGBot/1.0'
      }
    });
    clearTimeout(id);
    return res;
  } catch (err) {
    clearTimeout(id);
    throw err;
  }
}

async function getAllSitemapEntries() {
  const urlMap = new Map(); // normalizedUrl -> lastmod Date | null
  try {
    const mainRes = await fetchWithRetry(SITEMAP_URL);
    const mainXml = await mainRes.text();
    const $main = cheerio.load(mainXml, { xmlMode: true });

    const subSitemaps = [];
    $main('sitemap loc').each((_, el) => {
      const loc = $main(el).text().trim();
      if (loc) subSitemaps.push(loc);
    });

    if (subSitemaps.length === 0) {
      subSitemaps.push(
        `${BASE_URL}/pages-sitemap.xml`,
        `${BASE_URL}/blog-posts-sitemap.xml`,
        `${BASE_URL}/online-programs-sitemap.xml`,
        `${BASE_URL}/store-products-sitemap.xml`,
        `${BASE_URL}/booking-services-sitemap.xml`,
        `${BASE_URL}/pricing-plans-sitemap.xml`
      );
    }

    console.log(`[Sync] Scanning ${subSitemaps.length} sub-sitemap(s)...`);
    for (const sm of subSitemaps) {
      try {
        const res = await fetchWithRetry(sm);
        if (!res.ok) continue;
        const xml = await res.text();
        const $ = cheerio.load(xml, { xmlMode: true });
        $('url').each((_, el) => {
          const locRaw = $(el).find('loc').text().trim();
          if (!locRaw) return;
          const loc = normalizeUrl(locRaw);
          const lastmodRaw = $(el).find('lastmod').text().trim();
          const lastmod = lastmodRaw ? new Date(lastmodRaw) : null;
          urlMap.set(loc, lastmod && !isNaN(lastmod.getTime()) ? lastmod : null);
        });
      } catch (e) {
        console.warn(`[Sync] Sub-sitemap fetch failed (${sm}):`, e.message);
      }
    }
  } catch (err) {
    console.error('[Sync] Failed to fetch sitemap:', err.message);
  }

  // Ensure core entry pages are always considered
  if (!urlMap.has(BASE_URL)) urlMap.set(BASE_URL, null);
  if (!urlMap.has(`${BASE_URL}/our-blog`)) urlMap.set(`${BASE_URL}/our-blog`, null);

  // Filter out only private/utility pages — never exclude blogs, products, courses, bookings, events, or new pages
  const entries = [];
  for (const [url, lastmod] of urlMap.entries()) {
    if (!isExcludedUrl(url)) {
      entries.push({ url, lastmod });
    }
  }
  return entries;
}

// ── Content extraction & chunking ────────────────────────────────────────────

function extractContent(html) {
  const $ = cheerio.load(html);
  const title = $('title').text().trim() || $('h1').first().text().trim() || 'Untitled';
  const description = $('meta[name="description"]').attr('content')?.trim() || '';
  $('script, style, header, footer, nav, iframe, #SITE_HEADER, #SITE_FOOTER, #WIX_ADS, .wix-ads').remove();

  let container = $('main').length ? $('main') :
                  $('#PAGES_CONTAINER').length ? $('#PAGES_CONTAINER') : $('body');

  const parts = [];
  if (description && description.length > 10) {
    parts.push(description);
  }
  container.find('h1,h2,h3,h4,h5,h6,p,li,blockquote').each((_, el) => {
    const t = $(el).text().trim().replace(/\s+/g, ' ');
    if (t && t.length > 5 && !parts.includes(t)) parts.push(t);
  });

  return { title, description, content: parts.join('\n\n') };
}

function chunkText(text, maxLength = 1000, overlap = 200) {
  if (!text || text.length <= maxLength) return text ? [text] : [];
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    let end = start + maxLength;
    if (end < text.length) {
      const lastBreak = text.lastIndexOf('\n', end);
      if (lastBreak > start + overlap) end = lastBreak;
    }
    chunks.push(text.slice(start, Math.min(end, text.length)).trim());
    start = end - overlap;
    if (start >= text.length - overlap) break;
  }
  return chunks.filter((c) => c.length > 50);
}

// ── Embedding ────────────────────────────────────────────────────────────────

let syncEmbedder = null;
async function getEmbedder() {
  if (!syncEmbedder) {
    console.log('[Sync] Loading embedding model...');
    syncEmbedder = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2');
  }
  return syncEmbedder;
}

async function embed(text) {
  const extractor = await getEmbedder();
  const out = await extractor(text, { pooling: 'mean', normalize: true });
  return Array.from(out.data);
}

// ── Main sync function ───────────────────────────────────────────────────────

export async function syncNewPosts({ force = false, trigger = 'manual' } = {}) {
  if (isSyncRunning) {
    console.log(`[Sync] Skipped (${trigger}) — another sync is already in progress.`);
    return { status: 'already_running', message: 'A sync is already running.' };
  }

  isSyncRunning = true;
  const startedAt = new Date();
  const failedUrls = [];

  try {
    console.log(`[Sync] Starting full-site sync (trigger=${trigger}, force=${force})...`);
    const col = await getKnowledgeBase();
    const stateCol = await getSystemStateCollection();
    const logsCol = await getSyncLogsCollection();

    // 1. Get all live site URLs (+ lastmod)
    const sitemapEntries = await getAllSitemapEntries();
    const sitemapUrlSet = new Set(sitemapEntries.map((e) => e.url));
    console.log(`[Sync] Sitemap has ${sitemapEntries.length} public URL(s).`);

    // Breakdown by page type
    const typeCounts = {};
    for (const { url } of sitemapEntries) {
      const t = classifyPageType(url);
      typeCounts[t] = (typeCounts[t] || 0) + 1;
    }
    console.log('[Sync] Breakdown:', typeCounts);

    // 2. Get existing URLs and their latest indexedAt from MongoDB
    const existingAgg = await col.aggregate([
      { $group: { _id: '$url', latestIndexedAt: { $max: '$indexedAt' }, pageType: { $first: '$pageType' } } }
    ]).toArray();

    const existingMap = new Map();
    for (const doc of existingAgg) {
      if (doc._id) {
        existingMap.set(normalizeUrl(doc._id), {
          rawUrl: doc._id,
          latestIndexedAt: doc.latestIndexedAt ? new Date(doc.latestIndexedAt) : null,
          pageType: doc.pageType || null
        });
      }
    }
    console.log(`[Sync] MongoDB has ${existingMap.size} unique URL(s) currently indexed.`);

    // 3. Determine URLs to add, update, and remove
    const toProcess = [];
    let newCount = 0;
    let updatedCount = 0;

    for (const { url, lastmod } of sitemapEntries) {
      const existing = existingMap.get(url);
      if (!existing) {
        toProcess.push({ url, lastmod, reason: 'new' });
        newCount++;
      } else if (force) {
        toProcess.push({ url, lastmod, reason: 'force' });
        updatedCount++;
      } else if (!existing.pageType) {
        toProcess.push({ url, lastmod, reason: 'backfill' });
        updatedCount++;
      } else if (lastmod && existing.latestIndexedAt && lastmod > existing.latestIndexedAt) {
        toProcess.push({ url, lastmod, reason: 'modified' });
        updatedCount++;
      }
    }

    // Remove stale URLs only if sitemap returned a healthy number of URLs
    let removedPages = 0;
    if (sitemapEntries.length > 10) {
      const staleRawUrls = [];
      for (const [norm, meta] of existingMap.entries()) {
        if (!sitemapUrlSet.has(norm)) staleRawUrls.push(meta.rawUrl);
      }
      if (staleRawUrls.length > 0) {
        const delRes = await col.deleteMany({ url: { $in: staleRawUrls } });
        removedPages = staleRawUrls.length;
        console.log(`[Sync] Removed ${delRes.deletedCount} stale chunk(s) from ${staleRawUrls.length} deleted URL(s).`);
      }
    }

    console.log(`[Sync] Queue: ${newCount} new, ${updatedCount} to refresh, ${removedPages} removed.`);

    // 4. Scrape, chunk, embed, and upsert each URL (with retries)
    let totalChunksAdded = 0;
    for (const [i, item] of toProcess.entries()) {
      const { url, lastmod, reason } = item;
      const pageType = classifyPageType(url);
      console.log(`[Sync] [${i + 1}/${toProcess.length}] (${reason} | ${pageType}) ${url}`);
      try {
        const res = await fetchWithRetry(url);
        if (!res.ok) {
          console.warn(`[Sync] Skipped (HTTP ${res.status}): ${url}`);
          if (res.status >= 500) failedUrls.push({ url, error: `HTTP ${res.status}` });
          continue;
        }

        const html = await res.text();
        const { title, description, content } = extractContent(html);
        if (content.length < 50) {
          console.warn(`[Sync] Skipped (too short): ${url}`);
          continue;
        }

        const chunks = chunkText(content);
        const docs = [];
        const now = new Date();
        for (const chunk of chunks) {
          const embedding = await embed(chunk);
          docs.push({
            title,
            description,
            url,
            pageType,
            lastmod: lastmod || null,
            text: chunk,
            embedding,
            indexedAt: now
          });
        }

        if (docs.length > 0) {
          if (reason !== 'new') {
            await col.deleteMany({ url });
          }
          await col.insertMany(docs);
          totalChunksAdded += docs.length;
          console.log(`[Sync] ✓ Indexed ${docs.length} chunk(s) for [${pageType}]: ${title}`);
        }

        await delay(800); // Respectful crawl delay
      } catch (err) {
        failedUrls.push({ url, error: err.message });
        console.error(`[Sync] Error processing ${url}:`, err.message);
      }
    }

    const finishedAt = new Date();
    const summary = {
      trigger,
      force,
      status: failedUrls.length > 0 ? 'completed_with_errors' : 'completed',
      startedAt,
      finishedAt,
      durationSec: Math.round((finishedAt - startedAt) / 1000),
      sitemapTotal: sitemapEntries.length,
      added: totalChunksAdded,
      newPages: newCount,
      updatedPages: updatedCount,
      removedPages,
      failedCount: failedUrls.length,
      failedUrls: failedUrls.slice(0, 20),
      breakdown: typeCounts,
      message: `Synced ${newCount} new and ${updatedCount} refreshed page(s) (${totalChunksAdded} chunks), removed ${removedPages} stale page(s)${failedUrls.length ? `, ${failedUrls.length} failed` : ''}.`
    };

    // Persist sync timestamp & history in MongoDB (survives restarts/deploys)
    await stateCol.updateOne(
      { key: 'last_daily_sync' },
      { $set: { key: 'last_daily_sync', lastRunAt: finishedAt, summary } },
      { upsert: true }
    );
    await logsCol.insertOne(summary);

    console.log(`[Sync] Done in ${summary.durationSec}s. ${summary.message}`);
    return summary;
  } finally {
    isSyncRunning = false;
  }
}

/**
 * Self-healing nightly check: runs sync if >= minHoursSinceLastSync have elapsed
 * (or if we're in the nightly 18:00-19:59 UTC / 23:30-01:29 IST window and haven't synced today).
 */
export async function checkAndTriggerNightlySync({ trigger = 'auto', minHoursSinceLastSync = 20 } = {}) {
  if (isSyncRunning) return { triggered: false, reason: 'already_running' };
  try {
    const stateCol = await getSystemStateCollection();
    const state = await stateCol.findOne({ key: 'last_daily_sync' });
    const lastRunAt = state?.lastRunAt ? new Date(state.lastRunAt) : null;
    const now = new Date();
    const hoursSince = lastRunAt ? (now - lastRunAt) / (1000 * 60 * 60) : Infinity;

    if (hoursSince >= minHoursSinceLastSync) {
      console.log(`[AutoSync] Triggering overdue nightly sync (${trigger}) — last sync was ${Number.isFinite(hoursSince) ? hoursSince.toFixed(1) + 'h' : 'never'} ago.`);
      syncNewPosts({ trigger }).catch(e => console.error('[AutoSync] Failed:', e.message));
      return { triggered: true, hoursSince };
    }
    return { triggered: false, hoursSince };
  } catch (err) {
    console.warn('[AutoSync] Check failed:', err.message);
    return { triggered: false, error: err.message };
  }
}
