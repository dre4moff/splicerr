import { querySplice, SamplesSearch } from "$lib/splice/api"
import { refreshSampleUrl } from "./collections.svelte"
import { descrambleSample } from "$lib/splice/descrambler"
import type {
    AssetCategorySlug,
    AssetSortType,
    ChordType,
    Key,
    PackAsset,
    SampleAsset,
    SamplesSearchResponse,
    SortOrder,
    TagSummaryEntry,
    AssetTag,
} from "$lib/splice/types"
import { globalAudio } from "./audio.svelte"
import { loading, beginSampleOperation, endSampleOperation } from "./loading.svelte"
import {
    fastFetchBytes,
    FastFetchHttpError,
    getSampleAudioUrl,
} from "./fast-fetch"
import { semitonesFor } from "./transpose.svelte"
import { decodeAudioFromArrayBuffer, decodeAudioFromURL } from "./wav"
import {
    isAudioRenderWorkerIdle,
    renderAudioBufferToWav,
} from "$lib/shared/audio-render-worker-client"

import { normalizeSearchQuery } from "./search"

import { stretchProfileFor, renderProfileKey } from "./stretch-profile.svelte"

export const DEFAULT_SORT = "relevance"
export const PER_PAGE = 50
const MAX_DESCRAMBLED_BLOBS = 80
const MAX_DESCRAMBLED_BYTES_CACHE = 24
const MAX_TRANSPOSED_BLOBS = 32
const MAX_PREFETCH_CONCURRENCY = 6
const STARTUP_CACHE_KEY = "splicerr:startup_browse_v1"
const STARTUP_CACHE_MAX_AGE_MS = 12 * 60 * 60 * 1000

const descrambledBytesCache = new Map<string, Uint8Array>()
let startupHydrated = false
let startupUserInteracted = false

export function markStartupInteracted() {
    startupUserInteracted = true
}

function isDefaultBrowseState(): boolean {
    return (
        !queryStore.parent_asset_uuid &&
        normalizeSearchQuery(queryStore.query) === "" &&
        queryStore.sort === DEFAULT_SORT &&
        queryStore.order === "DESC" &&
        dataStore.tags.length === 0 &&
        queryStore.asset_category_slug === null &&
        !queryStore.bpm?.trim() &&
        queryStore.min_bpm === null &&
        queryStore.max_bpm === null &&
        queryStore.key === null &&
        queryStore.chord_type === null
    )
}

function saveStartupCache(
    items: SampleAsset[],
    tagSummary: TagSummaryEntry[],
    totalRecords: number,
    totalPages: number
) {
    if (typeof localStorage === "undefined" || items.length === 0) return
    try {
        localStorage.setItem(
            STARTUP_CACHE_KEY,
            JSON.stringify({
                savedAt: Date.now(),
                items: items.slice(0, PER_PAGE),
                tag_summary: tagSummary,
                total_records: totalRecords,
                total_pages: totalPages,
            })
        )
    } catch {
        // ignore quota errors
    }
}

/**
 * Restores the last default Browse snapshot synchronously on app launch
 * (Stale-While-Revalidate) so the list, cached waveforms, and local SSD
 * previews are immediately playable before Cloudflare handshake completes.
 */
