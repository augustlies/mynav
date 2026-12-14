import { catalogue } from "./_catalogue.js";

const API = "https://api.notion.com/v1";
const SITES = "35983911-5875-438a-9777-7737a18cf94e";
const CATEGORIES = "e27ec9e3-4644-4a04-9999-ccdacff6dc57";
const DEFAULT_OWNER = "sueexin";
const BASELINE_KEY = "cards:v1:baseline-imported";
const PROFILE_PREFIX = "profile:v2:";
const SESSION_PREFIX = "session:";
const USERS_INDEX_KEY = "users:index";

function prop(props, names) {
  for (const name of names) if (props && props[name]) return props[name];
  return null;
}

function text(props, names) {
  const value = prop(props, names);
  const items = value && (value.title || value.rich_text);
  return Array.isArray(items) ? items.map((item) => item.plain_text || item.text?.content || "").join("").trim() : "";
}

function idOf(page, names) {
  return text(page.properties || {}, names);
}

function rich(value) {
  const valueText = String(value || "");
  const parts = [];
  for (let i = 0; i < valueText.length; i += 1900) parts.push({ text: { content: valueText.slice(i, i + 1900) } });
  return { rich_text: parts };
}

function categoryId(page) {
  return idOf(page, ["专栏ID", "CategoryID", "分类ID"]).toLowerCase();
}

function siteId(page) {
  return idOf(page, ["CardID", "卡片ID", "站点ID", "ID"]);
}

function categoryProps(item) {
  return {
    Name: { title: [{ text: { content: String(item.name || "").slice(0, 2000) } }] },
    "专栏ID": rich(item.id), "代号": rich(item.code), "简介": rich(item.desc),
  };
}

// 从已存在的 Notion 页面探测真实列名与类型，避免写入数据库不存在的列导致 400
function detectSiteSchema(pages) {
  const types = new Map();
  for (const page of pages || []) {
    const props = (page && page.properties) || {};
    for (const [key, val] of Object.entries(props)) {
      if (!types.has(key) && val && typeof val === "object") {
        const inferred = val.type ||
          (Array.isArray(val.title) ? "title" :
            Array.isArray(val.rich_text) ? "rich_text" :
            Array.isArray(val.relation) ? "relation" :
            Array.isArray(val.multi_select) ? "multi_select" :
            "select" in val ? "select" :
            "url" in val ? "url" :
            "number" in val ? "number" :
            "checkbox" in val ? "checkbox" : "");
        if (inferred) types.set(key, inferred);
      }
    }
  }
  const hasSchema = types.size > 0;
  const pick = (candidates, fallback) => {
    if (!hasSchema) return { name: fallback, type: "", exists: true };
    for (const c of candidates) {
      if (types.has(c)) return { name: c, type: types.get(c), exists: true };
    }
    return { name: fallback, type: "", exists: false };
  };
  return {
    hasSchema,
    title: pick(["Name", "名称", "标题"], "Name"),
    id: pick(["站点ID", "CardID", "卡片ID", "ID"], "站点ID"),
    url: pick(["链接", "URL", "Link", "网址"], "链接"),
    category: pick(["专栏", "Category", "分类", "分类ID"], "专栏"),
    description: pick(["介绍", "Description", "描述"], "介绍"),
    icon: pick(["图标", "Icon"], "图标"),
    tags: pick(["标签", "Tags"], "标签"),
    notes: pick(["备注", "Notes", "Note", "批注"], "备注"),
    sort: pick(["Sort", "排序", "顺序"], "Sort"),
    status: pick(["状态"], "状态"),
    hidden: pick(["Hidden", "隐藏", "是否隐藏"], "Hidden"),
    favicon: pick(["Favicon", "IconURL", "Icon URL", "图标URL"], "Favicon"),
    subLinks: pick(["SubLinks", "Sub Links", "子路由"], "SubLinks"),
  };
}

