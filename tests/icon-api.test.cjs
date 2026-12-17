"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const apiPromise = import(pathToFileURL(path.join(__dirname, "../functions/api/icon.js")).href);
const NavSchema = require(path.join(__dirname, "../js/schema.js"));

// 构造合法的最小 PNG 字节（自定义宽高）
function makePngBytes(width, height) {
  const bytes = new Uint8Array(80);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0); // PNG signature
  bytes.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8); // IHDR
  bytes[16] = (width >>> 24) & 0xff;
  bytes[17] = (width >>> 16) & 0xff;
  bytes[18] = (width >>> 8) & 0xff;
  bytes[19] = width & 0xff;
  bytes[20] = (height >>> 24) & 0xff;
  bytes[21] = (height >>> 16) & 0xff;
  bytes[22] = (height >>> 8) & 0xff;
  bytes[23] = height & 0xff;
  return bytes;
}

test("/api/icon blocks private hosts, literal IPs, and non-http URLs", async () => {
  const api = await apiPromise;
  const blocked = [
    "https://mynav.test/api/icon?url=http://localhost:3000",
    "https://mynav.test/api/icon?url=http://127.0.0.1/admin",
    "https://mynav.test/api/icon?url=http://192.168.1.1/",
    "https://mynav.test/api/icon?url=javascript:alert(1)",
    "https://mynav.test/api/icon?url=file:///etc/passwd",
  ];
  for (const reqUrl of blocked) {
    const res = await api.onRequestGet({ request: new Request(reqUrl) });
    assert.equal(res.status, 400, `Expected 400 for ${reqUrl}`);
  }
});

test("/api/icon extracts and ranks SVG / high-res apple-touch-icon above 16px ico", async () => {
  const api = await apiPromise;
  const html = `
    <html><head>
      <link rel="shortcut icon" href="/favicon.ico" sizes="16x16">
      <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
      <link rel="icon" type="image/svg+xml" href="/brand/logo.svg">
    </head></html>
  `;
  const icons = api.__test__.extractIconsFromHtml(html, "https://app.example.com/dashboard");
  assert.equal(icons[0], "https://app.example.com/apple-touch-icon.png");
  assert.equal(icons[1], "https://app.example.com/brand/logo.svg");
  assert.equal(icons[2], "https://app.example.com/favicon.ico");
});

test("/api/icon falls back from subdomain to apex domain HTML icon and rejects 16px Google globe", async () => {
  const api = await apiPromise;
  const originalFetch = global.fetch;
  const hdPng = makePngBytes(128, 128);
  const tinyPng = makePngBytes(16, 16);

  global.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith("https://billing.raksmart.com")) {
      return new Response("not found", { status: 404 });
    }
    if (u === "https://raksmart.com/") {
      return new Response('<head><link rel="apple-touch-icon" sizes="180x180" href="/assets/logo.png"></head>', {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (u === "https://raksmart.com/assets/logo.png") {
      return new Response(hdPng, { status: 200, headers: { "content-type": "image/png" } });
    }
    if (u.includes("google.com/s2/favicons")) {
      return new Response(tinyPng, { status: 200, headers: { "content-type": "image/png" } });
    }
    return new Response("miss", { status: 404 });
  };

  try {
    const res = await api.onRequestGet({
      request: new Request("https://mynav.test/api/icon?url=" + encodeURIComponent("https://billing.raksmart.com/clientarea.php")),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    const body = new Uint8Array(await res.arrayBuffer());
    assert.equal(api.__test__.readPngWidth(body), 128);
  } finally {
    global.fetch = originalFetch;
  }
});

test("NavSchema omits icon.horse, includes apex-domain fallback, and prefers /api/icon on http origins", () => {
  const prevWindow = global.window;
  global.window = { location: { protocol: "https:" } };
  try {
    const attrs = NavSchema.iconAttributes({
      id: "user-raksmart-test",
      name: "RAKsmart",
      url: "https://billing.raksmart.com/whmcs/clientarea.php",
    });
    assert.ok(attrs.includes('src="/api/icon?url='));
    assert.ok(!attrs.includes("icon.horse"));
    assert.ok(attrs.includes("domain=billing.raksmart.com"));
    assert.ok(attrs.includes("domain=raksmart.com"));
  } finally {
    global.window = prevWindow;
  }
});

test("/api/icon persists icon in MYNAV_KV and serves subsequent requests directly from KV", async () => {
  const api = await apiPromise;
  const kvStore = new Map();
  const kv = {
    async get(k) { return kvStore.has(k) ? kvStore.get(k) : null; },
    async put(k, v) { kvStore.set(k, String(v)); },
  };
  const originalFetch = global.fetch;
  const hdPng = makePngBytes(64, 64);
  let fetchCount = 0;

  global.fetch = async (url) => {
    fetchCount += 1;
    if (String(url) === "https://cached.example.org/favicon.ico") {
      return new Response(hdPng, { status: 200, headers: { "content-type": "image/png" } });
    }
    return new Response("miss", { status: 404 });
  };

  try {
    const req = () => new Request("https://mynav.test/api/icon?url=" + encodeURIComponent("https://cached.example.org/"));
    const first = await api.onRequestGet({ env: { MYNAV_KV: kv }, request: req() });
    assert.equal(first.status, 200);
    assert.ok(kvStore.has("icon:v1:cached.example.org"));

    const callsAfterFirst = fetchCount;
    const second = await api.onRequestGet({ env: { MYNAV_KV: kv }, request: req() });
    assert.equal(second.status, 200);
    assert.equal(fetchCount, callsAfterFirst, "Second request should be served from MYNAV_KV with zero upstream fetches");
  } finally {
    global.fetch = originalFetch;
  }
});

test("NavSchema.analyzeIconPixels classifies dark monochrome transparent logos as dark-mono and keeps solid/colorful icons normal", () => {
  const size = 4;
  // 1) 透明底 + 中间黑色像素 → dark-mono（如 DeepSeek / GitHub / Vercel）
  const darkMono = new Uint8ClampedArray(size * size * 4);
  const centerIdx = (1 * size + 1) * 4;
  darkMono[centerIdx] = 18;
  darkMono[centerIdx + 1] = 20;
  darkMono[centerIdx + 2] = 24;
  darkMono[centerIdx + 3] = 255;
  assert.equal(NavSchema.analyzeIconPixels(darkMono, size, size), "dark-mono");

  // 2) 四角全不透明的黑色实底图标 → normal（如 OpenKodo / Tavily，不反白成白方块）
  const solidDark = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < solidDark.length; i += 4) {
    solidDark[i] = 15; solidDark[i + 1] = 15; solidDark[i + 2] = 15; solidDark[i + 3] = 255;
  }
  assert.equal(NavSchema.analyzeIconPixels(solidDark, size, size), "normal");

  // 3) 透明底 + 高饱和彩色像素 → normal（如 Google AI Studio / Mistral）
  const colorful = new Uint8ClampedArray(size * size * 4);
  colorful[centerIdx] = 220;
  colorful[centerIdx + 1] = 90;
  colorful[centerIdx + 2] = 30;
  colorful[centerIdx + 3] = 255;
  assert.equal(NavSchema.analyzeIconPixels(colorful, size, size), "normal");
});