export function hydrateStartupCache(): boolean {
    if (
        typeof localStorage === "undefined" ||
        dataStore.sampleAssets.length > 0 ||
        !isDefaultBrowseState()
    ) {
        return false
    }
    try {
        const raw = localStorage.getItem(STARTUP_CACHE_KEY)
        if (!raw) return false
        const parsed = JSON.parse(raw) as {
            savedAt?: number
            items?: SampleAsset[]
            tag_summary?: TagSummaryEntry[]
            total_records?: number
            total_pages?: number
        }
        if (
            !parsed?.savedAt ||
            Date.now() - parsed.savedAt > STARTUP_CACHE_MAX_AGE_MS ||
            !Array.isArray(parsed.items) ||
            parsed.items.length === 0
        ) {
            return false
        }
        dataStore.sampleAssets = parsed.items
        dataStore.tag_summary = Array.isArray(parsed.tag_summary)
            ? parsed.tag_summary
            : []
        dataStore.total_records = parsed.total_records ?? parsed.items.length
        dataStore.total_pages = parsed.total_pages ?? 1
        for (const entry of dataStore.tag_summary) {
            dataStore.tagLabels[entry.tag.uuid] = entry.tag.label
            if (entry.tag.taxonomy) {
                dataStore.tagTaxonomies[entry.tag.uuid] = entry.tag.taxonomy.name
            }
        }
        for (const asset of parsed.items) {
            for (const tag of asset.tags ?? []) {
                dataStore.tagLabels[tag.uuid] = tag.label
            }
        }
        loading.beforeFirstLoad = false
        startupHydrated = true
        startupUserInteracted = false
        return true
    } catch {
        return false
    }
}

export const randomSeed = () =>
    Math.floor(Math.random() * Number.MAX_SAFE_INTEGER).toString()

export const dataStore = $state({
    sampleAssets: [] as SampleAsset[],
    descrambledSamples: new Map<string, string>(),
    // Pitch-shifted preview blobs, keyed by `${uuid}:${semitones}`
    transposedSamples: new Map<string, string>(),
    tags: [] as string[],
    tagLabels: {} as Record<string, string>,
    tagTaxonomies: {} as Record<string, string>,
    tag_summary: [] as TagSummaryEntry[],
    total_records: 0,
    total_pages: 0,
})

const tagCounts = $derived(new Map(dataStore.tag_summary.map((entry) => [entry.tag.uuid, entry.count])))
export function searchTagCount(uuid: string) { return tagCounts.get(uuid) ?? 0 }

export function toggleSearchTag(tag: AssetTag & { taxonomy?: { name: string } | null }) {
    dataStore.tagLabels[tag.uuid] = tag.label
    if (tag.taxonomy) dataStore.tagTaxonomies[tag.uuid] = tag.taxonomy.name
    const index = dataStore.tags.indexOf(tag.uuid)
    if (index >= 0) dataStore.tags.splice(index, 1)
    else {
        // Instrument facets are sound-type choices, not an intersection such
        // as "kick AND snare AND hi-hat". Keep genre/character filters intact.
        if (dataStore.tagTaxonomies[tag.uuid] === "Instrument") {
            dataStore.tags = dataStore.tags.filter((uuid) => dataStore.tagTaxonomies[uuid] !== "Instrument")
        }
        dataStore.tags.push(tag.uuid)
    }
    return fetchAssets()
}

export const keys = [
    "C",
    "C#",
    "D",
    "D#",
    "E",
    "F",
    "F#",
    "G",
    "G#",
    "A",
    "A#",
    "B",
] as const
export const chord_types = ["major", "minor"]

export const queryStore = $state({
    query: "",
    sort: DEFAULT_SORT as AssetSortType,
    random_seed: randomSeed(),
    order: "DESC" as SortOrder,
    page: 1,
    parent_asset_uuid: null as string | null,
    parent_asset_name: null as string | null,
    parent_asset_pack: null as PackAsset | null,
    asset_category_slug: null as AssetCategorySlug | null,
    bpm: null as string | null,
    min_bpm: null as number | null,
    max_bpm: null as number | null,
    key: null as Key | null,
    chord_type: null as ChordType | null,
})

// The query identity is the part of the query that uniquely identifies the returned data
// It is used to determine if the fetched data should replace the current data, be appended to it, or be ignored
const queryIdentity = $derived({
    query: normalizeSearchQuery(queryStore.query),
    sort: queryStore.sort,
    order: queryStore.order,
    random_seed: queryStore.random_seed,
    parent_asset_uuid: queryStore.parent_asset_uuid,
    tags: [...new Set(dataStore.tags)].sort(),
    asset_category_slug: queryStore.asset_category_slug,
    bpm: queryStore.bpm?.trim() || null,
    min_bpm: queryStore.min_bpm,
    max_bpm: queryStore.max_bpm,
    key: queryStore.key,
    chord_type: queryStore.chord_type,
})

