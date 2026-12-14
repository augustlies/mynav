/**
 * Cloudflare Pages Function: /api/icon —— 智能站点图标解析与边缘代理
 *
 * GET /api/icon?url=<https://...>
 *
 * 解析策略（按优先级与清晰度智能择优）：
 * 1. 安全校验：仅允许公网 http/https 域名，严禁内网/IP/非标协议（防 SSRF）。
 * 2. 真实网页解析：抓取目标页（失败或无果时回退根域名）HTML 前 48KB，
 *    提取 <link rel="apple-touch-icon|icon|shortcut icon|mask-icon">，按格式与尺寸打分择优。
 * 3. 根路径探测：尝试 <origin>/favicon.ico 及根域名 <apex>/favicon.ico。
 * 4. 第三方兜底：向 Google S2 (sz=128) 与 DuckDuckGo 请求（剔除过小/默认占位图）。
 * 5. 彻底找不到真实图标时返回 404（绝不返回灰色占位图），由前端优雅降级为衬线首字印章。
 *
 * 缓存：Cloudflare Edge Cache + 浏览器 7 天强缓存（stale-while-revalidate 30 天）。
 */

const FETCH_TIMEOUT_MS = 3800;
const HTML_MAX_BYTES = 48 * 1024;
const ICON_MAX_BYTES = 512 * 1024;
const CACHE_CONTROL_OK = "public, max-age=604800, stale-while-revalidate=2592000";
const CACHE_CONTROL_MISS = "public, max-age=3600";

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
  if (host.includes(":")) return true; // 禁止 IPv6 字面量
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return true; // 禁止 IPv4 字面量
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

async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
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
  return candidates.map((c) => c.url).slice(0, 6);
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
    // PNG
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
    // JPEG
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    // GIF
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return "image/gif";
    // ICO / CUR
    if (bytes[0] === 0x00 && bytes[1] === 0x00 && (bytes[2] === 0x01 || bytes[2] === 0x02) && bytes[3] === 0x00) {
      return "image/x-icon";
    }
    // WEBP (RIFF....WEBP)
    if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57 && bytes[9] === 0x45) {
      return "image/webp";
    }
  }
  // SVG 文本探测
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
    }, options.timeoutMs || 3000);
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    if (!buf || buf.byteLength < 64 || buf.byteLength > ICON_MAX_BYTES) return null;
    const bytes = new Uint8Array(buf);
    const contentType = sniffImageContentType(bytes, res.headers.get("content-type"), url);
    if (!contentType) return null;
    // 过滤 Google S2 找不到图标时返回的 16x16 默认灰色地球占位图
    if (options.rejectTinyPng && contentType === "image/png") {
      const w = readPngWidth(bytes);
      if (w > 0 && w <= 16) return null;
    }
    return { bytes, contentType };
  } catch (e) {
    return null;
  }
}

async function discoverFromPage(pageUrl) {
  try {
    const res = await fetchWithTimeout(pageUrl, { accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5" });
    if (!res.ok) return [];
    const finalUrl = res.url || pageUrl;
    const html = await readHtmlPrefix(res);
    return extractIconsFromHtml(html, finalUrl);
  } catch (e) {
    return [];
  }
}

async function resolveBestIcon(targetUrl) {
  const parsed = new URL(targetUrl);
  const host = parsed.hostname.toLowerCase();
  const apex = getApexDomain(host);
  const origin = parsed.origin;
  const apexOrigin = "https://" + apex;

  // 阶段 1：解析目标页 HTML 中的 <link rel="icon"> / apple-touch-icon
  const htmlCandidates = await discoverFromPage(targetUrl);
  for (const candidateUrl of htmlCandidates) {
    const icon = await fetchValidIcon(candidateUrl);
    if (icon) return icon;
  }

  // 阶段 2：若目标页不是首页，再试一次站点根路径 favicon.ico
  const directIco = await fetchValidIcon(origin + "/favicon.ico", { timeoutMs: 2200 });
  if (directIco) return directIco;

  // 阶段 3：如果是子域名（如 billing.raksmart.com / admin.mistral.ai），回退到根域名解析 HTML 与 favicon.ico
  if (apex && apex !== host) {
    const apexCandidates = await discoverFromPage(apexOrigin + "/");
    for (const candidateUrl of apexCandidates) {
      const icon = await fetchValidIcon(candidateUrl);
      if (icon) return icon;
    }
    const apexIco = await fetchValidIcon(apexOrigin + "/favicon.ico", { timeoutMs: 2200 });
    if (apexIco) return apexIco;
  }

  // 阶段 4：第三方聚合源兜底（优先查高分辨率，拒绝 Google 16px 默认地球图）
  const hostsToTry = apex && apex !== host ? [host, apex] : [host];
  for (const h of hostsToTry) {
    const encoded = encodeURIComponent(h);
    const google = await fetchValidIcon(`https://www.google.com/s2/favicons?domain=${encoded}&sz=128`, {
      timeoutMs: 2500,
      rejectTinyPng: true,
    });
    if (google) return google;

    const ddg = await fetchValidIcon(`https://icons.duckduckgo.com/ip3/${encoded}.ico`, {
      timeoutMs: 2500,
    });
    if (ddg) return ddg;
  }

  return null;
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

  // Cloudflare Edge Cache 命中直接秒回
  const cache = typeof caches !== "undefined" && caches.default ? caches.default : null;
  const cacheKey = new Request(reqUrl.origin + "/api/icon?h=" + encodeURIComponent(parsed.hostname.toLowerCase()));
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }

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
  if (cache && typeof context.waitUntil === "function") {
    context.waitUntil(cache.put(cacheKey, response.clone()).catch(() => null));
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
