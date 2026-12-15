/**
 * Cloudflare Pages Function: /api/icon —— 极速并发站点图标解析 + KV 持久缓存
 *
 * GET /api/icon?url=<https://...>
 *
 * 性能优化：
 * 1. 两级持久缓存：Cloudflare Edge Cache + MYNAV_KV（icon:v1:<host>，TTL 30 天），
 *    任意节点解析过一次后，全球所有设备均 <20ms 秒回，不再反复回源抓取目标站。
 * 2. 两波并发竞速（替代旧版 4 阶段串行）：
 *    - Wave 1（并行，单源 2s 超时）：目标页 HTML <link>、origin/favicon.ico、
 *      根域名 apex/favicon.ico、Google S2 (sz=128，过滤 16px 默认地球图)，按优先级择优。
 *    - Wave 2（仅 Wave 1 全灭时并行）：根域名 HTML <link>、根域名 Google S2、DuckDuckGo。
 * 3. 安全校验：仅允许公网 http/https 域名，拒绝内网/IP/非标协议（防 SSRF）。
 */

const WAVE_TIMEOUT_MS = 2200;
const HTML_MAX_BYTES = 48 * 1024;
const ICON_MAX_BYTES = 512 * 1024;
const KV_ICON_MAX_BYTES = 96 * 1024;
const KV_ICON_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 天
const KV_ICON_PREFIX = "icon:v1:";
const CACHE_CONTROL_OK = "public, max-age=604800, stale-while-revalidate=2592000";
const CACHE_CONTROL_MISS = "public, max-age=1800";

const MULTI_PART_TLDS = new Set([
  "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn", "ac.cn",
  "co.uk", "org.uk", "ac.uk", "gov.uk",
  "co.jp", "ne.jp", "or.jp", "ac.jp",
  "com.hk", "edu.hk", "org.hk", "com.tw", "edu.tw", "org.tw",
  "com.au", "edu.au", "com.sg", "com.br", "edu.kg"
]);

function isPrivateOrInvalidHost(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || !host.includes(".")) return true;
  if (host === "localhost" || host.endsWith(".localhost") ||
      host.endsWith(".local") || host.endsWith(".lan") ||
      host.endsWith(".internal") || host.endsWith(".home")) return true;
  if (host.includes(":")) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return true;
  if (!/^[a-z0-9.-]+$/i.test(host)) return true;
  return false;
}

function getApexDomain(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/^\.+|\.+$/g, "");
  const parts = host.split(".").filter(Boolean);
  if (parts.length <= 2) return host;
  const lastTwo = parts.slice(-2).join(".");
  if (MULTI_PART_TLDS.has(lastTwo)) {
    return parts.length > 3 ? parts.slice(-3).join(".") : host;
  }
  return lastTwo;
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = WAVE_TIMEOUT_MS) {
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : 0;
  try {
    return await fetch(url, Object.assign({
      redirect: "follow",
      signal: controller ? controller.signal : undefined,
      headers: {
        "user-agent": "Mozilla/5.0 (compatible; MyNavIconBot/1.0; +https://github.com/augustlies/mynav)",
        accept: options.accept || "*/*",
      },
    }, options));
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function parseAttr(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = re.exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3] ?? "").trim() : "";
}