export const storeCallbacks = $state({
    onbeforedataupdate: null as (() => void) | null,
    onbeforetagsupdate: null as (() => void) | null,
})

let currentQueryIdentity: string = ""

type PreviousBrowseSnapshot = {
    query: string
    sort: AssetSortType
    order: SortOrder
    random_seed: string
    tags: string[]
    asset_category_slug: AssetCategorySlug | null
    bpm: string | null
    min_bpm: number | null
    max_bpm: number | null
    key: Key | null
    chord_type: ChordType | null
}

let previousBrowseSnapshot: PreviousBrowseSnapshot | null = null

export function openPackSamples(pack: PackAsset | null) {
    if (!pack) return
    if (!queryStore.parent_asset_uuid) {
        previousBrowseSnapshot = {
            query: queryStore.query,
            sort: queryStore.sort,
            order: queryStore.order,
            random_seed: queryStore.random_seed,
            tags: [...dataStore.tags],
            asset_category_slug: queryStore.asset_category_slug,
            bpm: queryStore.bpm,
            min_bpm: queryStore.min_bpm,
            max_bpm: queryStore.max_bpm,
            key: queryStore.key,
            chord_type: queryStore.chord_type,
        }
    }
    const packName = pack.name?.split("/").slice(-1)[0] ?? null
    queryStore.page = 1
    queryStore.query = pack.uuid ? "" : packName?.split(/\s+/)[0] ?? ""
    queryStore.parent_asset_uuid = pack.uuid ?? null
    queryStore.parent_asset_name = packName
    queryStore.parent_asset_pack = $state.snapshot(pack) as PackAsset
    queryStore.sort = pack.uuid ? "popularity" : DEFAULT_SORT
    queryStore.order = "DESC"
    queryStore.random_seed = randomSeed()
    dataStore.tags = []
    queryStore.asset_category_slug = null
    queryStore.bpm = null
    queryStore.min_bpm = null
    queryStore.max_bpm = null
    queryStore.key = null
    queryStore.chord_type = null
    fetchAssets()
}

export function closePackSamples(options?: { restoreBrowse?: boolean }) {
    const snap = options?.restoreBrowse ? previousBrowseSnapshot : null
    previousBrowseSnapshot = null
    queryStore.page = 1
    queryStore.parent_asset_uuid = null
    queryStore.parent_asset_name = null
    queryStore.parent_asset_pack = null
    if (snap) {
        queryStore.query = snap.query
        queryStore.sort = snap.sort
        queryStore.order = snap.order
        queryStore.random_seed = snap.random_seed
        dataStore.tags = snap.tags
        queryStore.asset_category_slug = snap.asset_category_slug
        queryStore.bpm = snap.bpm
        queryStore.min_bpm = snap.min_bpm
        queryStore.max_bpm = snap.max_bpm
        queryStore.key = snap.key
        queryStore.chord_type = snap.chord_type
    } else {
        queryStore.query = ""
        queryStore.sort = DEFAULT_SORT
        queryStore.order = "DESC"
        queryStore.random_seed = randomSeed()
        dataStore.tags = []
        queryStore.asset_category_slug = null
        queryStore.bpm = null
        queryStore.min_bpm = null
        queryStore.max_bpm = null
        queryStore.key = null
        queryStore.chord_type = null
    }
    fetchAssets()
}

async function fetchSampleRawBytes(
    sampleAsset: SampleAsset,
    signal?: AbortSignal
): Promise<Uint8Array> {
    let url = getSampleAudioUrl(sampleAsset)
    if (!url) {
        const refreshed = await refreshSampleUrl(sampleAsset)
        if (refreshed) {
            url = getSampleAudioUrl(sampleAsset)
        }
    }
    if (!url) {
        throw new Error("Sample has no downloadable audio URL")
    }

    try {
        return await fastFetchBytes(url, signal)
    } catch (err) {
        if (signal?.aborted) throw err
        if (err instanceof FastFetchHttpError) {
            // The presigned url likely expired mid-session. Re-resolve it from
            // the parent pack and retry once before giving up.
            const refreshed = await refreshSampleUrl(sampleAsset)
            if (refreshed) {
                const freshUrl = getSampleAudioUrl(sampleAsset)
                if (freshUrl) {
                    return await fastFetchBytes(freshUrl, signal)
                }
            }
            throw new Error(
                `Sample fetch failed (${err.message}) — the CDN url is likely expired`
            )
        }
        throw err
    }
}

