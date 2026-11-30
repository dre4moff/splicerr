/**
 * Feature: Browser/Splice-style bidirectional Back/Forward navigation history.
 * Tracks every top-level view transition (Browse, Pack, Downloads, Likes,
 * Collections, and Search queries) with full filter/pack/scroll restoration so
 * users can step freely backward and forward without losing a previously opened
 * pack or search state.
 */
import type {
    AssetCategorySlug,
    AssetSortType,
    ChordType,
    Key,
    PackAsset,
    SortOrder,
} from "$lib/splice/types"
import {
    dataStore,
    DEFAULT_SORT,
    fetchAssets,
    openPackSamples,
    queryStore,
    randomSeed,
} from "./store.svelte"
import { openBrowse, openCollection, viewStore } from "./view.svelte"
import { DOWNLOADS_UUID, findCollection } from "./collections.svelte"
import { syncDownloadsWithDisk } from "./drag.svelte"

const MAX_HISTORY_ENTRIES = 50

export type BrowseHistoryEntry = {
    kind: "browse"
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
    parent_asset_uuid: string | null
    parent_asset_name: string | null
    parent_asset_pack: PackAsset | null
    scrollTop: number
}

export type CollectionHistoryEntry = {
    kind: "collection"
    collectionUuid: string
    tagFilter: string[]
    scrollTop: number
}

export type HistoryEntry = BrowseHistoryEntry | CollectionHistoryEntry

export const navigationHistory = $state({
    entries: [] as HistoryEntry[],
    index: -1,
})

let scrollGetter: (() => number) | null = null
let scrollSetter: ((top: number) => void) | null = null
let isRestoring = false

export function bindHistoryScroll(
    getScrollTop: () => number,
    setScrollTop: (top: number) => void
) {
    scrollGetter = getScrollTop
    scrollSetter = setScrollTop
}

function currentScrollTop(): number {
    return scrollGetter ? Math.max(0, scrollGetter()) : 0
}

function clonePack(pack: PackAsset | null): PackAsset | null {
    return pack ? ($state.snapshot(pack) as PackAsset) : null
}

function captureCurrentEntry(): HistoryEntry {
    if (viewStore.mode === "collection" && viewStore.collectionUuid) {
        return {
            kind: "collection",
            collectionUuid: viewStore.collectionUuid,
            tagFilter: [...viewStore.tagFilter],
            scrollTop: currentScrollTop(),
        }
    }
    return {
        kind: "browse",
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
        parent_asset_uuid: queryStore.parent_asset_uuid,
        parent_asset_name: queryStore.parent_asset_name,
        parent_asset_pack: clonePack(queryStore.parent_asset_pack),
        scrollTop: currentScrollTop(),
    }
}

function entryKey(entry: HistoryEntry): string {
    if (entry.kind === "collection") {
        return `collection:${entry.collectionUuid}`
    }
    return JSON.stringify([
        "browse",
        entry.parent_asset_uuid ?? "",
        entry.query.trim(),
        [...entry.tags].sort(),
        entry.key ?? "",
        entry.chord_type ?? "",
        entry.bpm?.trim() ?? "",
        entry.min_bpm ?? "",
        entry.max_bpm ?? "",
        entry.asset_category_slug ?? "",
    ])
}

function saveCurrentScroll() {
    if (
        navigationHistory.index >= 0 &&
        navigationHistory.index < navigationHistory.entries.length
    ) {
        navigationHistory.entries[navigationHistory.index].scrollTop =
            currentScrollTop()
    }
}

function pushEntry(entry: HistoryEntry) {
    if (isRestoring) return
    saveCurrentScroll()

    const current = navigationHistory.entries[navigationHistory.index]
    if (current && entryKey(current) === entryKey(entry)) {
        navigationHistory.entries[navigationHistory.index] = entry
        return
    }

    // Truncate forward stack just like browser/Splice history.
    if (navigationHistory.index < navigationHistory.entries.length - 1) {
        navigationHistory.entries.splice(navigationHistory.index + 1)
    }

    navigationHistory.entries.push(entry)
    if (navigationHistory.entries.length > MAX_HISTORY_ENTRIES) {
        navigationHistory.entries.shift()
    }
    navigationHistory.index = navigationHistory.entries.length - 1
}

export function initNavigationHistory() {
    if (navigationHistory.entries.length > 0) return
    navigationHistory.entries = [captureCurrentEntry()]
    navigationHistory.index = 0
}

export function canGoBack(): boolean {
    return navigationHistory.index > 0
}

export function canGoForward(): boolean {
    return (
        navigationHistory.index >= 0 &&
        navigationHistory.index < navigationHistory.entries.length - 1
    )
}

