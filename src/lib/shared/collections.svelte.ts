import {
    exists,
    BaseDirectory,
    readTextFile,
    writeTextFile,
    mkdir,
} from "@tauri-apps/plugin-fs"
import { appConfigDir } from "@tauri-apps/api/path"
import type {
    SampleAsset,
    SamplesSearchResponse,
} from "$lib/splice/types"
import { SamplesSearch, querySplice } from "$lib/splice/api"

const COLLECTIONS_FILE_NAME = "collections.json"

// Reserved uuids for built-in collections. They always exist and can't be
// renamed or deleted.
export const LIKES_UUID = "likes"
export const DOWNLOADS_UUID = "downloads"

export type Collection = {
    uuid: string
    name: string
    created_at: number
    // Sample order is tracked separately so we keep insertion order explicitly.
    sample_uuids: string[]
    // Cached metadata for each sample, keyed by uuid. The `files[].url`s inside
    // are Splice signed CDN links that expire, so they are refreshed on demand
    // (see refreshCollectionUrls in store/api wiring) rather than trusted long-term.
    samples: Record<string, SampleAsset>
    // For DOWNLOADS_UUID: tracks saved absolute file paths per sample uuid so
    // external deletions in Finder/Explorer can be detected and pruned live.
    file_paths?: Record<string, string[]>
}

export const collectionsStore = $state({
    collections: [] as Collection[],
    loaded: false,
})

// Shared state for the "New collection" modal. When pendingSample is set, the
// sample is added to the collection right after it's created.
export const newCollectionDialog = $state({
    open: false,
    pendingSample: null as SampleAsset | null,
})

export function openNewCollectionDialog(sample: SampleAsset | null = null) {
    newCollectionDialog.pendingSample = sample
    newCollectionDialog.open = true
}

export const findCollection = (uuid: string) =>
    collectionsStore.collections.find((c) => c.uuid == uuid)

export const isSampleInCollection = (colUuid: string, sampleUuid: string) =>
    findCollection(colUuid)?.sample_uuids.includes(sampleUuid) ?? false

/** The built-in Likes collection (always present after load). */
export const likesCollection = () => findCollection(LIKES_UUID)

/** The built-in Downloads collection (live mirror of downloaded local samples). */
export const downloadsCollection = () => findCollection(DOWNLOADS_UUID)

/** User-created collections, excluding built-in system collections. */
export const userCollections = () =>
    collectionsStore.collections.filter(
        (c) => c.uuid != LIKES_UUID && c.uuid != DOWNLOADS_UUID
    )

export const isLiked = (sampleUuid: string) =>
    isSampleInCollection(LIKES_UUID, sampleUuid)

export function toggleLike(asset: SampleAsset) {
    if (isLiked(asset.uuid)) {
        removeSample(LIKES_UUID, asset.uuid)
    } else {
        addSample(LIKES_UUID, asset)
    }
}

/** Creates the built-in Likes & Downloads collections if they don't exist yet. */
function ensureSystemCollections() {
    if (!findCollection(LIKES_UUID)) {
        collectionsStore.collections.unshift({
            uuid: LIKES_UUID,
            name: "Likes",
            created_at: Date.now(),
            sample_uuids: [],
            samples: {},
        })
    }
    if (!findCollection(DOWNLOADS_UUID)) {
        collectionsStore.collections.unshift({
            uuid: DOWNLOADS_UUID,
            name: "Downloads",
            created_at: Date.now(),
            sample_uuids: [],
            samples: {},
            file_paths: {},
        })
    }
}

export function recordDownloadedSample(asset: SampleAsset, filePath: string) {
    ensureSystemCollections()
    const col = findCollection(DOWNLOADS_UUID)
    if (!col) return
    if (!col.file_paths) col.file_paths = {}
    if (!col.sample_uuids.includes(asset.uuid)) {
        col.sample_uuids.unshift(asset.uuid)
    }
    col.samples[asset.uuid] = $state.snapshot(asset) as SampleAsset
    const paths = col.file_paths[asset.uuid] ?? (col.file_paths[asset.uuid] = [])
    if (filePath && !paths.includes(filePath)) {
        paths.push(filePath)
    }
    saveCollections()
}