function touchMapEntry<T>(map: Map<string, T>, key: string) {
    const value = map.get(key)
    if (value === undefined) return value

    map.delete(key)
    map.set(key, value)
    return value
}

function trimDescrambledCache() {
    for (const [uuid, blobURL] of dataStore.descrambledSamples) {
        if (dataStore.descrambledSamples.size <= MAX_DESCRAMBLED_BLOBS) break
        if (uuid === globalAudio.currentAsset?.uuid) continue

        dataStore.descrambledSamples.delete(uuid)
        window.URL.revokeObjectURL(blobURL)
        console.info("🧹 Trimmed descrambled sample blob")
    }
}

function trimTransposedCache() {
    for (const [key, blobURL] of dataStore.transposedSamples) {
        if (dataStore.transposedSamples.size <= MAX_TRANSPOSED_BLOBS) break
        if (key.startsWith(`${globalAudio.currentAsset?.uuid}:`)) continue

        dataStore.transposedSamples.delete(key)
        window.URL.revokeObjectURL(blobURL)
        console.info("🧹 Trimmed transposed sample blob")
    }
}

let latestFetch = 0
let activeSearch: { key: string; promise: Promise<void> } | null = null
let retryPage: { identity: string; page: number } | null = null

type CachedQueryResult = {
    items: SampleAsset[]
    tag_summary: TagSummaryEntry[]
    total_records: number
    total_pages: number
    cachedAt: number
}
const MAX_CACHED_QUERY_RESULTS = 8
const QUERY_CACHE_TTL_MS = 5 * 60 * 1000
const queryResultCache = new Map<string, CachedQueryResult>()

function storeQueryResultCache(identity: string, entry: CachedQueryResult) {
    queryResultCache.delete(identity)
    queryResultCache.set(identity, entry)
    while (queryResultCache.size > MAX_CACHED_QUERY_RESULTS) {
        const oldest = queryResultCache.keys().next().value
        if (oldest !== undefined) queryResultCache.delete(oldest)
        else break
    }
}

export function fetchAssets(options?: {
    preserveScroll?: boolean
    preferCache?: boolean
}) {
    const identity = JSON.stringify(queryIdentity)
    const page = identity !== currentQueryIdentity ? 1 : retryPage?.identity === identity ? retryPage.page : queryStore.page

    if (options?.preferCache && page === 1) {
        const cached = queryResultCache.get(identity)
        if (cached && Date.now() - cached.cachedAt < QUERY_CACHE_TTL_MS) {
            latestFetch++
            dataStore.sampleAssets = cached.items
            dataStore.tag_summary = cached.tag_summary
            dataStore.total_records = cached.total_records
            dataStore.total_pages = cached.total_pages
            currentQueryIdentity = identity
            queryStore.page = 1
            retryPage = null
            loading.assets = false
            loading.beforeFirstLoad = false
            loading.fetchError = null
            return Promise.resolve()
        }
    }

    const key = `${identity}:${page}`
    if (activeSearch?.key === key) return activeSearch.promise
    const promise = runFetchAssets(options?.preserveScroll ?? false).finally(() => {
        if (activeSearch?.promise === promise) activeSearch = null
    })
    activeSearch = { key, promise }
    return promise
}

export function fetchNextPage() {
    if (loading.assets || loading.beforeFirstLoad || loading.fetchError) return
    if (JSON.stringify(queryIdentity) !== currentQueryIdentity) return
    if (queryStore.page >= dataStore.total_pages) return
    queryStore.page++
    return fetchAssets()
}

