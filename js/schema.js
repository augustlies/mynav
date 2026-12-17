/**
 * Module: Bookmark Item Schema v2 normalization (js/schema.js)
 * Adds 2.0 fields without mutating the source data or dropping legacy fields.
 */

(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.NavSchema = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const VALID_STATUS = new Set(["catalogued", "uncatalogued"]);
  const VALID_VISIBILITY = new Set(["public", "shadow"]);

  function formatCallNumber(index) {
    return String(Math.max(0, Number(index) || 0) + 1).padStart(2, "0");
  }

  function normalizeSubLinks(subLinks) {
    if (!Array.isArray(subLinks)) return [];
    return subLinks
      .slice(0, 4)
      .map(function (link) {
        if (!link || typeof link !== "object") return null;
        const url = typeof link.url === "string" ? link.url.trim() : "";
        if (!/^https?:\/\//i.test(url)) return null;
        return {
          label: String(link.label || "子路由").trim().slice(0, 24),
          url: url
        };
      })
      .filter(Boolean);
  }

  function normalizeItemSchema(item, index) {
    if (!item || typeof item !== "object") return null;

    const normalized = Object.assign({}, item);
    normalized.tags = Array.isArray(item.tags)
      ? item.tags.map(function (tag) { return String(tag).trim(); }).filter(Boolean)
      : [];
    normalized.title = item.title || item.name || item.id || "未命名馆藏";
    normalized.desc = item.desc || item.description || "";
    normalized.description = item.description || item.desc || "";
    normalized.status = VALID_STATUS.has(item.status) ? item.status : "catalogued";
    normalized.whySaved = typeof item.whySaved === "string" ? item.whySaved : "";
    // Batch 3：只读这一条批注，不再为每张卡片深拷贝整本 MYNAV_LEDGER_V2（首屏省下约 60ms@4×CPU）。
    const navLedger = typeof window !== "undefined" ? window.NavLedger : null;
    let ledgerNotes;
    if (navLedger && typeof navLedger.getMarginalia === "function") {
      ledgerNotes = navLedger.getMarginalia(item.id) || undefined;
    } else if (navLedger && typeof navLedger.getAll === "function") {
      const ledger = navLedger.getAll();
      ledgerNotes = ledger && ledger.marginalia && ledger.marginalia[item.id];
    }
    normalized.notes = typeof ledgerNotes === "string"
      ? ledgerNotes
      : (typeof item.notes === "string" ? item.notes : "");
    normalized.subLinks = normalizeSubLinks(item.subLinks);
    normalized.visibility = VALID_VISIBILITY.has(item.visibility) ? item.visibility : "public";
    normalized.snapshotUrl = typeof item.snapshotUrl === "string" ? item.snapshotUrl : "";
    normalized.telemetry = item.telemetry && typeof item.telemetry === "object" ? item.telemetry : null;
    normalized.createdAt = Number.isFinite(item.createdAt) ? item.createdAt : 0;
    normalized.firstSeenAt = Number.isFinite(item.firstSeenAt) ? item.firstSeenAt : 0;
    normalized.callNumber = /^\d{2,3}$/.test(String(item.callNumber || ""))
      ? String(item.callNumber)
      : formatCallNumber(index);
    normalized.number = Number.isFinite(item.number) ? item.number : index + 1;

    return normalized;
  }

  function normalizeItems(items) {
    if (!Array.isArray(items)) return [];
    return items.map(normalizeItemSchema).filter(Boolean);
  }

  // ---------------------------------------------------------------------------
  // Icon resolution
  // ---------------------------------------------------------------------------
  // Static catalogues carry checked-in PNGs. Entries added at runtime may only
  // have a URL, so resolve them through privacy-safe, image-only providers.
  const LOCAL_ICON_IDS = new Set([
    "ai-chatgpt", "ai-claude", "ai-deepseek-platform", "ai-deepseek", "ai-gemini",
    "ai-hark", "ai-muse", "dev-caniuse", "dev-cloudflare", "dev-github", "dev-mdn",
    "dev-stackoverflow", "dev-vercel", "learn-bilibili", "learn-cnki",
    "learn-ecut-ehall", "learn-ecut", "learn-juejin", "learn-runoob", "learn-sspai",
    "tool-cobalt", "tool-icon-icons", "tool-notion", "tool-processon", "tool-tinypng",
    "tool-yuque", "dev-qinglong", "dev-gcp-console", "dev-dujing", "dev-termius",
    "learn-youtube", "learn-scholar", "learn-ecut-atrust", "social-telegram",
    "mail-gmail", "mail-163", "social-discord", "social-x"
  ]);
  const PROBE_STEP_ATTR = "data-icon-probe-step";

  function hostnameOf(url) {
    try {
      return String(new URL(String(url || "").trim()).hostname || "").toLowerCase();
    } catch (error) {
      return "";
    }
  }

  function isPrivateOrIpHost(hostname) {
    const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
    if (!host) return true;
    if (host === "localhost" || host.endsWith(".localhost") ||
        host.endsWith(".local") || host.endsWith(".lan") ||
        host.endsWith(".internal") || host.endsWith(".home")) return true;
    if (host.includes(":")) return true;
    const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!ipv4) return false;
    const octets = ipv4.slice(1).map(Number);
    if (octets.some((part) => part < 0 || part > 255)) return true;
    // Any literal IPv4 address is a self-hosted service, never a brand we can
    // look up safely. Public addresses like the 203.0.113.10 probe must not
    // leak to favicon providers either.
    return true;
  }

  const MULTI_PART_TLDS = new Set([
    "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn", "ac.cn",
    "co.uk", "org.uk", "ac.uk", "gov.uk",
    "co.jp", "ne.jp", "or.jp", "ac.jp",
    "com.hk", "edu.hk", "org.hk", "com.tw", "edu.tw", "org.tw",
    "com.au", "edu.au", "com.sg", "com.br", "edu.kg"
  ]);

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

  function isHttpOrigin() {
    return typeof window !== "undefined" &&
      window.location &&
      (window.location.protocol === "http:" || window.location.protocol === "https:");
  }

  function buildMonogramDataUri(titleOrDomain) {
    const raw = String(titleOrDomain || "").trim().replace(/^https?:\/\//i, "");
    const ch = Array.from(raw.replace(/^www\./i, "")).find((character) => /[\p{L}\p{N}]/u.test(character)) || "✦";
    const safe = String(ch).toUpperCase()
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">' +
      '<rect width="64" height="64" rx="14" fill="#8C5A32" fill-opacity="0.12"/>' +
      '<rect x="2" y="2" width="60" height="60" rx="12" fill="none" stroke="#8C5A32" stroke-opacity="0.28" stroke-width="1.5"/>' +
      '<text x="50%" y="53%" dominant-baseline="middle" text-anchor="middle" ' +
      'font-family="Songti SC, Noto Serif SC, Georgia, serif" font-size="30" ' +
      'font-weight="700" fill="#8C5A32">' + safe + '</text></svg>';
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  }

  function safeImageSource(value) {
    const text = String(value || "").trim();
    if (!text) return "";
    if (/^icons\/[a-z0-9._/-]+\.(?:png|ico|svg)$/i.test(text)) return text;
    if (/^\/api\/icon\?url=/i.test(text)) return text;
    if (/^https?:\/\/[^\s"'<>]+$/i.test(text)) return text;
    if (/^data:image\/svg\+xml(?:;charset=utf-8)?,/i.test(text)) return text;
    return "";
  }

  // 智能图标解析链：
  // 1. 同域 Cloudflare 边缘解析 /api/icon?url=...（解析真实 HTML <link>、自动回退根域名、过滤假图、国内直连）
  // 2. 纯静态或边缘不可用时降级：Google S2 (sz=128，自动拦截 16px 默认地球图) → 根域名 Google S2 → DDG
  //    （已彻底移除会返回 HTTP 200 灰色 > 占位图的 icon.horse）
  function iconProviders(hostname, rawUrl) {
    const list = [];
    const host = String(hostname || "").toLowerCase();
    const apex = getApexDomain(host);
    if (isHttpOrigin() && rawUrl && /^https?:\/\//i.test(rawUrl)) {
      try {
        const u = new URL(rawUrl);
        list.push(`/api/icon?url=${encodeURIComponent(u.origin + u.pathname)}`);
      } catch (e) {
        list.push(`/api/icon?url=${encodeURIComponent("https://" + host + "/")}`);
      }
    }
    const domain = encodeURIComponent(host);
    list.push(`https://www.google.com/s2/favicons?domain=${domain}&sz=128`);
    if (apex && apex !== host) {
      list.push(`https://www.google.com/s2/favicons?domain=${encodeURIComponent(apex)}&sz=128`);
    }
    list.push(`https://icons.duckduckgo.com/ip3/${domain}.ico`);
    if (apex && apex !== host) {
      list.push(`https://icons.duckduckgo.com/ip3/${encodeURIComponent(apex)}.ico`);
    }
    return list;
  }

  function resolveIcon(site, fallbackText) {
    const item = site || {};
    const id = String(item.id || "").trim();
    const explicit = safeImageSource(item.favicon || "");
    const local = safeImageSource(item.iconPath || "");
    if (local) return local;
    if (/^icons\//i.test(explicit)) return explicit;
    if (id && LOCAL_ICON_IDS.has(id)) return `icons/${encodeURIComponent(id)}.png`;
    if (explicit) return explicit;
    const rawUrl = String(item.url || item.href || "").trim();
    const hostname = hostnameOf(rawUrl);
    if (!hostname || isPrivateOrIpHost(hostname)) {
      return buildMonogramDataUri(fallbackText || item.name || item.title || hostname);
    }
    return iconProviders(hostname, rawUrl)[0];
  }

  function iconAttributes(site, fallbackText) {
    const item = site || {};
    const src = resolveIcon(item, fallbackText);
    if (!src) return "";
    const rawUrl = String(item.url || item.href || "").trim();
    const hostname = hostnameOf(rawUrl);
    const explicit = safeImageSource(item.favicon || "");
    const providers = hostname && !isPrivateOrIpHost(hostname) ? iconProviders(hostname, rawUrl) : [];
    const fallbacks = providers.filter((url) => url !== src).slice(0, 3);
    const monogram = buildMonogramDataUri(fallbackText || item.name || item.title || hostname || idOf(item));
    const attrs = [
      `src="${escapeAttribute(src)}"`,
      `data-icon-fallback="${escapeAttribute(monogram)}"`,
      `data-icon-probe-step="0"`
    ];
    if (explicit && /^https?:\/\//i.test(explicit) && src === explicit) {
      attrs.push(`data-icon-explicit="1"`);
    }
    attrs.push(`data-fallback-1="${escapeAttribute(fallbacks[0] || monogram)}"`);
    attrs.push(`data-fallback-2="${escapeAttribute(fallbacks[1] || monogram)}"`);
    if (fallbacks[2]) {
      attrs.push(`data-fallback-3="${escapeAttribute(fallbacks[2])}"`);
    }
    return attrs.join(" ");
  }

  function idOf(site) {
    return String((site && site.id) || "").trim();
  }

  function escapeAttribute(value) {
    return String(value === undefined || value === null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }

  function iconFallbackChain(image) {
    if (!image) return [];
    return [
      image.getAttribute("data-fallback-1") || "",
      image.getAttribute("data-fallback-2") || "",
      image.getAttribute("data-fallback-3") || "",
      image.getAttribute("data-icon-fallback") || ""
    ].filter(Boolean);
  }

  function isLikelyGenericPlaceholder(image) {
    if (!image) return false;
    const src = String(image.currentSrc || image.getAttribute("src") || "");
    // Google S2 请求 sz=128 但返回 <=16px 时，几乎一定是默认灰色地球占位图
    if (src.includes("google.com/s2/favicons") && image.naturalWidth > 0 && image.naturalWidth <= 16 && image.naturalHeight <= 16) {
      return true;
    }
    return false;
  }

  function handleIconError(image) {
    if (!image || image.dataset.iconFallbackLocked === "true") return false;
    const chain = iconFallbackChain(image);
    const step = Math.max(0, Number(image.getAttribute(PROBE_STEP_ATTR) || 0));
    let next = step;
    while (next < chain.length) {
      const candidate = chain[next];
      if (candidate && candidate !== image.getAttribute("src")) {
        image.setAttribute(PROBE_STEP_ATTR, String(next + 1));
        // The last rung is the in-memory SVG. Lock immediately so even a
        // pathological data-URI failure can never re-enter the handler.
        if (/^data:image\//i.test(candidate)) image.dataset.iconFallbackLocked = "true";
        image.src = candidate;
        return true;
      }
      next += 1;
    }
    image.setAttribute(PROBE_STEP_ATTR, String(chain.length));
    image.dataset.iconFallbackLocked = "true";
    image.onerror = null;
    return false;
  }

  const ICON_TONE_CACHE = new Map();
  let toneCanvas = null;
  let toneCtx = null;

  function analyzeIconPixels(data, width, height) {
    if (!data || !width || !height) return "normal";
    const alphaAt = (x, y) => data[(y * width + x) * 4 + 3] || 0;
    const cornerAlphas = [
      alphaAt(0, 0),
      alphaAt(width - 1, 0),
      alphaAt(0, height - 1),
      alphaAt(width - 1, height - 1)
    ];
    // 四角全部不透明 → 自带实色背景块（如 OpenKodo / Tavily / Exa），不反色
    const opaqueCorners = cornerAlphas.filter((a) => a >= 200).length;
    if (opaqueCorners === 4) return "normal";

    let visibleCount = 0;
    let lumaSum = 0;
    let chromaSum = 0;
    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3];
      if (a < 40) continue;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      lumaSum += 0.299 * r + 0.587 * g + 0.114 * b;
      chromaSum += Math.max(r, g, b) - Math.min(r, g, b);
      visibleCount += 1;
    }
    if (visibleCount === 0) return "normal";
    const avgLuma = lumaSum / visibleCount;
    const avgChroma = chromaSum / visibleCount;
    // 透明底 + 低亮度 + 低饱和度 → 纯暗色单色图标（如 DeepSeek / GitHub / Vercel / X / Token Harbor）
    if (avgLuma < 85 && avgChroma < 42) return "dark-mono";
    return "normal";
  }

  function applyIconTone(image, tone) {
    if (!image) return;
    image.dataset.iconTone = tone;
    const emblem = image.closest ? image.closest(".card-emblem") : image.parentNode;
    if (emblem && emblem.setAttribute) {
      emblem.setAttribute("data-icon-tone", tone);
    }
  }

  function classifyIconTone(image) {
    if (!image || !image.naturalWidth || !image.naturalHeight) return "normal";
    const src = String(image.currentSrc || image.getAttribute("src") || "");
    if (!src || /^data:image\/svg\+xml/i.test(src)) {
      applyIconTone(image, "normal");
      return "normal";
    }
    if (ICON_TONE_CACHE.has(src)) {
      const cached = ICON_TONE_CACHE.get(src);
      applyIconTone(image, cached);
      return cached;
    }
    if (typeof document === "undefined" || typeof document.createElement !== "function") {
      return "normal";
    }
    try {
      if (!toneCanvas) {
        toneCanvas = document.createElement("canvas");
        toneCanvas.width = 24;
        toneCanvas.height = 24;
        toneCtx = toneCanvas.getContext("2d", { willReadFrequently: true });
      }
      if (!toneCtx) return "normal";
      toneCtx.clearRect(0, 0, 24, 24);
      toneCtx.drawImage(image, 0, 0, 24, 24);
      const pixels = toneCtx.getImageData(0, 0, 24, 24).data;
      const tone = analyzeIconPixels(pixels, 24, 24);
      ICON_TONE_CACHE.set(src, tone);
      applyIconTone(image, tone);
      return tone;
    } catch (e) {
      // 跨域未带 CORS 的外链图标安全回落，不报错
      ICON_TONE_CACHE.set(src, "normal");
      applyIconTone(image, "normal");
      return "normal";
    }
  }

  function bindIconFallbacks(root) {
    const scope = root && typeof root.querySelectorAll === "function" ? root : document;
    if (!scope.querySelectorAll) return 0;
    let count = 0;
    scope.querySelectorAll("img[data-icon-fallback]:not([data-icon-bound])").forEach((image) => {
      image.setAttribute("data-icon-bound", "1");
      image.addEventListener("error", function () { handleIconError(image); });
      image.addEventListener("load", function () {
        if (isLikelyGenericPlaceholder(image) && handleIconError(image)) return;
        if (image.naturalWidth > 0) {
          image.dataset.iconLoaded = "true";
          classifyIconTone(image);
        }
      });
      // 若图片在绑定前已加载失败 (complete && naturalWidth === 0) 或命中假占位图，立即推进降级
      if (image.complete) {
        if (image.naturalWidth === 0 || isLikelyGenericPlaceholder(image)) {
          handleIconError(image);
        } else {
          image.dataset.iconLoaded = "true";
          classifyIconTone(image);
        }
      }
      count += 1;
    });
    return count;
  }

  function waitForIcon(image, timeoutMs) {
    if (!image) return Promise.resolve({ event: "missing", complete: false, naturalWidth: 0 });
    const limit = Math.max(250, Number(timeoutMs) || 3000);
    if (image.complete) {
      return Promise.resolve({
        event: image.naturalWidth > 0 ? "complete" : "error",
        complete: true,
        naturalWidth: image.naturalWidth,
        naturalHeight: image.naturalHeight
      });
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const snapshot = function (eventName) {
        resolve({
          event: eventName,
          complete: image.complete,
          naturalWidth: image.naturalWidth,
          naturalHeight: image.naturalHeight
        });
      };
      const finish = function (eventName) {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        // Decode after the load event so naturalWidth is stable in Chromium.
        const done = function () {
          snapshot(eventName);
        };
        if (typeof image.decode === "function") {
          // decode() can hang for a lazy image that never entered the
          // viewport; bound it so callers always settle.
          const decodeTimer = setTimeout(done, limit);
          image.decode().then(function () {
            clearTimeout(decodeTimer);
            done();
          }).catch(function () {
            clearTimeout(decodeTimer);
            done();
          });
        } else {
          done();
        }
      };
      image.addEventListener("load", function () { finish("load"); }, { once: true });
      image.addEventListener("error", function () { finish("error"); }, { once: true });
      timer = setTimeout(function () { finish("timeout"); }, limit);
    });
  }

  return {
    formatCallNumber,
    normalizeItemSchema,
    normalizeItems,
    resolveIcon,
    iconAttributes,
    handleIconError,
    bindIconFallbacks,
    waitForIcon,
    isPrivateOrIpHost,
    buildMonogramDataUri,
    hostnameOf,
    analyzeIconPixels,
    classifyIconTone
  };
});