function describeEntry(entry: HistoryEntry | undefined): string {
    if (!entry) return ""
    if (entry.kind === "collection") {
        return findCollection(entry.collectionUuid)?.name ?? "Collection"
    }
    if (entry.parent_asset_pack || entry.parent_asset_name) {
        const name =
            entry.parent_asset_pack?.name?.split("/").slice(-1)[0] ??
            entry.parent_asset_name ??
            "Pack"
        return `Pack: ${name}`
    }
    if (entry.query.trim()) {
        return `Search "${entry.query.trim()}"`
    }
    return "Browse"
}

export function backLabel(): string {
    if (!canGoBack()) return "Back (⌘[)"
    const prev = navigationHistory.entries[navigationHistory.index - 1]
    return `Back to ${describeEntry(prev)} (⌘[)`
}

export function forwardLabel(): string {
    if (!canGoForward()) return "Forward (⌘])"
    const next = navigationHistory.entries[navigationHistory.index + 1]
    return `Forward to ${describeEntry(next)} (⌘])`
}

export function navigateToBrowse() {
    saveCurrentScroll()
    const leavingPack = !!queryStore.parent_asset_uuid
    const alreadyCleanBrowse = viewStore.mode === "browse" && !leavingPack
    if (alreadyCleanBrowse) return

    openBrowse()
    if (leavingPack) {
        queryStore.page = 1
        queryStore.parent_asset_uuid = null
        queryStore.parent_asset_name = null
        queryStore.parent_asset_pack = null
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
        void fetchAssets()
    }
    pushEntry({ ...captureCurrentEntry(), scrollTop: 0 })
}

export function navigateToCollection(uuid: string) {
    saveCurrentScroll()
    if (uuid === DOWNLOADS_UUID) {
        void syncDownloadsWithDisk()
    }
    const alreadyOpen =
        viewStore.mode === "collection" && viewStore.collectionUuid === uuid
    void openCollection(uuid)
    if (!alreadyOpen) {
        pushEntry({
            kind: "collection",
            collectionUuid: uuid,
            tagFilter: [],
            scrollTop: 0,
        })
    }
}

export function navigateToPack(pack: PackAsset) {
    if (!pack) return
    saveCurrentScroll()
    if (
        viewStore.mode === "browse" &&
        queryStore.parent_asset_uuid &&
        pack.uuid &&
        queryStore.parent_asset_uuid === pack.uuid
    ) {
        return
    }
    viewStore.mode = "browse"
    viewStore.collectionUuid = null
    viewStore.tagFilter = []
    openPackSamples(pack)
    pushEntry({ ...captureCurrentEntry(), scrollTop: 0 })
}

/** Records a new Browse search/filter snapshot onto the history stack. */
export function recordBrowseNavigation() {
    if (isRestoring || viewStore.mode !== "browse") return
    pushEntry({ ...captureCurrentEntry(), scrollTop: 0 })
}

async function applyEntry(entry: HistoryEntry) {
    isRestoring = true
    try {
        if (entry.kind === "collection") {
            if (!findCollection(entry.collectionUuid)) {
                openBrowse()
                return
            }
            if (entry.collectionUuid === DOWNLOADS_UUID) {
                void syncDownloadsWithDisk()
            }
            viewStore.mode = "collection"
            viewStore.collectionUuid = entry.collectionUuid
            viewStore.tagFilter = [...entry.tagFilter]
            scrollSetter?.(entry.scrollTop)
            return
        }

        viewStore.mode = "browse"
        viewStore.collectionUuid = null
        viewStore.tagFilter = []
        queryStore.page = 1
        queryStore.query = entry.query
        queryStore.sort = entry.sort
        queryStore.order = entry.order
        queryStore.random_seed = entry.random_seed
        dataStore.tags = [...entry.tags]
        queryStore.asset_category_slug = entry.asset_category_slug
        queryStore.bpm = entry.bpm
        queryStore.min_bpm = entry.min_bpm
        queryStore.max_bpm = entry.max_bpm
        queryStore.key = entry.key
        queryStore.chord_type = entry.chord_type
        queryStore.parent_asset_uuid = entry.parent_asset_uuid
        queryStore.parent_asset_name = entry.parent_asset_name
        queryStore.parent_asset_pack = clonePack(entry.parent_asset_pack)

        await fetchAssets({ preserveScroll: true, preferCache: true })
        scrollSetter?.(entry.scrollTop)
    } finally {
        isRestoring = false
    }
}

export async function goBack() {
    if (!canGoBack()) return
    saveCurrentScroll()
    navigationHistory.index--
    const target = navigationHistory.entries[navigationHistory.index]
    await applyEntry(target)
}

export async function goForward() {
    if (!canGoForward()) return
    saveCurrentScroll()
    navigationHistory.index++
    const target = navigationHistory.entries[navigationHistory.index]
    await applyEntry(target)
}