async function runFetchAssets(preserveScroll = false) {
    const identityBeforeFetch = JSON.stringify(queryIdentity)
    const identity = JSON.parse(identityBeforeFetch)
    const replacingQuery = identityBeforeFetch !== currentQueryIdentity
    if (replacingQuery) {
        queryStore.page = 1
        retryPage = null
        if (!preserveScroll) {
            storeCallbacks.onbeforedataupdate?.()
        }
    }
    const page = retryPage?.identity === identityBeforeFetch ? retryPage.page : queryStore.page
    const request = ++latestFetch
    const isCurrent = () => request === latestFetch &&
        identityBeforeFetch === JSON.stringify(queryIdentity)
    loading.assets = true
    try {
        const response = await querySplice(SamplesSearch, {
            ...identity,
            parent_asset_type: identity.parent_asset_uuid ? "pack" : null,
            page,
            limit: PER_PAGE,
        })
        if (!isCurrent()) return
        const searchResult = (response as SamplesSearchResponse | null)?.data?.assetsSearch
        if (!searchResult) throw new Error("Splice did not return search results")

        const replace = replacingQuery || page === 1
        const seen = new Set(replace ? [] : dataStore.sampleAssets.map((asset) => asset.uuid))
        const incoming = searchResult.items.filter((asset) => {
            if (seen.has(asset.uuid)) return false
            seen.add(asset.uuid)
            return true
        })
        if (replace) {
            if (startupHydrated && startupUserInteracted && isDefaultBrowseState()) {
                // User already clicked or scrolled the hydrated startup snapshot:
                // refresh signed file URLs in-place so nothing jumps under their cursor.
                const freshByUuid = new Map(incoming.map((a) => [a.uuid, a]))
                for (const existing of dataStore.sampleAssets) {
                    const fresh = freshByUuid.get(existing.uuid)
                    if (fresh?.files?.length) {
                        existing.files = fresh.files
                    }
                }
            } else {
                // Keep recently cached preview blobs up to MAX_DESCRAMBLED_BLOBS so
                // navigating into a pack and back stays instant.
                // Deduplicate INSIDE the new result, never against the previous query.
                dataStore.sampleAssets = incoming
            }
            startupHydrated = false
        } else {
            dataStore.sampleAssets.push(...incoming)
        }
        currentQueryIdentity = identityBeforeFetch
        queryStore.page = page
        retryPage = null
        dataStore.total_records = searchResult.response_metadata.records
        dataStore.total_pages = searchResult.items.length === 0 ? page : searchResult.pagination_metadata.totalPages
        if (page === 1 && incoming.length > 0) {
            storeQueryResultCache(identityBeforeFetch, {
                items: [...dataStore.sampleAssets],
                tag_summary: [...searchResult.tag_summary],
                total_records: dataStore.total_records,
                total_pages: dataStore.total_pages,
                cachedAt: Date.now(),
            })
        }
        if (page === 1 && isDefaultBrowseState() && incoming.length > 0) {
            saveStartupCache(
                incoming,
                searchResult.tag_summary,
                dataStore.total_records,
                dataStore.total_pages
            )
        }
        for (const entry of searchResult.tag_summary) {
            dataStore.tagLabels[entry.tag.uuid] = entry.tag.label
            if (entry.tag.taxonomy) dataStore.tagTaxonomies[entry.tag.uuid] = entry.tag.taxonomy.name
        }
        for (const asset of incoming) {
            for (const tag of asset.tags) dataStore.tagLabels[tag.uuid] = tag.label
        }
        storeCallbacks.onbeforetagsupdate?.()
        // Keep active filters removable even when their intersection is empty.
        const returnedTags = new Set(searchResult.tag_summary.map((entry) => entry.tag.uuid))
        dataStore.tag_summary = [
            ...dataStore.tag_summary.filter((entry) => dataStore.tags.includes(entry.tag.uuid) && !returnedTags.has(entry.tag.uuid))
                .map((entry) => ({ ...entry, count: 0 })),
            ...searchResult.tag_summary,
        ]
        loading.beforeFirstLoad = false
        loading.fetchError = null
    } catch (error) {
        if (!isCurrent()) return
        loading.fetchError = error instanceof Error ? error : new Error(String(error))
        // A failed next-page fetch must be retryable, not skip that page next time.
        if (page > 1) {
            queryStore.page = page - 1
            retryPage = { identity: identityBeforeFetch, page }
        }
    } finally {
        if (request === latestFetch) loading.assets = false
    }
}