function siteProps(site, categoryPageId, status, full, schema) {
  const s = schema || detectSiteSchema([]);
  const out = {};
  const setIf = (col, value) => {
    if (col && col.exists) out[col.name] = value;
  };
  if (full || "name" in site) {
    setIf(s.title, { title: [{ text: { content: String(site.name || "").slice(0, 2000) } }] });
  }
  if (full) {
    if (s.id.type === "title") {
      setIf(s.id, { title: [{ text: { content: String(site.id || "").slice(0, 2000) } }] });
    } else {
      setIf(s.id, rich(site.id));
    }
  }
  if (full || "url" in site) {
    setIf(s.url, { url: site.url || null });
  }
  if (full || "category" in site) {
    if (s.category.type === "select") {
      setIf(s.category, { select: site.category ? { name: String(site.category) } : null });
    } else if (s.category.exists) {
      if (!categoryPageId) throw new Error("Notion 分类不存在: " + site.category);
      out[s.category.name] = { relation: [{ id: categoryPageId }] };
    }
  }
  if (full || "description" in site) setIf(s.description, rich(site.description));
  if (full || "icon" in site) setIf(s.icon, rich(site.icon));
  if (full || "tags" in site) {
    const tagList = Array.isArray(site.tags) ? site.tags.map((t) => String(t).trim()).filter(Boolean) : [];
    if (s.tags.type === "multi_select") {
      setIf(s.tags, { multi_select: tagList.slice(0, 20).map((name) => ({ name: name.slice(0, 40) })) });
    } else {
      setIf(s.tags, rich(tagList.join(", ")));
    }
  }
  if (full || "notes" in site) setIf(s.notes, rich(site.notes));
  if (full || "sort" in site) setIf(s.sort, { number: Number.isFinite(site.sort) ? site.sort : 0 });
  if (status || full) {
    if (s.status.exists) {
      out[s.status.name] = { select: { name: status || (site.hidden ? "待检查" : "活跃") } };
    } else if (s.hidden.exists) {
      const isHidden = status ? status !== "活跃" : Boolean(site.hidden);
      out[s.hidden.name] = { checkbox: isHidden };
    }
  }
  if ((full && site.favicon) || "favicon" in site) {
    setIf(s.favicon, { url: site.favicon || null });
  }
  if ((full && Array.isArray(site.subLinks) && site.subLinks.length) || "subLinks" in site) {
    setIf(s.subLinks, rich(Array.isArray(site.subLinks) ? JSON.stringify(site.subLinks) : ""));
  }
  return out;
}

async function query(source, token) {
  const result = [];
  let cursor;
  for (let i = 0; i < 12; i += 1) {
    const response = await fetch(API + "/data_sources/" + encodeURIComponent(source) + "/query", {
      method: "POST",
      headers: { authorization: "Bearer " + token, "notion-version": "2025-09-03", "content-type": "application/json" },
      body: JSON.stringify(Object.assign({ page_size: 100 }, cursor ? { start_cursor: cursor } : {})),
    });
    if (!response.ok) {
      let detail = "";
      try {
        const errJson = await response.json();
        detail = errJson && errJson.message ? String(errJson.message).slice(0, 200) : "";
      } catch (e) {}
      throw Object.assign(new Error("Notion query " + response.status + (detail ? ": " + detail : "")), {
        status: response.status,
        detail,
      });
    }
    const page = await response.json();
    result.push.apply(result, page.results || []);
    if (!page.has_more || !page.next_cursor) break;
    cursor = page.next_cursor;
  }
  return result;
}

const WRITE_INTERVAL_MS = 350;
let lastWriteAt = 0;

