import express from "express";
import { addonBuilder } from "stremio-addon-sdk";
import * as cheerio from "cheerio";

const BASE = "https://l.ennovelas-tv.com";
const API = `${BASE}/wp-json/wp/v2`;
const PORT = process.env.PORT || 10000;
const CACHE_MS = 10 * 60 * 1000;

const manifest = {
  id: "org.ennovelas.pro",
  version: "1.4.0",
  name: "Ennovelas PRO",
  description: "Catálogo de Ennovelas PRO con varios reproductores alternativos.",
  resources: ["catalog", "meta", "stream"],
  types: ["series"],
  catalogs: [{
    type: "series",
    id: "ennovelas_series",
    name: "Ennovelas PRO",
    extra: [
      { name: "search", isRequired: false },
      { name: "skip", isRequired: false }
    ]
  }],
  idPrefixes: ["ennovelas:"]
};

const builder = new addonBuilder(manifest);
const cache = new Map();
const allPostsCache = new Map();

function clean(value = "") {
  return String(value).replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ")
    .replace(/&#8217;|&#039;/g, "'").replace(/&amp;/g, "&")
    .replace(/\s+/g, " ").trim();
}

function normalize(value = "") {
  return clean(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function episodeInfo(title = "") {
  const text = clean(title);
  const match = text.match(/^(.*?)\s+(?:cap[ií]tulo|episodio|ep\.?)\s*0*(\d+)\s*(.*)$/i);
  if (!match) return null;
  return {
    seriesName: clean(match[1]),
    number: Number(match[2]),
    suffix: clean(match[3])
  };
}

function seriesId(name) {
  return "ennovelas:" + Buffer.from(name, "utf8").toString("base64url");
}

function decodeId(id) {
  try {
    return Buffer.from(id.slice("ennovelas:".length), "base64url").toString("utf8");
  } catch {
    return "";
  }
}

function episodeId(url) {
  return "ennovelas:" + Buffer.from(`episode|${url}`, "utf8").toString("base64url");
}

function decodeEpisodeId(id) {
  try {
    const value = Buffer.from(id.slice("ennovelas:".length), "base64url").toString("utf8");
    return value.startsWith("episode|") ? value.slice(8) : "";
  } catch {
    return "";
  }
}

async function getJson(url) {
  const key = `json:${url}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.time < CACHE_MS) return cached.value;

  const response = await fetch(url, {
    headers: {
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "accept": "application/json, text/plain, */*",
      "accept-language": "es-ES,es;q=0.9,en;q=0.8",
      "referer": `${BASE}/`
    },
    redirect: "follow",
    signal: AbortSignal.timeout(25000)
  });

  if (!response.ok) throw new Error(`API WordPress HTTP ${response.status}: ${url}`);
  const data = await response.json();
  cache.set(key, { time: Date.now(), value: data });
  return data;
}

async function getPosts({ search = "", page = 1, perPage = 100 } = {}) {
  const params = new URLSearchParams({
    per_page: String(perPage),
    page: String(page),
    _embed: "1"
  });
  if (search) params.set("search", search);
  return getJson(`${API}/posts?${params.toString()}`);
}

function postPoster(post) {
  const media = post?._embedded?.["wp:featuredmedia"]?.[0];
  const candidates = [
    media?.media_details?.sizes?.medium?.source_url,
    media?.source_url,
    post?.better_featured_image?.source_url,
    post?.jetpack_featured_media_url,
    post?.yoast_head_json?.og_image?.[0]?.url,
    post?.rank_math_twitter_image
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && /^https?:\/\//i.test(candidate)) return candidate;
  }

  // Some WordPress entries have no featured_media but include the poster in
  // the article body or excerpt. Use the first usable image as a fallback.
  for (const html of [post?.content?.rendered, post?.excerpt?.rendered]) {
    if (!html) continue;
    const $ = cheerio.load(html);
    const img = $("img").first();
    const src = img.attr("data-src") || img.attr("data-lazy-src") || img.attr("src")
      || img.attr("srcset")?.split(",")[0]?.trim().split(/\\s+/)[0];
    if (src) {
      try {
        const absolute = new URL(src, post?.link || BASE).href;
        if (/^https?:\/\//i.test(absolute)) return absolute;
      } catch {}
    }
  }
  return undefined;
}

function postToEpisode(post, fallbackSeriesName) {
  const title = clean(post?.title?.rendered);
  const info = episodeInfo(title);
  if (!info) return null;
  return {
    id: episodeId(post.link),
    title: info.suffix ? `Episodio ${info.number} ${info.suffix}` : `Episodio ${info.number}`,
    season: 1,
    episode: info.number,
    thumbnail: postPoster(post),
    released: post.date ? new Date(post.date).toISOString() : undefined,
    overview: clean(post.excerpt?.rendered),
    _seriesName: info.seriesName || fallbackSeriesName
  };
}

async function getAllPosts(search = "") {
  const cacheKey = `all-posts:${normalize(search)}`;
  const cached = allPostsCache.get(cacheKey);
  if (cached && Date.now() - cached.time < CACHE_MS) return cached.value;

  const all = [];
  const perPage = 100;
  // Keep the existing complete pagination, but remember the combined result:
  // catalog and series metadata requests often ask for the same WordPress data.
  for (let page = 1; page <= 100; page++) {
    const batch = await getPosts({ search, page, perPage });
    if (!Array.isArray(batch) || batch.length === 0) break;
    all.push(...batch);
    if (batch.length < perPage) break;
  }
  allPostsCache.set(cacheKey, { time: Date.now(), value: all });
  return all;
}

async function findSeriesPosts(name) {
  const data = await getAllPosts(name);
  const wanted = normalize(name);
  return data.filter(post => {
    const info = episodeInfo(post?.title?.rendered);
    return info && normalize(info.seriesName) === wanted;
  }).sort((a, b) => {
    const an = episodeInfo(a.title.rendered)?.number || 0;
    const bn = episodeInfo(b.title.rendered)?.number || 0;
    return an - bn;
  });
}

async function scrapeCatalog(search = "", skip = 0) {
  // WordPress REST API is used instead of the homepage, which returns HTTP 403 to Render.
  const posts = await getAllPosts(search);
  if (!Array.isArray(posts)) throw new Error("La API de WordPress no devolvió una lista de entradas.");

  const groups = new Map();
  for (const post of posts) {
    const info = episodeInfo(post?.title?.rendered);
    if (!info?.seriesName) continue;

    const key = normalize(info.seriesName);
    if (!groups.has(key)) {
      groups.set(key, {
        id: seriesId(info.seriesName),
        type: "series",
        name: info.seriesName,
        poster: postPoster(post),
        description: `Novela de Ennovelas PRO. ${info.seriesName}`,
        website: post.link
      });
    } else if (!groups.get(key).poster) {
      groups.get(key).poster = postPoster(post);
    }
  }

  return [...groups.values()].slice(skip, skip + 100);
}

async function scrapeMeta(name, id) {
  const posts = await findSeriesPosts(name);
  const videos = posts.map(post => postToEpisode(post, name)).filter(Boolean);

  let poster;
  for (const post of posts) {
    poster = postPoster(post);
    if (poster) break;
  }

  return {
    id,
    type: "series",
    name,
    poster,
    description: `Episodios disponibles de ${name} en Ennovelas PRO.`,
    videos,
    links: [{
      name: "Abrir Ennovelas PRO",
      category: "Website",
      url: `${BASE}/?s=${encodeURIComponent(name)}`
    }]
  };
}

async function resolveEpisodePage(url) {
  const response = await fetch(url, {
    headers: {
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "accept-language": "es-ES,es;q=0.9,en;q=0.8",
      "referer": `${BASE}/`
    },
    redirect: "follow",
    signal: AbortSignal.timeout(25000)
  });
  if (!response.ok) throw new Error(`Episodio HTTP ${response.status}: ${url}`);

  const html = await response.text();
  const $ = cheerio.load(html);
  let manaw = null;

  $("a[href], iframe[src]").each((_, element) => {
    const raw = $(element).attr("href") || $(element).attr("src");
    if (!raw) return;
    let href;
    try { href = new URL(raw, url).href; } catch { return; }
    if (href.includes("manaw.top/ennovelas.php")) {
      manaw = href;
      return false;
    }
  });

  // Also inspect embedded page source in case the Manaw URL is stored in script markup.
  if (!manaw) {
    const match = html.match(/https?:\\?\/\\?\/manaw\.top\\?\/ennovelas\.php[^"'\\\s<>]*/i);
    if (match) manaw = match[0].replace(/\\\//g, "/").replace(/&amp;/g, "&");
  }
  return manaw;
}

function extractProviders(manawUrl) {
  try {
    const url = new URL(manawUrl);
    const encoded = url.searchParams.get("post");
    if (!encoded) return [];
    const json = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
    const providers = [
      ["VidSpeeds", json.vidspeeds],
      ["UQLoad", json.uqload],
      ["DS2Play", json.ds2play],
      ["Youdbox", json.youdbox]
    ];
    return providers
      .map(([name, value]) => ({ name, url: String(value || "").trim() }))
      .filter(item => /^https?:\/\//i.test(item.url));
  } catch {
    return [];
  }
}

builder.defineCatalogHandler(async ({ extra = {} }) => {
  try {
    const skip = Math.max(0, Number(extra.skip || 0));
    const metas = await scrapeCatalog(clean(extra.search || ""), skip);
    return { metas };
  } catch (error) {
    console.error("catalog:", error.message);
    return { metas: [] };
  }
});

builder.defineMetaHandler(async ({ id }) => {
  try {
    const name = decodeId(id);
    if (!name || name.startsWith("episode|")) return { meta: null };
    return { meta: await scrapeMeta(name, id) };
  } catch (error) {
    console.error("meta:", error.message);
    return { meta: null };
  }
});

builder.defineStreamHandler(async ({ id }) => {
  try {
    const episodeUrl = decodeEpisodeId(id);
    if (!episodeUrl || !episodeUrl.startsWith(`${BASE}/`)) return { streams: [] };

    const manaw = await resolveEpisodePage(episodeUrl);
    if (!manaw) return { streams: [] };

    const providers = extractProviders(manaw);
    if (!providers.length) return { streams: [] };

    // Estos enlaces son páginas de reproductor, no MP4/HLS directos.
    // Se ofrecen todos como alternativas externas para comprobar cuál funciona.
    return {
      streams: providers.map(provider => ({
        name: provider.name,
        title: `Probar reproductor ${provider.name}`,
        externalUrl: provider.url
      }))
    };
  } catch (error) {
    console.error("stream:", error.message);
    return { streams: [] };
  }
});

const addonInterface = builder.getInterface();
const app = express();

app.get("/health", (_req, res) => res.status(200).send("ok"));
app.get("/manifest.json", (_req, res) => res.json(manifest));

// Temporary diagnostic endpoint: shows whether Render can read the public WordPress API.
app.get("/test-api", async (_req, res) => {
  try {
    const posts = await getPosts({ search: "Hercai", perPage: 3 });
    res.json({
      status: 200,
      total: Array.isArray(posts) ? posts.length : 0,
      titles: Array.isArray(posts) ? posts.map(post => clean(post.title?.rendered)) : []
    });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

app.get("/:resource/:type/:id/:extra?.json", async (req, res) => {
  try {
    const { resource, type, id } = req.params;
    const extra = {};
    if (req.params.extra) {
      for (const part of req.params.extra.split("&")) {
        const [key, value] = part.split("=");
        extra[decodeURIComponent(key)] = decodeURIComponent(value || "");
      }
    }
    const result = await addonInterface.get(resource, type, id, extra);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


// Diagnóstico: permite comprobar cuántos episodios devuelve WordPress para una novela.
app.get("/test-series", async (req, res) => {
  try {
    const name = clean(req.query.name || "Hercai");
    const posts = await getAllPosts(name);
    const matched = posts.filter(post => {
      const info = episodeInfo(post?.title?.rendered);
      return info && normalize(info.seriesName) === normalize(name);
    });
    res.json({
      search: name,
      wordpressResults: posts.length,
      matchedEpisodes: matched.length,
      episodes: matched.map(post => ({
        number: episodeInfo(post.title.rendered)?.number,
        title: clean(post.title.rendered),
        url: post.link
      }))
    });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});
\napp.get("/", (_req, res) => res.redirect("/manifest.json"));
app.listen(PORT, () => console.log(`Ennovelas Stremio escuchando en ${PORT}`));