const previewDownloads = new Map<string, Promise<string>>()

export function getDescrambledSampleURL(
    sampleAsset: SampleAsset,
    options?: { silent?: boolean }
): Promise<string> {
    const existingBlobURL = touchMapEntry(
        dataStore.descrambledSamples,
        sampleAsset.uuid
    )
    if (existingBlobURL) {
        return Promise.resolve(existingBlobURL)
    }
    const existing = previewDownloads.get(sampleAsset.uuid)
    if (existing) {
        if (options?.silent) return existing
        beginSampleOperation(sampleAsset.uuid)
        return existing.finally(() => endSampleOperation(sampleAsset.uuid))
    }
    const pending = loadDescrambledSampleURL(sampleAsset, options?.silent ?? false).finally(() => {
        previewDownloads.delete(sampleAsset.uuid)
    })
    previewDownloads.set(sampleAsset.uuid, pending)
    return pending
}

async function loadDescrambledSampleURL(sampleAsset: SampleAsset, silent: boolean) {
    if (!silent) beginSampleOperation(sampleAsset.uuid)

    // A failing fetch/descramble must still clear the loading flag, otherwise the
    // sample stays stuck "loading" forever (endless spinner) and every later play
    // bails out early. This bites samples in a collection whose cached CDN url has
    // expired and couldn't be refreshed (see refreshCollectionUrls).
    try {
        const data = await fetchSampleRawBytes(sampleAsset)

        const descrambledData = descrambleSample(data)

        descrambledBytesCache.delete(sampleAsset.uuid)
        descrambledBytesCache.set(sampleAsset.uuid, descrambledData)
        while (descrambledBytesCache.size > MAX_DESCRAMBLED_BYTES_CACHE) {
            const oldest = descrambledBytesCache.keys().next().value
            if (oldest !== undefined) descrambledBytesCache.delete(oldest)
            else break
        }

        const blob = new Blob([descrambledData], {
            type: "audio/mp3",
        })

        const blobURL = window.URL.createObjectURL(blob)

        dataStore.descrambledSamples.set(sampleAsset.uuid, blobURL)
        trimDescrambledCache()

        console.info("🔗 Created descrambled sample blob")

        return blobURL
    } finally {
        if (!silent) endSampleOperation(sampleAsset.uuid)
    }
}

export async function getDescrambledSampleBytes(
    sampleAsset: SampleAsset,
    signal?: AbortSignal
) {
    const throwIfAborted = () => {
        if (signal?.aborted) {
            throw new DOMException("Sample fetch cancelled", "AbortError")
        }
    }

    beginSampleOperation(sampleAsset.uuid)

    try {
        throwIfAborted()
        const data = await fetchSampleRawBytes(sampleAsset, signal)
        throwIfAborted()
        return descrambleSample(data)
    } finally {
        endSampleOperation(sampleAsset.uuid)
    }
}

export function freeDescrambledSample(uuid: string) {
    descrambledBytesCache.delete(uuid)
    // Free any pitch-shifted variants of this sample first
    for (const key of [...dataStore.transposedSamples.keys()]) {
        if (key.startsWith(`${uuid}:`)) {
            window.URL.revokeObjectURL(dataStore.transposedSamples.get(key)!)
            dataStore.transposedSamples.delete(key)
        }
    }

    const existingBlobURL = dataStore.descrambledSamples.get(uuid)
    if (!existingBlobURL) return false

    dataStore.descrambledSamples.delete(uuid)
    window.URL.revokeObjectURL(existingBlobURL)
    console.info("⛓️‍💥 Freed descrambled sample")

    return true
}

