"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

class MockKV {
  constructor() { this.values = new Map(); }
  async get(key) { return this.values.has(key) ? this.values.get(key) : null; }
  async put(key, value) { this.values.set(key, String(value)); }
}

function page(id, props) {
  return { id, last_edited_time: new Date(Date.now() + 1000).toISOString(), properties: props };
}

function rich(value) {
  return { rich_text: [{ plain_text: value }] };
}

function row(id, extra = {}) {
  return page("page-" + id, {
    "站点ID": rich(id),
    Name: { title: [{ plain_text: "卡片 " + id }] },
    "链接": { url: "https://example.com/" + id },
    "专栏": { relation: [{ id: "category-ai" }] },
    "介绍": rich("说明"),
    "图标": rich("AI"),
    "标签": rich("ai, 测试"),
    "状态": { select: { name: "活跃" } },
    ...extra
  });
}

function category(id, pageId = "category-" + id) {
  return page(pageId, {
    "专栏ID": rich(id),
    Name: { title: [{ plain_text: "分类 " + id }] },
    "代号": rich(id.toUpperCase()),
    "简介": rich("分类说明")
  });
}

function notionResponse(results) {
  return new Response(JSON.stringify({ results, has_more: false, next_cursor: null }), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

const apiPromise = import(pathToFileURL(path.join(__dirname, "../functions/api/cards.js")).href);

test("口令保护的发布跳过坏行、缓存有效行并保持版本号稳定", async () => {
  const api = await apiPromise;
  const kv = new MockKV();
  const results = [
    row("ai-good"),
    row("bad-url", { "链接": { url: "javascript:alert(1)" } }),
    row("bad-category", { "专栏": { relation: [{ id: "category-missing" }] } }),
    row("ai-good", { Name: { title: [{ plain_text: "重复" }] } })
  ];
  const original = global.fetch;
  global.fetch = async (url) => url.includes("e27ec9e3-4644-4a04-9999-ccdacff6dc57")
    ? notionResponse([category("ai")])
    : notionResponse(results);
  try {
    const res = await api.onRequestPost({
      env: {
        MYNAV_KV: kv,
        NOTION_TOKEN: "token",
        NOTION_DB_ID: "db",
        MYNAV_CARDS_REFRESH_TOKEN: "refresh-secret",
      },
      request: new Request("https://mynav.test/api/cards", {
        method: "POST",
        headers: { "x-mynav-refresh-token": "refresh-secret" },
      })
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.count, 1);
    assert.equal(body.skippedCount, 3);
    assert.equal(kv.values.size, 1);

    const cached = await kv.get("cards:v1:published");
    const published = JSON.parse(cached);
    assert.equal(published.version, body.version);
    assert.equal(published.sites[0].id, "ai-good");
  } finally {
    global.fetch = original;
  }
});


test("首次目录基线迁移按批次续跑，单次 Notion 请求不超过 50 个子请求", async () => {
  const api = await apiPromise;
  const kv = new MockKV();
  await kv.put("session:owner-session", JSON.stringify({ username: "sueexin", expiresAt: Date.now() + 60000 }));
  await kv.put("profile:v2:sueexin", JSON.stringify({
    updatedAt: 51,
    data: { overrides: { modified: {}, added: [], hidden: [], deleted: [], unhidden: [] } }
  }));
  const originalFetch = global.fetch;
  const originalTimeout = global.setTimeout;
  let requests = 0;
  let created = 0;
  global.setTimeout = (callback) => { callback(); return 0; };
  global.fetch = async (url, init = {}) => {
    requests += 1;
    if (url.includes("/data_sources/")) {
      return url.includes("e27ec9e3-4644-4a04-9999-ccdacff6dc57")
        ? notionResponse([category("ai", "category-ai")])
        : notionResponse([]);
    }
    if (url.endsWith("/pages") && init.method === "POST") {
      created += 1;
      return new Response(JSON.stringify({ id: "created-" + created }), { status: 200 });
    }
    if (url.includes("/pages/")) {
      return new Response(JSON.stringify({ id: url.split("/").pop() }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
  try {
    const response = await api.onRequestPost({
      env: { MYNAV_KV: kv, NOTION_TOKEN: "token" },
      request: new Request("https://mynav.test/api/cards", {
        method: "POST",
        headers: { authorization: "Bearer owner-session", "content-type": "application/json" },
        body: JSON.stringify({ profileUpdatedAt: 51 })
      })
    });
    assert.equal(response.status, 202);
    assert.equal((await response.json()).inProgress, true);
    assert.ok(requests <= 50);
    assert.equal(JSON.parse(kv.values.get("cards:v1:baseline-progress")).siteIndex, 20);
    assert.equal(kv.values.has("cards:v1:baseline-imported"), false);
  } finally {
    global.fetch = originalFetch;
    global.setTimeout = originalTimeout;
  }
});

test("公开 GET 在缓存为空时返回内置目录，不访问 Notion 或写入 KV", async () => {
  const api = await apiPromise;
  const kv = new MockKV();
  const original = global.fetch;
  let fetchCount = 0;
  global.fetch = async () => {
    fetchCount += 1;
    return notionResponse([row("should-not-publish")]);
  };
  try {
    const res = await api.onRequestGet({
      env: { MYNAV_KV: kv },
      request: new Request("https://mynav.test/api/cards"),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.match(body.version, /^catalogue-/);
    assert.ok(body.count > 0);
    assert.equal(fetchCount, 0);
    assert.equal(kv.values.size, 0);
  } finally {
    global.fetch = original;
  }
});

test("有缓存时 Notion 失败仍返回上一版", async () => {
  const api = await apiPromise;
  const kv = new MockKV();
  await kv.put("cards:v1:published", JSON.stringify({
    version: "v1-old", updatedAt: Date.now() + 1, fetchedAt: 1, count: 1, skipped: [], sites: [{ id: "old" }]
  }));
  const original = global.fetch;
  global.fetch = async () => new Response("boom", { status: 500 });
  try {
    const res = await api.onRequestGet({
      env: { MYNAV_KV: kv, NOTION_TOKEN: "token", NOTION_DB_ID: "db" },
      request: new Request("https://mynav.test/api/cards")
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).version, "v1-old");
  } finally {
    global.fetch = original;
  }
});

test("刷新口令保护，成功后才替换缓存；空数据不覆盖", async () => {
  const api = await apiPromise;
  const kv = new MockKV();
  await kv.put("cards:v1:published", JSON.stringify({
    version: "v1-old", updatedAt: 1, fetchedAt: 1, count: 1, skipped: [], sites: [{ id: "old" }]
  }));

  const env = { MYNAV_KV: kv, NOTION_TOKEN: "token", NOTION_DB_ID: "db", MYNAV_CARDS_REFRESH_TOKEN: "secret" };
  const request = (token) => new Request("https://mynav.test/api/cards", {
    method: "POST",
    headers: token ? { "x-mynav-refresh-token": token } : {}
  });

  const denied = await api.onRequestPost({ env, request: request("") });
  assert.equal(denied.status, 403);

  const original = global.fetch;
  global.fetch = async (url) => url.includes("e27ec9e3-4644-4a04-9999-ccdacff6dc57")
    ? notionResponse([category("ai")])
    : notionResponse([]);
  try {
    const empty = await api.onRequestPost({ env, request: request("secret") });
    assert.equal(empty.status, 422);
    assert.equal(JSON.parse(kv.values.get("cards:v1:published")).version, "v1-old");
  } finally {
    global.fetch = original;
  }

  global.fetch = async (url) => url.includes("e27ec9e3-4644-4a04-9999-ccdacff6dc57")
    ? notionResponse([category("ai")])
    : notionResponse([row("ai-new")]);
  try {
    const ok = await api.onRequestPost({ env, request: request("secret") });
    assert.equal(ok.status, 200);
    const published = JSON.parse(kv.values.get("cards:v1:published"));
    assert.equal(published.sites[0].id, "ai-new");
    assert.notEqual(published.version, "v1-old");
  } finally {
    global.fetch = original;
  }
});

test("GET 在目录缓存缺失时自动从 Notion 发布两个数据源", async () => {
  const api = await apiPromise;
  const kv = new MockKV();
  const original = global.fetch;
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url, headers: init.headers });
    return url.includes("e27ec9e3-4644-4a04-9999-ccdacff6dc57")
      ? notionResponse([category("ai")])
      : notionResponse([row("ai-live")]);
  };
  try {
    const res = await api.onRequestGet({
      env: { MYNAV_KV: kv, NOTION_TOKEN: "token" },
      request: new Request("https://mynav.test/api/cards")
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.sites[0].id, "ai-live");
    assert.equal(body.categories[0].id, "ai");
    assert.equal(calls.length, 2);
    assert.ok(calls.every((call) => call.url.includes("/v1/data_sources/")));
    assert.ok(calls.every((call) => call.headers["notion-version"] === "2025-09-03"));
  } finally {
    global.fetch = original;
  }
});

test("相同版本返回 unchanged，减少传输", async () => {
  const api = await apiPromise;
  const kv = new MockKV();
  await kv.put("cards:v1:published", JSON.stringify({
    version: "v1-same", updatedAt: Date.now() + 1, fetchedAt: Date.now() + 1, count: 1, skipped: [], sites: [{ id: "a" }]
  }));
  const res = await api.onRequestGet({
    env: { MYNAV_KV: kv },
    request: new Request("https://mynav.test/api/cards?v=v1-same")
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.unchanged, true);
  assert.equal(body.version, "v1-same");
});


test("馆主账号的目录覆写会写回 Notion 并刷新公开目录缓存", async () => {
  const api = await apiPromise;
  const kv = new MockKV();
  await kv.put("session:owner-session", JSON.stringify({ username: "sueexin", expiresAt: Date.now() + 60000 }));
  await kv.put("profile:v2:sueexin", JSON.stringify({
    updatedAt: 41,
    data: { overrides: { modified: { "ai-good": { name: "新名称" } }, added: [], hidden: [], deleted: [], unhidden: [] } }
  }));
  await kv.put("cards:v1:baseline-imported", "catalogue-v1");
  const original = global.fetch;
  const writes = [];
  global.fetch = async (url, init = {}) => {
    if (url.includes("/data_sources/")) {
      return url.includes("e27ec9e3-4644-4a04-9999-ccdacff6dc57")
        ? notionResponse([category("ai")])
        : notionResponse([row("ai-good")]);
    }
    if (url.includes("/pages/page-ai-good")) {
      writes.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ id: "page-ai-good" }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
  try {
    const response = await api.onRequestPost({
      env: { MYNAV_KV: kv, NOTION_TOKEN: "token" },
      request: new Request("https://mynav.test/api/cards", {
        method: "POST",
        headers: { authorization: "Bearer owner-session", "content-type": "application/json" },
        body: JSON.stringify({ profileUpdatedAt: 41 })
      })
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.clearOverrides, true);
    assert.ok(body.catalogue && Array.isArray(body.catalogue.sites));
    assert.equal(body.catalogue.sites[0].id, "ai-good");
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].body.properties.Name.title[0].text.content, "新名称");
    assert.ok(!("链接" in writes[0].body.properties));
    const published = JSON.parse(kv.values.get("cards:v1:published"));
    assert.equal(published.sites[0].id, "ai-good");
  } finally {
    global.fetch = original;
  }
});

test("GET 在缓存过期且支持 waitUntil 时立即返回旧缓存并后台刷新 KV，force=1 时同步刷新", async () => {
  const api = await apiPromise;
  const kv = new MockKV();
  await kv.put("cards:v1:published", JSON.stringify({
    version: "v1-stale", updatedAt: Date.now() + 1000, fetchedAt: 1, count: 1, skipped: [], sites: [{ id: "stale" }]
  }));
  const original = global.fetch;
  global.fetch = async (url) => url.includes("e27ec9e3-4644-4a04-9999-ccdacff6dc57")
    ? notionResponse([category("ai")])
    : notionResponse([row("ai-fresh")]);
  try {
    const bgTasks = [];
    const swrRes = await api.onRequestGet({
      env: { MYNAV_KV: kv, NOTION_TOKEN: "token" },
      request: new Request("https://mynav.test/api/cards"),
      waitUntil: (promise) => { bgTasks.push(promise); }
    });
    assert.equal(swrRes.status, 200);
    assert.equal((await swrRes.json()).version, "v1-stale");
    assert.equal(bgTasks.length, 1);
    await Promise.all(bgTasks);
    const refreshed = JSON.parse(kv.values.get("cards:v1:published"));
    assert.equal(refreshed.sites[0].id, "ai-fresh");

    // force=1 跳过 SWR 和刷新锁，直接同步返回最新目录
    global.fetch = async (url) => url.includes("e27ec9e3-4644-4a04-9999-ccdacff6dc57")
      ? notionResponse([category("ai")])
      : notionResponse([row("ai-forced")]);
    const forceRes = await api.onRequestGet({
      env: { MYNAV_KV: kv, NOTION_TOKEN: "token" },
      request: new Request("https://mynav.test/api/cards?force=1"),
      waitUntil: () => { throw new Error("force=1 should not defer to waitUntil"); }
    });
    assert.equal(forceRes.status, 200);
    assert.equal((await forceRes.json()).sites[0].id, "ai-forced");
  } finally {
    global.fetch = original;
  }
});

test("KV 中的真实 Notion 缓存即使时间戳早于内置快照也不被覆盖", async () => {
  const api = await apiPromise;
  const kv = new MockKV();
  await kv.put("cards:v1:published", JSON.stringify({
    version: "v1-real-time",
    updatedAt: 1700000000000, // 远早于 _catalogue.js 里的静态时间戳
    fetchedAt: Date.now(),
    count: 1,
    skipped: [],
    sites: [{ id: "live-notion-card", name: "实时卡片", url: "https://example.com", category: "ai" }]
  }));
  const res = await api.onRequestGet({
    env: { MYNAV_KV: kv },
    request: new Request("https://mynav.test/api/cards")
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.version, "v1-real-time");
  assert.equal(body.sites[0].id, "live-notion-card");
});

test("Notion 写回自动探测实际存在的列并支持单账号站主（跳过缺失的 Favicon/SubLinks 列）", async () => {
  const api = await apiPromise;
  const kv = new MockKV();
  await kv.put("users:index", JSON.stringify(["august"]));
  await kv.put("session:solo-session", JSON.stringify({ username: "august", expiresAt: Date.now() + 60000 }));
  await kv.put("profile:v2:august", JSON.stringify({
    updatedAt: 88,
    data: {
      overrides: {
        modified: {},
        added: [{
          id: "ai-custom-1",
          name: "新建站点",
          url: "https://example.org",
          category: "ai",
          description: "简介",
          icon: "AI",
          tags: ["测试"],
          favicon: "https://example.org/favicon.ico",
          subLinks: [{ label: "Docs", url: "https://example.org/docs" }]
        }],
        hidden: [],
        deleted: [],
        unhidden: []
      }
    }
  }));
  await kv.put("cards:v1:baseline-imported", "catalogue-v1");

  const original = global.fetch;
  const writes = [];
  global.fetch = async (url, init = {}) => {
    if (url.includes("/data_sources/")) {
      return url.includes("e27ec9e3-4644-4a04-9999-ccdacff6dc57")
        ? notionResponse([category("ai")])
        : notionResponse([row("ai-existing")]); // 注意 row() 不含 Favicon / SubLinks 列
    }
    if (url.endsWith("/pages") && init.method === "POST") {
      writes.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: "page-new-1" }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
  try {
    const res = await api.onRequestPost({
      env: { MYNAV_KV: kv, NOTION_TOKEN: "token" },
      request: new Request("https://mynav.test/api/cards", {
        method: "POST",
        headers: { authorization: "Bearer solo-session", "content-type": "application/json" },
        body: JSON.stringify({ profileUpdatedAt: 88 })
      })
    });
    assert.equal(res.status, 200);
    assert.equal(writes.length, 1);
    const props = writes[0].properties;
    assert.equal(props.Name.title[0].text.content, "新建站点");
    assert.ok(!("Favicon" in props), "Should not write missing Favicon column");
    assert.ok(!("SubLinks" in props), "Should not write missing SubLinks column");
  } finally {
    global.fetch = original;
  }
});
