import express from "express";
import { addonBuilder } from "stremio-addon-sdk";
import * as cheerio from "cheerio";

const BASE = "https://l.ennovelas-tv.com";
const HOME = `${BASE}/pro/`;
const PORT = process.env.PORT || 10000;
const CACHE_MS = 10 * 60 * 1000;

const manifest = {
  id: "org.ennovelas.pro",
  version: "1.0.0",
  name: "Ennovelas PRO",
  description: "Catálogo y episodios de Ennovelas PRO. La reproducción externa puede abrirse en el navegador.",
  resources: ["catalog", "meta", "stream"],
  types: ["series"],
  catalogs: [{
    type: "series",
    id: "ennovelas_series",
    name: "Ennovelas PRO",
    extra: [{ name: "search", isRequired: false }, { name: "skip", isRequired: false }]
  }],
  idPrefixes: ["ennovelas:"]
};

const builder = new addonBuilder(manifest);
const cache = new Map();

async function getHtml(url) {
  const res = await fetch(url, {
    headers: {
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36",
      "accept-language": "es-ES,es;q=0.9,en;q=0.8"
    },
    redirect: "follow",
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} al consultar ${url}`);
  return await res.text();
}

function abs(href) {
  try { return new URL(href, BASE).href; } catch { return null; }
}
function clean(s) { return (s || "").replace(/\s+/g, " ").trim(); }
function slugId(url) { return "ennovelas:" + Buffer.from(url).toString("base64url"); }
function fromId(id) {
  try { return Buffer.from(id.slice("ennovelas:".length), "base64url").toString(); } catch { return null; }
}
function imageFrom($, el) {
  const img = $(el).find("img").first();
  return abs(img.attr("data-src") || img.attr("data-lazy-src") || img.attr("src"));
}
function titleFrom($, el) {
  return clean($(el).find("h1,h2,h3,h4,.title,.entry-title").first().text()) ||
         clean($(el).find("img").first().attr("alt")) ||
         clean($(el).text()).slice(0, 100);
}

async function scrapeHome(search = "", skip = 0) {
  const html = await getHtml(HOME);
  const $ = cheerio.load(html);
  let entries = [];
  const seen = new Set();

  // Ennovelas PRO homepage contains a "Últimos Series" section.
  // Collect series links only, avoiding episode links and navigation links.
  $("a[href]").each((_, a) => {
    const href = abs($(a).attr("href"));
    if (!href || !href.includes("/series/") || seen.has(href)) return;
    const title = titleFrom($, a);
    if (!title || title.length < 2) return;
    seen.add(href);
    const card = $(a).closest("article, .item, .poster, .post, .movie, li").first();
    entries.push({
      id: slugId(href),
      type: "series",
      name: title,
      poster: imageFrom($, card.length ? card : a),
      description: "Catálogo de Ennovelas PRO",
      website: href
    });
  });

  // Search fallback: the site's own search form is used if a title is requested.
  if (search) {
    const q = encodeURIComponent(search);
    const searchHtml = await getHtml(`${BASE}/?s=${q}`);
    const $s = cheerio.load(searchHtml);
    $s("a[href]").each((_, a) => {
      const href = abs($s(a).attr("href"));
      if (!href || !href.includes("/series/") || seen.has(href)) return;
      const title = titleFrom($s, a);
      if (!title) return;
      seen.add(href);
      const card = $s(a).closest("article, .item, .poster, .post, .movie, li").first();
      entries.push({
        id: slugId(href), type: "series", name: title,
        poster: imageFrom($s, card.length ? card : a),
        description: "Catálogo de Ennovelas PRO", website: href
      });
    });
  }

  if (search) {
    const needle = search.toLowerCase();
    entries = entries.filter(x => x.name.toLowerCase().includes(needle));
  }
  return entries.slice(skip, skip + 100);
}

async function scrapeMeta(url, id) {
  const html = await getHtml(url);
  const $ = cheerio.load(html);
  const name = clean($("h1").first().text()) || clean($("title").text());
  const poster = abs($('meta[property="og:image"]').attr("content")) ||
                 abs($("img").first().attr("src"));
  const description = clean($('meta[name="description"]').attr("content")) ||
                     clean($("article").text()).slice(0, 500);

  const videos = [];
  const seen = new Set();
  $("a[href]").each((_, a) => {
    const href = abs($(a).attr("href"));
    const label = clean($(a).text());
    if (!href || seen.has(href)) return;
    if (!/^Ep(?:isodio)?\s*\d+/i.test(label)) return;
    seen.add(href);
    const n = Number((label.match(/\d+/) || [])[0]);
    videos.push({
      id: slugId(href),
      title: label || `Episodio ${n}`,
      season: 1,
      episode: n || videos.length + 1,
      released: undefined
    });
  });

  // Keep the episode order as shown by Ennovelas.
  videos.sort((a, b) => a.episode - b.episode);
  return {
    id, type: "series", name, poster, description,
    videos,
    links: [{ name: "Abrir en Ennovelas PRO", category: "Website", url }]
  };
}

async function resolveEpisodePage(url) {
  const html = await getHtml(url);
  const $ = cheerio.load(html);
  let manaw = null;
  $("a[href]").each((_, a) => {
    const href = abs($(a).attr("href"));
    const label = clean($(a).text()).toLowerCase();
    if (href && (href.includes("manaw.top/ennovelas.php") || label.includes("ver capitulo"))) {
      manaw = href;
      return false;
    }
  });
  return manaw;
}

async function resolveManawVidSpeed(manawUrl) {
  // Manaw's `post` parameter is base64-encoded JSON containing provider embed pages.
  const u = new URL(manawUrl);
  const encoded = u.searchParams.get("post");
  if (!encoded) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
  } catch { return null; }
  const embed = (payload.vidspeeds || "").trim();
  if (!embed) return null;

  // VidSpeeds embed pages are not direct MP4 URLs. Do not pass an HTML page
  // to Stremio as if it were a playable video.
  return { embedUrl: embed, directUrl: null };
}

builder.defineCatalogHandler(async ({ extra = {} }) => {
  try {
    const skip = Math.max(0, Number(extra.skip || 0));
    const metas = await scrapeHome(extra.search || "", skip);
    return { metas };
  } catch (e) {
    console.error("catalog:", e.message);
    return { metas: [] };
  }
});

builder.defineMetaHandler(async ({ id }) => {
  try {
    const url = fromId(id);
    if (!url || !url.startsWith(BASE)) return { meta: null };
    const meta = await scrapeMeta(url, id);
    return { meta };
  } catch (e) {
    console.error("meta:", e.message);
    return { meta: null };
  }
});

builder.defineStreamHandler(async ({ id }) => {
  try {
    const episodeUrl = fromId(id);
    if (!episodeUrl || !episodeUrl.startsWith(BASE)) return { streams: [] };
    const manaw = await resolveEpisodePage(episodeUrl);
    if (!manaw) return { streams: [] };
    const provider = await resolveManawVidSpeed(manaw);
    if (!provider) return { streams: [] };

    // Safe fallback: expose the provider page as an external link.
    // Native Stremio playback requires a direct media URL, which this
    // initial version has not yet verified/extracted.
    return {
      streams: [{
        name: "VidSpeeds (abrir externo)",
        title: "Abrir reproductor VidSpeeds",
        externalUrl: provider.embedUrl
      }]
    };
  } catch (e) {
    console.error("stream:", e.message);
    return { streams: [] };
  }
});

const addonInterface = builder.getInterface();
const app = express();
app.get("/health", (_req, res) => res.status(200).send("ok"));
app.get("/manifest.json", (_req, res) => res.json(manifest));
app.get("/:resource/:type/:id/:extra?.json", async (req, res) => {
  try {
    const { resource, type, id } = req.params;
    const extra = {};
    if (req.params.extra) {
      for (const part of req.params.extra.split("&")) {
        const [k, v] = part.split("=");
        extra[decodeURIComponent(k)] = decodeURIComponent(v || "");
      }
    }
    const result = await addonInterface.get(resource, type, id, extra);
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.get("/", (_req, res) => res.redirect("/manifest.json"));
app.listen(PORT, () => console.log(`Ennovelas Stremio escuchando en ${PORT}`));