/**
 * Returns a blob URL of the sample pitch-shifted by `semitones`,
 * rendering and caching it on first use.
 */
const previewRenders = new Map<string, Promise<string>>()

export function getTransposedSampleURL(
    sampleAsset: SampleAsset,
    semitones: number,
    options?: { silent?: boolean }
): Promise<string> {
    const key = `${sampleAsset.uuid}:${semitones}:${renderProfileKey(sampleAsset)}`
    const existingBlob = touchMapEntry(dataStore.transposedSamples, key)
    if (existingBlob) {
        return Promise.resolve(existingBlob)
    }
    const existing = previewRenders.get(key)
    if (existing) {
        if (options?.silent) return existing
        beginSampleOperation(sampleAsset.uuid)
        return existing.finally(() => endSampleOperation(sampleAsset.uuid))
    }
    const profile = stretchProfileFor(sampleAsset)
    const pending = loadTransposedSampleURL(
        sampleAsset,
        semitones,
        key,
        profile,
        options?.silent ?? false
    ).finally(() => {
        previewRenders.delete(key)
    })
    previewRenders.set(key, pending)
    return pending
}

async function loadTransposedSampleURL(
    sampleAsset: SampleAsset,
    semitones: number,
    cacheKey: string,
    profile: ReturnType<typeof stretchProfileFor>,
    silent: boolean
) {
    if (!silent) beginSampleOperation(sampleAsset.uuid)

    try {
        const descrambledURL = await getDescrambledSampleURL(sampleAsset, { silent })
        const cachedBytes = descrambledBytesCache.get(sampleAsset.uuid)
        const buffer = cachedBytes
            ? await decodeAudioFromArrayBuffer(
                  cachedBytes.buffer.slice(
                      cachedBytes.byteOffset,
                      cachedBytes.byteOffset + cachedBytes.byteLength
                  )
              )
            : await decodeAudioFromURL(descrambledURL)
        const { wavData } = await renderAudioBufferToWav(buffer, {
            semitones,
            profile,
            tempoRatio: 1,
            trimStartSeconds: 0,
            maxDurationSeconds: null,
            priority: silent ? "background" : "high",
        })
        const blobURL = window.URL.createObjectURL(
            new Blob([wavData], { type: "audio/wav" })
        )
        dataStore.transposedSamples.set(cacheKey, blobURL)
        trimTransposedCache()
        console.info(`🎚️ Created transposed sample blob (${semitones} st)`)
        return blobURL
    } finally {
        if (!silent) endSampleOperation(sampleAsset.uuid)
    }
}

/** Picks the right playback URL for a sample given the current transpose settings. */
export async function getPlaybackSampleURL(
    sampleAsset: SampleAsset,
    options?: { silent?: boolean }
) {
    const semitones = semitonesFor(sampleAsset)
    if (!semitones) return await getDescrambledSampleURL(sampleAsset, options)
    return await getTransposedSampleURL(sampleAsset, semitones, options)
}

let activePrefetches = 0
let prefetchResumeTimer: ReturnType<typeof setTimeout> | null = null
let visiblePrefetchQueue: SampleAsset[] = []

function drainPrefetchQueue() {
    if (visiblePrefetchQueue.length === 0) return
    if (loading.samplesCount > 0) {
        if (prefetchResumeTimer === null) {
            prefetchResumeTimer = setTimeout(() => {
                prefetchResumeTimer = null
                drainPrefetchQueue()
            }, 40)
        }
        return
    }
    while (
        activePrefetches < MAX_PREFETCH_CONCURRENCY &&
        visiblePrefetchQueue.length > 0 &&
        loading.samplesCount === 0
    ) {
        const next = visiblePrefetchQueue.shift()!
        if (
            !next?.uuid ||
            dataStore.descrambledSamples.has(next.uuid) ||
            previewDownloads.has(next.uuid)
        ) {
            continue
        }
        activePrefetches++
        void getDescrambledSampleURL(next, { silent: true })
            .catch(() => {})
            .finally(() => {
                activePrefetches = Math.max(0, activePrefetches - 1)
                drainPrefetchQueue()
            })
    }
}