async function write(env, pageId, source, properties) {
  const now = Date.now();
  const waitMs = lastWriteAt ? WRITE_INTERVAL_MS - (now - lastWriteAt) : 0;
  if (waitMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  lastWriteAt = Date.now();
  const creating = !pageId;
  const response = await fetch(API + (creating ? "/pages" : "/pages/" + encodeURIComponent(pageId)), {
    method: creating ? "POST" : "PATCH",
    headers: { authorization: "Bearer " + env.NOTION_TOKEN, "notion-version": "2025-09-03", "content-type": "application/json" },
    body: JSON.stringify(creating
      ? { parent: { type: "data_source_id", data_source_id: source }, properties }
      : { properties }),
  });
  if (!response.ok) {
    let detail = "";
    try {
      const errJson = await response.json();
      detail = errJson && errJson.message ? String(errJson.message).slice(0, 200) : "";
    } catch (e) {}
    throw Object.assign(new Error("Notion write " + response.status + (detail ? ": " + detail : "")), {
      status: response.status,
      detail,
    });
  }
  return response.json();
}

async function profile(kv, username) {
  const user = String(username || DEFAULT_OWNER).toLowerCase();
  for (const key of [PROFILE_PREFIX + user, "profile:v1"]) {
    const raw = await kv.get(key);
    if (!raw) continue;
    try {
      const doc = JSON.parse(raw);
      if (doc && Number.isFinite(doc.updatedAt) && doc.data) return doc;
    } catch (error) {
      throw Object.assign(new Error("云档案损坏"), { code: "PROFILE_CORRUPT" });
    }
  }
  return { updatedAt: 0, data: { overrides: {} } };
}

async function authorizedOwner(context, env, kv) {
  const match = /^Bearer (.+)$/.exec(context.request.headers.get("authorization") || "");
  if (!match) return null;
  const raw = await kv.get(SESSION_PREFIX + match[1]);
  if (!raw) return null;
  try {
    const session = JSON.parse(raw);
    if (!session || typeof session.username !== "string") return null;
    if (typeof session.expiresAt === "number" && session.expiresAt < Date.now()) return null;
    const username = session.username.toLowerCase();
    const configuredOwner = String((env && env.MYNAV_OWNER_USERNAME) || DEFAULT_OWNER).trim().toLowerCase();
    if (username === configuredOwner) return username;
    // 单账号私站兼容：若 users:index 里只有唯一站主且与当前会话一致，同样允许写回 Notion
    const rawIndex = await kv.get(USERS_INDEX_KEY);
    if (rawIndex) {
      try {
        const users = JSON.parse(rawIndex);
        if (Array.isArray(users) && users.length === 1 && String(users[0]).toLowerCase() === username) {
          return username;
        }
      } catch (e) {}
    }
    return null;
  } catch (error) {
    return null;
  }
}

async function importBaseline(env, kv) {
  const siteSource = env.NOTION_SITES_DATA_SOURCE_ID || SITES;
  const categorySource = env.NOTION_CATEGORIES_DATA_SOURCE_ID || CATEGORIES;
  let progress = null;
  const rawProgress = await kv.get("cards:v1:baseline-progress");
  if (rawProgress) {
    try {
      const parsed = JSON.parse(rawProgress);
      if (parsed.version === catalogue.version) progress = parsed;
    } catch (error) {}
  }

  let currentSites = null;
  if (!progress) {
    const [sites, categories] = await Promise.all([
      query(siteSource, env.NOTION_TOKEN), query(categorySource, env.NOTION_TOKEN),
    ]);
    currentSites = sites;
    const oldCategories = new Map(categories.map((page) => [categoryId(page), page]).filter(([id]) => id));
    const categoryPages = new Map();
    for (const item of catalogue.categories) {
      const saved = await write(env, oldCategories.get(item.id)?.id, categorySource, categoryProps(item));
      categoryPages.set(item.id, saved.id);
    }
    const oldSites = new Map();
    for (const page of sites) {
      const id = siteId(page);
      if (id && !oldSites.has(id)) oldSites.set(id, page);
    }
    const wanted = new Set(catalogue.sites.map((site) => site.id));
    const stalePageIds = sites.filter((page) => {
      const id = siteId(page);
      const status = prop(page.properties, ["状态"]);
      return id && (!wanted.has(id) || oldSites.get(id) !== page) && status?.select?.name !== "失效";
    }).map((page) => page.id);
    progress = {
      version: catalogue.version,
      categoryPages: Object.fromEntries(categoryPages),
      sitePageIds: Object.fromEntries(Array.from(oldSites, ([id, page]) => [id, page.id])),
      stalePageIds,
      siteIndex: 0,
      staleIndex: 0,
    };
    await kv.put("cards:v1:baseline-progress", JSON.stringify(progress));
  }

  if (!currentSites) {
    currentSites = await query(siteSource, env.NOTION_TOKEN);
  }
  const schema = detectSiteSchema(currentSites);
  const currentSitePageIds = new Map(currentSites.map((page) => [siteId(page), page.id]).filter(([id, pageId]) => id && pageId));
  for (let index = progress.siteIndex; index < catalogue.sites.length; index += 1) {
    const site = catalogue.sites[index];
    if (!progress.sitePageIds[site.id] && currentSitePageIds.has(site.id)) {
      progress.sitePageIds[site.id] = currentSitePageIds.get(site.id);
    }
  }
  await kv.put("cards:v1:baseline-progress", JSON.stringify(progress));

  let writes = 0;
  while (progress.siteIndex < catalogue.sites.length && writes < 20) {
    const site = catalogue.sites[progress.siteIndex];
    const saved = await write(env, progress.sitePageIds[site.id], siteSource,
      siteProps(site, progress.categoryPages[site.category], site.hidden ? "待检查" : "活跃", true, schema));
    progress.sitePageIds[site.id] = saved.id;
    progress.siteIndex += 1;
    writes += 1;
    await kv.put("cards:v1:baseline-progress", JSON.stringify(progress));
  }
  while (progress.siteIndex === catalogue.sites.length &&
      progress.staleIndex < progress.stalePageIds.length && writes < 20) {
    const pageId = progress.stalePageIds[progress.staleIndex];
    const staleProps = schema.status.exists
      ? { [schema.status.name]: { select: { name: "失效" } } }
      : (schema.hidden.exists ? { [schema.hidden.name]: { checkbox: true } } : {});
    if (Object.keys(staleProps).length) {
      await write(env, pageId, siteSource, staleProps);
    }
    progress.staleIndex += 1;
    writes += 1;
    await kv.put("cards:v1:baseline-progress", JSON.stringify(progress));
  }
  return progress.siteIndex === catalogue.sites.length &&
    progress.staleIndex === progress.stalePageIds.length;
}

function hasOverrides(value) {
  const data = value || {};
  return Object.keys(data.modified || {}).length > 0 ||
    ["added", "hidden", "deleted", "unhidden"].some((key) => Array.isArray(data[key]) && data[key].length);
}

const baselineById = new Map((catalogue.sites || []).map((site) => [site.id, site]));

async function writeOverrides(env, overrides) {
  const siteSource = env.NOTION_SITES_DATA_SOURCE_ID || SITES;
  const categorySource = env.NOTION_CATEGORIES_DATA_SOURCE_ID || CATEGORIES;
  const [sites, categories] = await Promise.all([
    query(siteSource, env.NOTION_TOKEN), query(categorySource, env.NOTION_TOKEN),
  ]);
  const schema = detectSiteSchema(sites);
  const pages = new Map(sites.map((page) => [siteId(page), page]).filter(([id]) => id));
  const categoriesById = new Map(categories.map((page) => [categoryId(page), page.id]).filter(([id]) => id));
  const fallbackCategoryId = categoriesById.values().next().value || null;
  const changes = new Map();
  const addedIds = new Set((overrides.added || []).map((item) => item && item.id).filter(Boolean));

  for (const [id, fields] of Object.entries(overrides.modified || {})) {
    if (pages.has(id) || addedIds.has(id)) {
      changes.set(id, { fields, full: false });
    } else if (baselineById.has(id)) {
      // 容错 Upsert：Notion 中缺失该底稿卡片时自动补齐创建，不整批崩溃
      changes.set(id, { fields: Object.assign({}, baselineById.get(id), fields), full: true });
    }
  }
  for (const item of overrides.added || []) {
    if (!item || !item.id || !item.url) continue;
    // 待编目匣临时草稿不写入正式 Notion 目录
    if (item.status === "uncatalogued") continue;
    const previous = changes.get(item.id);
    changes.set(item.id, {
      fields: Object.assign({}, item, previous && previous.fields),
      full: true,
      status: previous && previous.status,
    });
  }
  for (const id of overrides.hidden || []) if (pages.has(id) || changes.has(id)) {
    changes.set(id, Object.assign(changes.get(id) || { fields: {}, full: false }, { status: "待检查" }));
  }
  for (const id of overrides.unhidden || []) if (pages.has(id) || changes.has(id)) {
    changes.set(id, Object.assign(changes.get(id) || { fields: {}, full: false }, { status: "活跃" }));
  }
  for (const id of overrides.deleted || []) if (pages.has(id) || changes.has(id)) {
    changes.set(id, Object.assign(changes.get(id) || { fields: {}, full: false }, { status: "失效" }));
  }
  for (const [id, change] of changes) {
    const categoryKey = change.fields.category;
    const categoryPageId = (categoryKey && categoriesById.get(categoryKey)) || (change.full ? fallbackCategoryId : null);
    const props = siteProps(change.fields, categoryPageId, change.status, change.full, schema);
    if (change.status && schema.status.exists && !props[schema.status.name]) {
      props[schema.status.name] = { select: { name: change.status } };
    }
    if (!Object.keys(props).length) continue;
    await write(env, pages.get(id)?.id, siteSource, props);
  }
}

export async function syncOwnerCatalogue(context, env, kv, fetchCatalogue, json) {
  const ownerUsername = await authorizedOwner(context, env, kv);
  if (!ownerUsername) return null;
  if (!env.NOTION_TOKEN) return json({ error: "Notion 环境变量未配置", code: "NOTION_ENV_MISSING" }, 503);
  let body;
  try {
    body = await context.request.json();
  } catch (error) {
    return json({ error: "请求体不是合法 JSON", code: "INVALID_JSON" }, 400);
  }
  if (!body || !Number.isFinite(body.profileUpdatedAt) || body.profileUpdatedAt < 0) {
    return json({ error: "缺少有效的 profileUpdatedAt", code: "INVALID_PROFILE_VERSION" }, 400);
  }
  try {
    const current = await profile(kv, ownerUsername);
    if (current.updatedAt !== body.profileUpdatedAt) return json({ conflict: true, updatedAt: current.updatedAt }, 409);
    const imported = !(await kv.get(BASELINE_KEY));
    const overrides = current.data.overrides || {};
    const changed = imported || hasOverrides(overrides);
    if (imported) {
      const complete = await importBaseline(env, kv);
      if (!complete) {
        const latest = await profile(kv, ownerUsername);
        if (latest.updatedAt !== current.updatedAt) return json({ conflict: true, updatedAt: latest.updatedAt }, 409);
        return json({ ok: true, inProgress: true, clearOverrides: false }, 202);
      }
    } else if (hasOverrides(overrides)) {
      await writeOverrides(env, overrides);
    }
    let publishedCatalogue = null;
    if (changed) {
      const result = await fetchCatalogue(env);
      if (!result.sites.length) return json({ error: "Notion 返回空目录", code: "EMPTY_PAYLOAD" }, 422);
      await kv.put("cards:v1:published", JSON.stringify(result));
      publishedCatalogue = result;
    }
    if (imported) {
      await kv.put(BASELINE_KEY, catalogue.version);
      if (typeof kv.delete === "function") await kv.delete("cards:v1:baseline-progress");
    }
    const latest = await profile(kv, ownerUsername);
    if (latest.updatedAt !== current.updatedAt) return json({ conflict: true, updatedAt: latest.updatedAt }, 409);
    const payload = { ok: true, baselineImported: imported, clearOverrides: changed };
    if (publishedCatalogue) payload.catalogue = publishedCatalogue;
    return json(payload);
  } catch (error) {
    const code = error && error.code === "PROFILE_CORRUPT" ? "PROFILE_CORRUPT" : "NOTION_WRITE_FAILED";
    const detail = error && (error.detail || error.message) ? String(error.detail || error.message).slice(0, 200) : "";
    return json({
      error: "Notion 写回失败，账号云档案中的目录修改仍保留",
      code,
      detail,
    }, error && error.status === 429 ? 503 : 502);
  }
}
