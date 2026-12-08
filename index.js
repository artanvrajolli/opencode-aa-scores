// opencode-aa-scores
// Appends the Artificial Analysis Intelligence Index score to every model
// name OpenCode displays, e.g. "DeepSeek V4.1 Flash 1017 (max) [AA 32]".
//
// Artificial Analysis has no public API, so scores are read from the data
// embedded in their server-rendered pages:
//   1. Bulk:  /leaderboards/models (per-effort variants) and a model page
//      (headline scores) — covers the current leaderboard set.
//   2. Per-model: for every registered model that has no score yet but has
//      a page on artificialanalysis.ai (per their sitemap), that model's own
//      page is fetched and its embedded scores extracted. Results (including
//      "not scored") are cached for 7 days, at most 3 requests in flight.
//
// Matching is conservative: exact slug/name first, then normalized core
// tokens. Models Artificial Analysis has not scored under the current
// Intelligence Index (older releases show intelligenceIndex=null on their
// pages) are left unchanged — never guessed.

import { Plugin } from "@opencode/plugin"

const BULK_CACHE_KEY = "aa-scores-v2"
const LEGACY_CACHE_KEY = "aa-scores-v1"
const PAGES_CACHE_KEY = "aa-pages-v2"
const SITEMAP_CACHE_KEY = "aa-sitemap-v2"
const DEFAULT_TTL_HOURS = 24
const PAGE_TTL_MS = 7 * 24 * 3_600_000
const SITEMAP_TTL_MS = 7 * 24 * 3_600_000
const DEFAULT_FORMAT = "[AA {score}]"
const FETCH_TIMEOUT_MS = 20_000
const MAX_CONCURRENT = 3
const MAX_PAGE_FETCHES = 300

const BASE = "https://artificialanalysis.ai"
const LEADERBOARD_URL = `${BASE}/leaderboards/models`
const SITEMAP_URL = `${BASE}/sitemap.xml`
const MODEL_PAGE_URLS = [
  `${BASE}/models/claude-sonnet-5-5`,
  `${BASE}/models/deepseek-v4-1-flash-1017`,
  `${BASE}/models/gpt-6-2-sol`,
]

const EFFORT_TOKENS = new Set([
  "max", "xhigh", "high", "medium", "low", "minimal", "none",
  "non", "reasoning", "default", "fallback", "based", "on",
])
const JUNK_TOKENS = new Set(["free", "latest", "tee", "contributor"])
const GENERIC_TOKENS = new Set([
  "gemini", "claude", "gpt", "deepseek", "qwen", "llama", "glm", "kimi", "grok", "mistral",
])

// ---------------------------------------------------------------------------
// Normalization / matching helpers
// ---------------------------------------------------------------------------