/**
 * Warms the in-memory MP3 preview blob cache without writing anything to disk,
 * flashing loading spinners, or queueing heavy Web Worker pitch-shift jobs,
 * so clicking/auditioning starts immediately even when Transpose is enabled.
 */
export function prefetchSamplePreview(sampleAsset: SampleAsset) {
    if (
        !sampleAsset?.uuid ||
        dataStore.descrambledSamples.has(sampleAsset.uuid) ||
        previewDownloads.has(sampleAsset.uuid)
    ) {
        return
    }
    if (activePrefetches >= MAX_PREFETCH_CONCURRENCY) {
        // Put high-intent hover/next-row sample at the front of the queue.
        visiblePrefetchQueue = [
            sampleAsset,
            ...visiblePrefetchQueue.filter((s) => s.uuid !== sampleAsset.uuid),
        ].slice(0, 12)
        drainPrefetchQueue()
        return
    }
    activePrefetches++
    void getDescrambledSampleURL(sampleAsset, { silent: true })
        .catch(() => {})
        .finally(() => {
            activePrefetches = Math.max(0, activePrefetches - 1)
            drainPrefetchQueue()
        })
}

/**
 * High-intent preview warmer (hover, mousedown, or next-row during playback):
 * warms the MP3 immediately and, when Transpose is active, also pre-renders
 * the transposed WAV on the warm Signalsmith worker so clicking plays in ~0ms.
 */
export function prefetchPlaybackPreview(
    sampleAsset: SampleAsset,
    options: { eager?: boolean } = {}
) {
    if (!sampleAsset?.uuid) return
    const semitones = semitonesFor(sampleAsset)
    const eager = options.eager ?? false

    if (!semitones) {
        prefetchSamplePreview(sampleAsset)
        return
    }

    const transposeKey = `${sampleAsset.uuid}:${semitones}:${renderProfileKey(sampleAsset)}`
    if (
        dataStore.transposedSamples.has(transposeKey) ||
        previewRenders.has(transposeKey)
    ) {
        return
    }

    const startTranspose = () => {
        if (
            dataStore.transposedSamples.has(transposeKey) ||
            previewRenders.has(transposeKey)
        ) {
            return
        }
        if (!eager && (loading.samplesCount > 0 || !isAudioRenderWorkerIdle())) {
            return
        }
        void getTransposedSampleURL(sampleAsset, semitones, { silent: true }).catch(
            () => {}
        )
    }

    if (dataStore.descrambledSamples.has(sampleAsset.uuid)) {
        startTranspose()
        return
    }

    if (eager) {
        void getDescrambledSampleURL(sampleAsset, { silent: true })
            .then(startTranspose)
            .catch(() => {})
        return
    }

    if (activePrefetches >= MAX_PREFETCH_CONCURRENCY) {
        prefetchSamplePreview(sampleAsset)
        return
    }

    activePrefetches++
    void getDescrambledSampleURL(sampleAsset, { silent: true })
        .then(startTranspose)
        .catch(() => {})
        .finally(() => {
            activePrefetches = Math.max(0, activePrefetches - 1)
            drainPrefetchQueue()
        })
}

/**
 * Silently pre-warms the currently visible viewport rows' raw MP3s over the
 * pooled keep-alive Rust HTTP client so scrolling down and clicking plays
 * instantly from RAM. Always yields to active user-clicked playback.
 */
export function prefetchVisibleSamples(samples: SampleAsset[]) {
    visiblePrefetchQueue = samples.filter(
        (asset) =>
            asset?.uuid &&
            !dataStore.descrambledSamples.has(asset.uuid) &&
            !previewDownloads.has(asset.uuid)
    )
    drainPrefetchQueue()
}

/** Drops every cached pitch-shifted blob (e.g. after transpose settings change). */
export function clearTransposedCache() {
    for (const url of dataStore.transposedSamples.values()) {
        window.URL.revokeObjectURL(url)
    }
    dataStore.transposedSamples.clear()
    console.info("🧹 Cleared transposed sample cache")
}