export function removeDownloadedSample(sampleUuid: string) {
    const col = findCollection(DOWNLOADS_UUID)
    if (!col) return
    const index = col.sample_uuids.indexOf(sampleUuid)
    if (index != -1) col.sample_uuids.splice(index, 1)
    delete col.samples[sampleUuid]
    if (col.file_paths) delete col.file_paths[sampleUuid]
    saveCollections()
}

export async function loadCollections() {
    if (
        !(await exists(COLLECTIONS_FILE_NAME, {
            baseDir: BaseDirectory.AppConfig,
        }))
    ) {
        console.log("📂 Collections file not found, starting empty")
    } else {
        try {
            const fileContent = await readTextFile(COLLECTIONS_FILE_NAME, {
                baseDir: BaseDirectory.AppConfig,
            })
            const parsed = JSON.parse(fileContent)
            if (Array.isArray(parsed?.collections)) {
                collectionsStore.collections = parsed.collections
            }
            console.log("📂 Collections loaded")
        } catch (error) {
            console.error("⚠️ Failed to parse collections, starting empty", error)
        }
    }
    ensureSystemCollections()
    collectionsStore.loaded = true
}

let collectionWrite: Promise<void> = Promise.resolve()

export function saveCollections() {
    const snapshot = JSON.stringify({ collections: collectionsStore.collections })
    collectionWrite = collectionWrite.catch(() => {}).then(async () => {
        const directory = await appConfigDir()
        await mkdir(directory, { recursive: true })
        await writeTextFile(COLLECTIONS_FILE_NAME, snapshot, { baseDir: BaseDirectory.AppConfig })
    })
    return collectionWrite
}

export function createCollection(name: string): Collection {
    const collection: Collection = {
        uuid: crypto.randomUUID(),
        name: name.trim() || "Untitled",
        created_at: Date.now(),
        sample_uuids: [],
        samples: {},
    }
    collectionsStore.collections.push(collection)
    saveCollections()
    return collection
}

export function renameCollection(uuid: string, name: string) {
    if (uuid == LIKES_UUID || uuid == DOWNLOADS_UUID) return
    const collection = findCollection(uuid)
    if (!collection) return
    collection.name = name.trim() || collection.name
    saveCollections()
}

export function deleteCollection(uuid: string) {
    if (uuid == LIKES_UUID || uuid == DOWNLOADS_UUID) return
    const index = collectionsStore.collections.findIndex((c) => c.uuid == uuid)
    if (index == -1) return
    collectionsStore.collections.splice(index, 1)
    saveCollections()
}

export function addSample(colUuid: string, asset: SampleAsset) {
    const collection = findCollection(colUuid)
    if (!collection) return
    // Idempotent: adding an existing sample just refreshes its cached metadata.
    if (!collection.sample_uuids.includes(asset.uuid)) {
        collection.sample_uuids.push(asset.uuid)
    }
    collection.samples[asset.uuid] = $state.snapshot(asset) as SampleAsset
    saveCollections()
}

export function removeSample(colUuid: string, sampleUuid: string) {
    const collection = findCollection(colUuid)
    if (!collection) return
    const index = collection.sample_uuids.indexOf(sampleUuid)
    if (index != -1) collection.sample_uuids.splice(index, 1)
    delete collection.samples[sampleUuid]
    saveCollections()
}

/**
 * Re-resolves the signed CDN urls for every sample in a collection. The
 * `files[].url`s cached in collections.json are presigned S3 links that expire,
 * so before playing/dragging from a collection we fetch fresh ones.
 *
 * We can't refresh by sample uuid: legacy samples expose a 64-char content hash
 * as their `uuid`, which the catalog's `assetFiles(assetUuids:)` rejects ("invalid
 * UUID length: 64"). Instead we re-run the pack search — the parent pack carries a
 * real GUID — and copy the fresh urls onto the cached samples, matched by uuid and
 * by stable file uuid (array order — audio at files[0], waveform at files[1] — is
 * preserved for playback/waveform).
 */