export function slugify(value) {
  return String(value ?? "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

export function tokensOf(value) {
  return slugify(value).split("-").filter(Boolean)
}

/**
 * Core identity of a model name/ID with effort words, provider junk
 * (-free/-latest/:tee/-contributor) and long date-code numbers (e.g. the
 * "1017" in "DeepSeek V4.1 Flash 1017") removed. Version numbers like "5"
 * or "5-5" are kept, so "gpt-5.6-luna" does not collide with "gpt-6-luna".
 */
export function coreTokens(value) {
  return tokensOf(value).filter(
    (t) => !EFFORT_TOKENS.has(t) && !JUNK_TOKENS.has(t) && !/^\d{4,}$/.test(t),
  )
}

export function coreKey(value) {
  return coreTokens(value).join("-")
}

function numericTokens(value) {
  return tokensOf(value).filter((t) => /^\d+$/.test(t) && !/^\d{4,}$/.test(t))
}

function lastIdSegment(id) {
  const parts = String(id ?? "").split("/")
  return (parts[parts.length - 1] ?? "").split(":")[0]
}

function detectEffort(text) {
  const slug = slugify(text)
  if (slug.includes("non-reasoning")) return "non-reasoning"
  for (const t of ["max", "xhigh", "high", "medium", "low", "minimal"]) {
    if (slug.split("-").includes(t)) return t
  }
  return undefined
}

function variantEffort(variant) {
  if (!variant) return undefined
  const suffix = String(variant.suffix ?? "").replace(/"/g, "").split(",")[0].trim().toLowerCase()
  if (suffix) return suffix.replace(/\s+/g, "-")
  const short = slugify(variant.shortName ?? "")
  const m = short.match(/-(non-reasoning|max|xhigh|high|medium|low|minimal)$/)
  return m ? m[1] : undefined
}

/** Drop a trailing ".0" version pair: "ergo-1-0" -> "ergo". */
function stripTrailingZeroPair(tokens) {
  const t = [...tokens]
  if (t.length >= 3 && t[t.length - 1] === "0" && /^\d+$/.test(t[t.length - 2])) {
    t.pop()
    t.pop()
  }
  return t
}

/**
 * True when one token sequence is a subsequence of the other and every
 * inserted/deleted token is numeric (version numbers only). Used for
 * "-latest" aliases like "gemini-hydrogen-latest" -> "gemini-4-hydrogen".
 */
export function isNumericSubsequence(aTokens, bTokens) {
  const subseqWithNumericExtras = (short, long) => {
    let i = 0
    const extras = []
    for (const tok of long) {
      if (i < short.length && tok === short[i]) i++
      else extras.push(tok)
    }
    return i === short.length && extras.every((t) => /^\d+$/.test(t))
  }
  return subseqWithNumericExtras(aTokens, bTokens) || subseqWithNumericExtras(bTokens, aTokens)
}

// ---------------------------------------------------------------------------
// Parsing of artificialanalysis.ai pages
// ---------------------------------------------------------------------------

function unescapeHtml(html) {
  return String(html).replace(/\\"/g, '"')
}

/**
 * Parse the `initialModels` objects embedded in /leaderboards/models.
 * Shape: {"release":{"slug":S,"name":N},"name":Full,"shortName":Short,
 *         "suffix":"Max"|null, ... "intelligenceIndex":<number|null>, ...}
 * Returns Map<slug, entry> where entry = {slug, name, headline, variants[]}.
 */
export function parseLeaderboardPage(html) {
  const text = unescapeHtml(html)
  const re = /"release":\{"slug":"([^"]+)","name":"([^"]+)"\},"name":"([^"]+)","shortName":"([^"]+)","suffix":("[^"]*"|null),([\s\S]{0,1800}?)"intelligenceIndex":([0-9.]+|null)/g
  const entries = new Map()
  for (const m of text.matchAll(re)) {
    const [, slug, releaseName, fullName, shortName, suffixRaw, segment, value] = m
    if (segment.includes('"release":{"slug"')) continue // crossed into next object
    if (value === "null") continue
    const score = Number(value)
    if (!Number.isFinite(score)) continue
    const suffix = suffixRaw === "null" ? null : suffixRaw.replace(/"/g, "")
    let entry = entries.get(slug)
    if (!entry) {
      entry = { slug, name: releaseName, headline: null, variants: [] }
      entries.set(slug, entry)
    }
    entry.variants.push({ fullName, shortName, suffix, score })
  }
  return entries
}

/**
 * Parse the headline release list embedded in a model page.
 * Shape: {"slug":S,"name":N,"releaseDate":"...","intelligenceIndex":<number|null>,...}
 */
export function parseModelPage(html) {
  const text = unescapeHtml(html)
  const re = /"slug":"([^"]+)","name":"([^"]+)","releaseDate":"[^"]*","intelligenceIndex":([0-9.]+|null)/g
  const entries = new Map()
  for (const m of text.matchAll(re)) {
    const [, slug, name, value] = m
    if (value === "null") continue
    const score = Number(value)
    if (!Number.isFinite(score)) continue
    entries.set(slug, { slug, name, headline: score, variants: [] })
  }
  return entries
}

/**
 * Parse full model objects (present on /models and on individual model
 * pages). Shape: {"slug":VariantSlug,"name":Full,"shortName":Short,
 * "suffix":"Max"|null, ... "release":{"slug":S,"name":N}, ...
 * "intelligenceIndex":<number|null>, ...}
 * This is the only pattern that carries scores for models outside the
 * current leaderboard embeds, on their own model pages.
 */
export function parseModelObjects(html) {
  const text = unescapeHtml(html)
  const re = /"slug":"([^"]+)","name":"([^"]+)","shortName":"([^"]+)","suffix":("[^"]*"|null),([\s\S]{0,1600}?)"intelligenceIndex":([0-9.]+|null)/g
  const entries = new Map()
  for (const m of text.matchAll(re)) {
    const [, , fullName, shortName, suffixRaw, segment, value] = m
    if (segment.includes('"shortName":"')) continue // crossed into next object
    if (value === "null") continue
    const rel = segment.match(/"release":\{"slug":"([^"]+)","name":"([^"]+)"/)
    if (!rel) continue
    const score = Number(value)
    if (!Number.isFinite(score)) continue
    const [, slug, releaseName] = rel
    const suffix = suffixRaw === "null" ? null : suffixRaw.replace(/"/g, "")
    let entry = entries.get(slug)
    if (!entry) {
      entry = { slug, name: releaseName, headline: null, variants: [] }
      entries.set(slug, entry)
    }
    entry.variants.push({ fullName, shortName, suffix, score })
  }
  return entries
}

/** Parse a page with every known pattern and merge the results. */
export function parseAnyPage(html) {
  return mergeEntries(parseLeaderboardPage(html), parseModelPage(html), parseModelObjects(html))
}

export function mergeEntries(...maps) {
  const merged = new Map()
  for (const map of maps) {
    if (!map) continue
    for (const [slug, entry] of map) {
      const existing = merged.get(slug)
      if (!existing) {
        merged.set(slug, {
          slug,
          name: entry.name,
          headline: entry.headline ?? null,
          variants: [...(entry.variants ?? [])],
        })
        continue
      }
      if (existing.headline == null && entry.headline != null) existing.headline = entry.headline
      const seen = new Set(existing.variants.map((v) => slugify(v.shortName)))
      for (const v of entry.variants ?? []) {
        if (!seen.has(slugify(v.shortName))) existing.variants.push(v)
      }
    }
  }
  return merged
}

/** Extract canonical model slugs from sitemap.xml content. */
export function parseSitemap(xml) {
  const slugs = new Set()
  for (const m of String(xml).matchAll(/<loc>https:\/\/artificialanalysis\.ai\/models\/([a-z0-9-]+)<\/loc>/g)) {
    slugs.add(m[1])
  }
  return [...slugs]
}

// ---------------------------------------------------------------------------
// Index + matching
// ---------------------------------------------------------------------------

export function buildIndex(cacheOrEntries) {
  const entries = Array.isArray(cacheOrEntries) ? cacheOrEntries : (cacheOrEntries?.entries ?? [])
  const index = {
    bySlug: new Map(),
    variantByName: new Map(), // slugify(fullName|shortName) -> variant score
    coreGroups: new Map(), // coreKey -> Map<slug, entry>
    brandlessGroups: new Map(), // coreKey without first (brand) token -> Map<slug, entry>
    strippedGroups: new Map(), // coreKey with trailing ".0" removed -> Map<slug, entry>
  }
  const addTo = (map, key, entry) => {
    if (!key) return
    let group = map.get(key)
    if (!group) map.set(key, (group = new Map()))
    group.set(entry.slug, entry)
  }
  for (const entry of entries) {
    if (!entry?.slug) continue
    index.bySlug.set(entry.slug, entry)
    for (const v of entry.variants ?? []) {
      if (typeof v.score !== "number") continue
      if (v.fullName) index.variantByName.set(slugify(v.fullName), v.score)
      if (v.shortName) index.variantByName.set(slugify(v.shortName), v.score)
    }
    for (const source of [entry.slug, entry.name]) {
      const tokens = coreTokens(source)
      addTo(index.coreGroups, tokens.join("-"), entry)
      addTo(index.strippedGroups, tokens.join("-"), entry)
      addTo(index.strippedGroups, stripTrailingZeroPair(tokens).join("-"), entry)
      // Brand-less key, e.g. "tencent-hy4-flash" -> "hy4-flash", for provider
      // IDs that drop the creator prefix.
      const rest = tokens.slice(1)
      if (rest.length >= 2 || (rest.length === 1 && rest[0].length >= 3)) {
        addTo(index.brandlessGroups, rest.join("-"), entry)
        addTo(index.strippedGroups, stripTrailingZeroPair(rest).join("-"), entry)
      }
    }
  }
  return index
}

function pickScore(entry, idText, nameText) {
  const effort = detectEffort(`${idText} ${nameText}`)
  if (effort) {
    const variant = (entry.variants ?? []).find((v) => variantEffort(v) === effort)
    if (variant && typeof variant.score === "number") return variant.score
  }
  if (typeof entry.headline === "number") return entry.headline
  // No headline: AA headlines the max-effort variant when one exists.
  const maxVariant = (entry.variants ?? []).find(
    (v) => variantEffort(v) === "max" && typeof v.score === "number",
  )
  if (maxVariant) return maxVariant.score
  const scores = (entry.variants ?? []).map((v) => v.score).filter((s) => typeof s === "number")
  return scores.length ? Math.max(...scores) : undefined
}

/**
 * Match an OpenCode model ({id, name}) to an Artificial Analysis score.
 * Returns {slug, score} with score rounded to an integer, or undefined.
 */
export function matchModel(model, index) {
  if (!index || !model) return undefined
  const idLast = lastIdSegment(model.id)
  const name = String(model.name ?? "")

  const finish = (entry) => {
    const raw = pickScore(entry, idLast, name)
    return typeof raw === "number" ? { slug: entry.slug, score: Math.round(raw) } : undefined
  }

  // 1. Exact release-slug match on the model ID.
  const byIdSlug = index.bySlug.get(slugify(idLast))
  if (byIdSlug) return finish(byIdSlug)

  // 2. Exact variant-name match on the display name ("... (max)").
  const variantScore = index.variantByName.get(slugify(name))
  if (typeof variantScore === "number") {
    let slug
    for (const e of index.bySlug.values()) {
      if ((e.variants ?? []).some((v) => typeof v.score === "number" && Math.round(v.score) === variantScore)) { slug = e.slug; break }
    }
    return { slug, score: Math.round(variantScore) }
  }

  // 3. Core-token match (handles date codes like 1017, -free/-latest junk,
  //    and "4.1" vs "4-1" spelling differences).
  for (const text of [idLast, name]) {
    const group = index.coreGroups.get(coreKey(text))
    if (!group?.size) continue
    if (group.size === 1) return finish([...group.values()][0])
    const mine = numericTokens(text)
    const candidates = [...group.values()].map((entry) => {
      const theirs = numericTokens(entry.slug)
      const numericOverlap = theirs.filter((t) => mine.includes(t)).length - theirs.filter((t) => !mine.includes(t)).length
      return { entry, numericOverlap, headline: entry.headline ?? -1 }
    })
    candidates.sort((a, b) => b.numericOverlap - a.numericOverlap || b.headline - a.headline)
    if (candidates[0]) return finish(candidates[0].entry)
  }

  // 4. Brand-less core match: provider ID drops the creator token
  //    ("hy4-flash" vs AA "tencent-hy4-flash"). Unique candidates only.
  for (const text of [idLast, name]) {
    const group = index.brandlessGroups?.get(coreKey(text))
    if (group?.size === 1) return finish([...group.values()][0])
  }

  // 5. Trailing ".0" version noise: "Ergo 1.0" vs AA "amazon-ergo".
  for (const text of [idLast, name]) {
    const tokens = coreTokens(text)
    const key = stripTrailingZeroPair(tokens).join("-")
    if (key === tokens.join("-")) continue // nothing stripped
    const group = index.strippedGroups?.get(key)
    if (group?.size === 1) return finish([...group.values()][0])
  }

  // 6. "-latest" aliases (e.g. OpenRouter "~google/gemini-hydrogen-latest"):
  //    token sequences may differ only by numeric version tokens inserted
  //    or dropped. Unique candidate, and the shared non-numeric tokens must
  //    not be a single generic brand.
  const isLatest = slugify(`${idLast} ${name}`).split("-").includes("latest")
  if (isLatest) {
    const userTokenSets = [coreTokens(idLast), coreTokens(name)].filter((t) => t.length)
    const candidates = []
    for (const entry of index.bySlug.values()) {
      const entryTokenSets = [
        coreTokens(entry.slug),
        coreTokens(entry.name),
        coreTokens(entry.slug).slice(1),
      ].filter((t) => t.length)
      let ok = false
      for (const u of userTokenSets) {
        for (const e of entryTokenSets) {
          if (isNumericSubsequence(u, e)) {
            const common = u.filter((t) => !/^\d+$/.test(t))
            if (common.length >= 2 || (common.length === 1 && !GENERIC_TOKENS.has(common[0]))) ok = true
          }
        }
      }
      if (ok) candidates.push(entry)
    }
    if (candidates.length === 1) return finish(candidates[0])
  }

  return undefined
}

// ---------------------------------------------------------------------------
// Candidate AA slugs for a model with no score yet (for page fetching)
// ---------------------------------------------------------------------------

export function buildSitemapMaps(slugs) {
  const slugSet = new Set(slugs)
  const byCore = new Map()
  const byBrandless = new Map()
  const byStripped = new Map()
  const add = (map, key, slug) => {
    if (!key) return
    let set = map.get(key)
    if (!set) map.set(key, (set = new Set()))
    set.add(slug)
  }
  for (const slug of slugs) {
    const tokens = coreTokens(slug)
    add(byCore, tokens.join("-"), slug)
    add(byStripped, tokens.join("-"), slug)
    add(byStripped, stripTrailingZeroPair(tokens).join("-"), slug)
    const rest = tokens.slice(1)
    if (rest.length >= 2 || (rest.length === 1 && rest[0].length >= 3)) {
      add(byBrandless, rest.join("-"), slug)
      add(byStripped, stripTrailingZeroPair(rest).join("-"), slug)
    }
  }
  return { slugSet, byCore, byBrandless, byStripped }
}

export function candidateSlugsForModel(model, sitemapMaps) {
  if (!sitemapMaps) return []
  const out = new Set()
  const idLast = lastIdSegment(model.id)
  const name = String(model.name ?? "")
  const direct = slugify(idLast)
  if (sitemapMaps.slugSet.has(direct)) out.add(direct)
  for (const text of [idLast, name]) {
    const tokens = coreTokens(text)
    const keys = [
      tokens.join("-"),
      stripTrailingZeroPair(tokens).join("-"),
    ]
    for (const key of keys) {
      for (const slug of sitemapMaps.byCore.get(key) ?? []) out.add(slug)
      for (const slug of sitemapMaps.byBrandless.get(key) ?? []) out.add(slug)
      for (const slug of sitemapMaps.byStripped.get(key) ?? []) out.add(slug)
    }
  }
  return [...out]
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

async function fetchText(url) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "user-agent": "opencode-aa-scores/1.0 (+https://opencode.ai)",
        accept: "text/html",
      },
    })
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
    return await res.text()
  } finally {
    clearTimeout(timer)
  }
}