function scoreIconCandidate(rel, type, sizes, href) {
  let score = 0;
  const relLower = rel.toLowerCase();
  const typeLower = type.toLowerCase();
  const hrefLower = href.toLowerCase();

  if (typeLower.includes("svg") || /\.svg(?:[?#]|$)/i.test(hrefLower)) score += 95;
  else if (relLower.includes("apple-touch-icon")) score += 85;
  else if (relLower.includes("icon")) score += 70;
  else if (relLower.includes("mask-icon")) score += 50;

  if (typeLower.includes("png") || /\.png(?:[?#]|$)/i.test(hrefLower)) score += 15;
  else if (typeLower.includes("webp") || /\.webp(?:[?#]|$)/i.test(hrefLower)) score += 12;

  const sizeMatch = /(\d+)\s*x\s*(\d+)/i.exec(sizes);
  if (sizeMatch) {
    const dim = Math.max(Number(sizeMatch[1]) || 0, Number(sizeMatch[2]) || 0);
    if (dim >= 120 && dim <= 512) score += 25;
    else if (dim >= 48) score += 18;
    else if (dim >= 32) score += 10;
    else if (dim > 0 && dim <= 16) score -= 10;
  }
  if (/any/i.test(sizes)) score += 20;

  return score;
}

function extractIconsFromHtml(html, baseUrl) {
  if (!html || typeof html !== "string") return [];
  const candidates = [];
  const seen = new Set();
  const linkRe = /<link\b[^>]*>/gi;
  let match;
  while ((match = linkRe.exec(html)) !== null) {
    const tag = match[0];
    const rel = parseAttr(tag, "rel");
    if (!rel || !/\b(icon|apple-touch-icon|apple-touch-icon-precomposed|shortcut|mask-icon)\b/i.test(rel)) {
      continue;
    }
    const href = parseAttr(tag, "href");
    if (!href || href.startsWith("data:")) continue;
    let resolved;
    try {
      resolved = new URL(href, baseUrl).href;
    } catch (e) {
      continue;
    }
    if (!/^https?:\/\//i.test(resolved)) continue;
    try {
      if (isPrivateOrInvalidHost(new URL(resolved).hostname)) continue;
    } catch (e) {
      continue;
    }
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const type = parseAttr(tag, "type");
    const sizes = parseAttr(tag, "sizes");
    candidates.push({
      url: resolved,
      score: scoreIconCandidate(rel, type, sizes, resolved),
    });
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates.map((c) => c.url).slice(0, 4);
}

async function readHtmlPrefix(response) {
  if (!response || !response.ok) return "";
  const ct = (response.headers.get("content-type") || "").toLowerCase();
  if (ct && !ct.includes("html") && !ct.includes("xhtml") && !ct.includes("xml")) return "";
  if (!response.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    return text.slice(0, HTML_MAX_BYTES);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let out = "";
  let total = 0;
  try {
    while (total < HTML_MAX_BYTES) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      total += value.byteLength;
      out += decoder.decode(value, { stream: true });
      if (/<\/head>/i.test(out)) break;
    }
  } finally {
    try { reader.cancel(); } catch (e) {}
  }
  return out;
}

function sniffImageContentType(bytes, declaredType, url) {
  const lower = String(declaredType || "").toLowerCase().split(";")[0].trim();
  if (bytes.length >= 4) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return "image/gif";
    if (bytes[0] === 0x00 && bytes[1] === 0x00 && (bytes[2] === 0x01 || bytes[2] === 0x02) && bytes[3] === 0x00) {
      return "image/x-icon";
    }
    if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57 && bytes[9] === 0x45) {
      return "image/webp";
    }
  }
  const headText = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 256)).trimStart();
  if (headText.startsWith("<svg") || (headText.startsWith("<?xml") && /<svg[\s>]/i.test(headText))) {
    return "image/svg+xml";
  }
  if (lower.startsWith("image/")) return lower;
  if (/\.ico(?:[?#]|$)/i.test(url) && bytes.length > 64) return "image/x-icon";
  return "";
}

function readPngWidth(bytes) {
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return (bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19];
  }
  return 0;
}

async function fetchValidIcon(url, options = {}) {
  try {
    const res = await fetchWithTimeout(url, {
      accept: "image/avif,image/webp,image/png,image/svg+xml,image/x-icon,image/*;q=0.8,*/*;q=0.5",
    }, options.timeoutMs || WAVE_TIMEOUT_MS);
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    if (!buf || buf.byteLength < 64 || buf.byteLength > ICON_MAX_BYTES) return null;
    const bytes = new Uint8Array(buf);
    const contentType = sniffImageContentType(bytes, res.headers.get("content-type"), url);
    if (!contentType) return null;
    if (options.rejectTinyPng && contentType === "image/png") {
      const w = readPngWidth(bytes);
      if (w > 0 && w <= 16) return null;
    }
    return { bytes, contentType };
  } catch (e) {
    return null;
  }
}

async function fetchFirstHtmlIcon(pageUrl) {
  try {
    const res = await fetchWithTimeout(pageUrl, {
      accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
    }, WAVE_TIMEOUT_MS);
    if (!res.ok) return null;
    const finalUrl = res.url || pageUrl;
    const html = await readHtmlPrefix(res);
    const candidates = extractIconsFromHtml(html, finalUrl);
    if (!candidates.length) return null;
    // 并行拉取前 2 个最高分候选图标，按优先级择优
    const results = await Promise.all(candidates.slice(0, 2).map((u) => fetchValidIcon(u, { timeoutMs: 1800 })));
    return results.find(Boolean) || null;
  } catch (e) {
    return null;
  }
}

async function resolveBestIcon(targetUrl) {
  const parsed = new URL(targetUrl);
  const host = parsed.hostname.toLowerCase();
  const apex = getApexDomain(host);
  const origin = parsed.origin;
  const apexOrigin = "https://" + apex;
  const hasApex = Boolean(apex && apex !== host);

  // Wave 1（全并发竞速，总耗时约等于单次最慢 2.2s，而非旧版串行 15s）
  const wave1Tasks = [
    fetchFirstHtmlIcon(targetUrl),
    fetchValidIcon(origin + "/favicon.ico", { timeoutMs: 1800 }),
    hasApex ? fetchValidIcon(apexOrigin + "/favicon.ico", { timeoutMs: 1800 }) : Promise.resolve(null),
    fetchValidIcon(`https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=128`, {
      timeoutMs: 2000,
      rejectTinyPng: true,
    }),
  ];
  const wave1 = await Promise.all(wave1Tasks);
  // 按优先级择优：HTML 高清图标 > 同域 favicon > 根域 favicon > Google 高清源
  for (const hit of wave1) {
    if (hit) return hit;
  }

  // Wave 2（仅 Wave 1 全灭时并行兜底：根域名 HTML + 根域名 Google S2 + DuckDuckGo）
  const wave2Tasks = [
    hasApex ? fetchFirstHtmlIcon(apexOrigin + "/") : Promise.resolve(null),
    hasApex ? fetchValidIcon(`https://www.google.com/s2/favicons?domain=${encodeURIComponent(apex)}&sz=128`, {
      timeoutMs: 2000,
      rejectTinyPng: true,
    }) : Promise.resolve(null),
    fetchValidIcon(`https://icons.duckduckgo.com/ip3/${encodeURIComponent(host)}.ico`, { timeoutMs: 2000 }),
    hasApex ? fetchValidIcon(`https://icons.duckduckgo.com/ip3/${encodeURIComponent(apex)}.ico`, { timeoutMs: 2000 }) : Promise.resolve(null),
  ];
  const wave2 = await Promise.all(wave2Tasks);
  for (const hit of wave2) {
    if (hit) return hit;
  }

  return null;
}

async function readKvIcon(kv, host) {
  if (!kv || typeof kv.get !== "function") return null;
  try {
    const raw = await kv.get(KV_ICON_PREFIX + host);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.b64 !== "string" || typeof parsed.ct !== "string") return null;
    return { bytes: base64ToBytes(parsed.b64), contentType: parsed.ct };
  } catch (e) {
    return null;
  }
}

async function writeKvIcon(kv, host, icon) {
  if (!kv || typeof kv.put !== "function" || !icon || !icon.bytes) return;
  if (icon.bytes.byteLength > KV_ICON_MAX_BYTES) return;
  try {
    await kv.put(
      KV_ICON_PREFIX + host,
      JSON.stringify({ ct: icon.contentType, b64: bytesToBase64(icon.bytes) }),
      { expirationTtl: KV_ICON_TTL_SECONDS }
    );
  } catch (e) {}
}

export async function onRequestGet(context) {
  const reqUrl = new URL(context.request.url);
  const rawTarget = (reqUrl.searchParams.get("url") || "").trim();
  if (!rawTarget || !/^https?:\/\/[^\s"'<>]+$/i.test(rawTarget)) {
    return new Response("Invalid url", { status: 400 });
  }

  let parsed;
  try {
    parsed = new URL(rawTarget);
  } catch (e) {
    return new Response("Invalid url", { status: 400 });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return new Response("Invalid protocol", { status: 400 });
  }
  if (isPrivateOrInvalidHost(parsed.hostname)) {
    return new Response("Blocked host", { status: 400 });
  }

  const host = parsed.hostname.toLowerCase();
  const kv = context.env && context.env.MYNAV_KV;
  const cache = typeof caches !== "undefined" && caches.default ? caches.default : null;
  const cacheKey = new Request(reqUrl.origin + "/api/icon?h=" + encodeURIComponent(host));

  // L1：Cloudflare 边缘节点缓存
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }

  // L2：MYNAV_KV 全球持久缓存（跨节点、跨设备 <20ms 秒回）
  const kvHit = await readKvIcon(kv, host);
  if (kvHit) {
    const res = new Response(kvHit.bytes, {
      status: 200,
      headers: {
        "content-type": kvHit.contentType,
        "cache-control": CACHE_CONTROL_OK,
        "x-content-type-options": "nosniff",
      },
    });
    if (cache && typeof context.waitUntil === "function") {
      context.waitUntil(cache.put(cacheKey, res.clone()).catch(() => null));
    }
    return res;
  }

  // L3：两波并发竞速解析
  const icon = await resolveBestIcon(parsed.href);
  if (!icon) {
    const miss = new Response("Icon not found", {
      status: 404,
      headers: { "cache-control": CACHE_CONTROL_MISS },
    });
    if (cache && typeof context.waitUntil === "function") {
      context.waitUntil(cache.put(cacheKey, miss.clone()).catch(() => null));
    }
    return miss;
  }

  const response = new Response(icon.bytes, {
    status: 200,
    headers: {
      "content-type": icon.contentType,
      "cache-control": CACHE_CONTROL_OK,
      "x-content-type-options": "nosniff",
    },
  });
  const persist = Promise.all([
    cache ? cache.put(cacheKey, response.clone()).catch(() => null) : null,
    writeKvIcon(kv, host, icon),
  ]);
  if (typeof context.waitUntil === "function") {
    context.waitUntil(persist);
  } else {
    await persist;
  }
  return response;
}

export const __test__ = {
  isPrivateOrInvalidHost,
  getApexDomain,
  extractIconsFromHtml,
  scoreIconCandidate,
  sniffImageContentType,
  readPngWidth,
  resolveBestIcon,
};