export async function refreshCollectionUrls(colUuid: string) {
    const collection = findCollection(colUuid)
    if (!collection || collection.sample_uuids.length == 0) return

    // Group the samples by their parent pack so we can refresh a whole pack at once.
    const byPack = new Map<string, Set<string>>()
    for (const sampleUuid of collection.sample_uuids) {
        const packUuid =
            collection.samples[sampleUuid]?.parents?.items?.[0]?.uuid
        if (!packUuid) continue
        if (!byPack.has(packUuid)) byPack.set(packUuid, new Set())
        byPack.get(packUuid)!.add(sampleUuid)
    }

    let refreshed = false
    for (const [packUuid, wanted] of byPack) {
        const remaining = new Set(wanted)
        let page = 1
        let totalPages = 1
        // Page through the pack until we've matched every wanted sample (or run
        // out of pages). A stable sort keeps pagination consistent across requests.
        while (remaining.size > 0 && page <= totalPages) {
            const response = (await querySplice({
                ...SamplesSearch,
                variables: {
                    ...SamplesSearch.variables,
                    parent_asset_uuid: packUuid,
                    sort: "popularity",
                    random_seed: null,
                    limit: 50,
                    page,
                },
            })) as SamplesSearchResponse | null

            const result = response?.data?.assetsSearch
            if (!result) {
                console.warn(
                    "⚠️ Could not refresh collection urls for pack",
                    packUuid
                )
                break
            }
            totalPages = result.pagination_metadata?.totalPages ?? page

            for (const fresh of result.items) {
                if (!remaining.has(fresh.uuid)) continue
                const sample = collection.samples[fresh.uuid]
                for (const freshFile of fresh.files ?? []) {
                    const existing = sample?.files.find(
                        (f) => f.uuid == freshFile.uuid
                    )
                    if (existing && freshFile.url) {
                        existing.url = freshFile.url
                        refreshed = true
                    }
                }
                remaining.delete(fresh.uuid)
            }
            page++
        }
    }

    if (refreshed) {
        saveCollections()
        console.info("🔗 Refreshed collection sample urls")
    }
}

/**
 * Refreshes the signed urls of a single sample on demand — used when a presigned
 * url expires mid-session (a 403 while playing) so we can retry without making the
 * user leave and re-open the collection. Mutates the passed sample's files in place
 * and returns whether any url was refreshed. Same pack-search approach as
 * refreshCollectionUrls (the sample's own legacy uuid can't be queried directly).
 */
export async function refreshSampleUrl(sample: SampleAsset): Promise<boolean> {
    const packUuid = sample?.parents?.items?.[0]?.uuid
    if (!packUuid) return false

    let page = 1
    let totalPages = 1
    while (page <= totalPages) {
        const response = (await querySplice({
            ...SamplesSearch,
            variables: {
                ...SamplesSearch.variables,
                parent_asset_uuid: packUuid,
                sort: "popularity",
                random_seed: null,
                limit: 50,
                page,
            },
        })) as SamplesSearchResponse | null

        const result = response?.data?.assetsSearch
        if (!result) return false
        totalPages = result.pagination_metadata?.totalPages ?? page

        const fresh = result.items.find((i) => i.uuid == sample.uuid)
        if (fresh) {
            let refreshed = false
            for (const freshFile of fresh.files ?? []) {
                const existing = sample.files.find(
                    (f) => f.uuid == freshFile.uuid
                )
                if (existing && freshFile.url) {
                    existing.url = freshFile.url
                    refreshed = true
                }
            }
            if (refreshed) {
                saveCollections()
                console.info("🔗 Refreshed sample url", sample.name)
            }
            return refreshed
        }
        page++
    }
    return false
}

/** Samples of a collection in their stored order. */
export function collectionSamples(colUuid: string): SampleAsset[] {
    const collection = findCollection(colUuid)
    if (!collection) return []
    return collection.sample_uuids
        .map((uuid) => collection.samples[uuid])
        .filter((s): s is SampleAsset => !!s)
}