async function fetchBulkScores() {
  const maps = []
  try {
    maps.push(parseAnyPage(await fetchText(LEADERBOARD_URL)))
  } catch {}
  // Model pages all embed the same headline list; first success wins.
  for (const url of MODEL_PAGE_URLS) {
    try {
      const parsed = parseAnyPage(await fetchText(url))
      if (parsed.size > 0) {
        maps.push(parsed)
        break
      }
    } catch {
      // try next candidate slug
    }
  }
  const merged = mergeEntries(...maps)
  return [...merged.values()].filter((e) => e.headline != null || e.variants.length > 0)
}

async function fetchModelPageScore(slug) {
  const parsed = parseAnyPage(await fetchText(`${BASE}/models/${slug}`))
  return parsed.get(slug) ?? null
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

function stripExistingScore(name) {
  return String(name)
    .replace(/\s*\[(?:AA\s*)?\d+(?:\.\d+)?(?:\s*score)?\]\s*$/i, "")
    .trim()
}

export default Plugin.define({
  id: "aa-scores",
  async setup(ctx) {
    const options = ctx.options ?? {}
    const ttlMs = (typeof options.ttlHours === "number" ? options.ttlHours : DEFAULT_TTL_HOURS) * 3_600_000
    const format = typeof options.format === "string" && options.format ? options.format : DEFAULT_FORMAT

    const storageGet = async (key) => {
      try {
        return await ctx.storage.get(key)
      } catch {
        return undefined
      }
    }
    const storageSet = async (key, value) => {
      try {
        await ctx.storage.set(key, value)
      } catch {}
    }

    let bulkCache = (await storageGet(BULK_CACHE_KEY)) ?? (await storageGet(LEGACY_CACHE_KEY)) ?? null
    let pagesCache = (await storageGet(PAGES_CACHE_KEY)) ?? {}
    let sitemapCache = (await storageGet(SITEMAP_CACHE_KEY)) ?? null

    const currentEntries = () => {
      const merged = mergeEntries(
        new Map((bulkCache?.entries ?? []).map((e) => [e.slug, e])),
        new Map(Object.values(pagesCache).map((p) => p?.entry).filter(Boolean).map((e) => [e.slug, e])),
      )
      return [...merged.values()]
    }
    let index = buildIndex(currentEntries())

    // Snapshot of registered models from the transform editor. The editor list
    // is empty during initial registration and populated on the first
    // post-build replay, so enrichment is (re)triggered from the callback.
    let knownModels = []
    let enrichPages = null

    await ctx.model.transform((editor) => {
      knownModels = editor.list().map((m) => ({ id: m.id, name: m.name, providerID: m.providerID }))
      // The editor list is empty during initial registration and populated on
      // the first post-build replay; (re)trigger enrichment whenever a real
      // snapshot arrives. enrichPages guards against concurrent runs.
      if (knownModels.length) queueMicrotask(() => void enrichPages?.())
      for (const model of editor.list()) {
        try {
          const match = matchModel(model, index)
          if (!match || typeof match.score !== "number") continue
          editor.update(model.providerID, model.id, (draft) => {
            const base = stripExistingScore(draft.name ?? model.name ?? model.id)
            draft.name = format.includes("{name}")
              ? format.replaceAll("{name}", base).replaceAll("{score}", String(match.score))
              : `${base} ${format.replaceAll("{score}", String(match.score))}`
          })
        } catch {
          // never break the model registry because of a rename
        }
      }
    })

    let lastReload = 0
    const reloadSoon = (force = false) => {
      const now = Date.now()
      if (!force && now - lastReload < 8_000) return
      lastReload = now
      index = buildIndex(currentEntries())
      void ctx.model.reload().catch(() => {})
    }

    // --- bulk refresh ------------------------------------------------------
    let refreshingBulk = false
    const refreshBulk = async () => {
      if (refreshingBulk) return
      refreshingBulk = true
      try {
        const entries = await fetchBulkScores()
        if (!entries.length) return
        bulkCache = { fetchedAt: Date.now(), entries }
        await storageSet(BULK_CACHE_KEY, bulkCache)
        reloadSoon(true)
      } catch {
        // offline / site changed: keep cached (or no) scores
      } finally {
        refreshingBulk = false
      }
    }

    // --- per-model page enrichment ----------------------------------------
    let enriching = false
    enrichPages = async () => {
      if (enriching) return
      enriching = true
      try {
        if (!sitemapCache?.fetchedAt || Date.now() - sitemapCache.fetchedAt > SITEMAP_TTL_MS) {
          try {
            const slugs = parseSitemap(await fetchText(SITEMAP_URL))
            if (slugs.length) {
              sitemapCache = { fetchedAt: Date.now(), slugs }
              await storageSet(SITEMAP_CACHE_KEY, sitemapCache)
            }
          } catch {}
        }
        if (!sitemapCache?.slugs?.length) return
        const maps = buildSitemapMaps(sitemapCache.slugs)

        const models = knownModels
        if (!models.length) return

        const now = Date.now()
        const wanted = new Set()
        for (const model of models) {
          try {
            if (matchModel(model, index)) continue
            for (const slug of candidateSlugsForModel(model, maps)) wanted.add(slug)
          } catch {
            // ignore a single unmatchable model
          }
        }
        const queue = [...wanted].filter((slug) => {
          const cached = pagesCache[slug]
          return !cached || now - cached.fetchedAt > PAGE_TTL_MS
        }).slice(0, MAX_PAGE_FETCHES)
        if (!queue.length) return

        let cursor = 0
        let dirty = 0
        const worker = async () => {
          while (cursor < queue.length) {
            const slug = queue[cursor++]
            let entry = null
            let fetched = false
            try {
              entry = await fetchModelPageScore(slug)
              fetched = true
            } catch {
              // Transient failure (offline, rate limit): do not cache, retry later.
            }
            if (!fetched) continue
            pagesCache[slug] = { fetchedAt: Date.now(), entry }
            if (entry) reloadSoon()
            if (++dirty >= 5) {
              dirty = 0
              await storageSet(PAGES_CACHE_KEY, pagesCache)
            }
          }
        }
        await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT, queue.length) }, worker))
        await storageSet(PAGES_CACHE_KEY, pagesCache)
        reloadSoon(true)
      } catch {
        // enrichment is best-effort; bulk scores still apply
      } finally {
        enriching = false
      }
    }

    const kickoff = async () => {
      if (!bulkCache?.fetchedAt || Date.now() - bulkCache.fetchedAt > ttlMs) {
        await refreshBulk()
      }
      await enrichPages()
    }
    void kickoff()

    const timer = setInterval(() => void kickoff(), ttlMs)
    if (typeof timer.unref === "function") timer.unref()
    return () => clearInterval(timer)
  },
})
