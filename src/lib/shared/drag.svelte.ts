import { renderProfileKey } from "./stretch-profile.svelte"
import { startDrag } from "@crabnebula/tauri-plugin-drag"
import { join, dirname, appCacheDir } from "@tauri-apps/api/path"
import { exists, create, mkdir, readDir, remove } from "@tauri-apps/plugin-fs"
import { revealItemInDir } from "@tauri-apps/plugin-opener"
import {
    saveDawStretchedSample,
    saveSample,
    savedSamplePath,
} from "./files.svelte"
import { tempoMultiplierFor } from "./sample-tempo.svelte"
import {
    config,
    isSamplesDirValid,
    settingsDialog,
    validateSamplesDir,
} from "./config.svelte"
import { semitonesFor } from "./transpose.svelte"
import { toast } from "./toasts.svelte"
import {
    downloadsCollection,
    recordDownloadedSample,
    removeDownloadedSample,
    saveCollections,
} from "./collections.svelte"
import type { SampleAsset, PackAsset } from "$lib/splice/types"

async function createInvisibleIcon(): Promise<string> {
    const cacheDir = await appCacheDir()
    const iconPath = await join(cacheDir, "invisible-drag-icon.png")

    if (!(await exists(iconPath))) {
        if (!(await exists(cacheDir))) {
            await mkdir(cacheDir, { recursive: true }).catch(() => {})
        }

        const transparentPng = new Uint8Array([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
            0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
            0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
            0x0b, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x62, 0x00, 0x02, 0x00, 0x00,
            0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
            0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
        ])

        const file = await create(iconPath)
        await file.write(transparentPng)
        await file.close()
    }

    return iconPath
}

async function resizeImageToCorner(
    imageBuffer: ArrayBuffer
): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
        const blob = new Blob([imageBuffer])
        const img = new Image()
        const objectUrl = URL.createObjectURL(blob)
        const iconSize = 64
        img.onerror = () => {
            URL.revokeObjectURL(objectUrl)
            reject(new Error("Unable to decode drag icon"))
        }
        img.onload = () => {
            URL.revokeObjectURL(objectUrl)
            const canvasWidth = iconSize * 2
            const canvasHeight = iconSize * 2.5
            const canvas = document.createElement("canvas")
            const ctx = canvas.getContext("2d")
            if (!ctx) { reject(new Error("Canvas unavailable")); return }

            canvas.width = canvasWidth
            canvas.height = canvasHeight

            // Transparent background
            ctx.clearRect(0, 0, canvasWidth, canvasHeight)

            // Position the image in the top-right corner of the canvas
            const x = canvasWidth - iconSize
            const y = 0

            ctx.drawImage(img, x, y, iconSize, iconSize)

            canvas.toBlob((blob) => {
                if (!blob) { reject(new Error("Unable to encode drag icon")); return }
                blob.arrayBuffer().then((buffer) => {
                    resolve(new Uint8Array(buffer))
                }, reject)
            }, "image/png")
        }
        img.src = objectUrl
    })
}

type DragData = { path: string; iconPath: string }

// Cache the on-disk WAV + drag icon per sample (keyed by samples_dir + uuid +
// transpose + render profile), so that the actual drag can be started
// synchronously once downloaded.
const dragCache = new Map<string, DragData>()
const inFlight = new Map<string, Promise<DragData | null>>()
const diskChecked = new Set<string>()
const diskDownloaded = new Set<string>()
let stateVersion = $state(0)
let reconcilingDisk = false
let reconcileQueued = false

function bumpState() {
    stateVersion++
}

function clearSampleDownloadState(sampleUuid: string) {
    const token = `:${sampleUuid}:`
    for (const key of [...dragCache.keys()]) {
        if (key.includes(token)) dragCache.delete(key)
    }
    for (const key of [...diskDownloaded]) {
        if (key.includes(token)) diskDownloaded.delete(key)
    }
    for (const key of [...diskChecked]) {
        if (key.includes(token)) diskChecked.delete(key)
    }
}

/**
 * Reconciles in-memory download caches and the built-in Downloads collection
 * against actual files on disk, so deleting a WAV in Finder/Explorer
 * immediately clears its checkmark and removes it from Downloads.
 */
export async function syncDownloadsWithDisk() {
    if (reconcilingDisk) {
        reconcileQueued = true
        return
    }
    reconcilingDisk = true
    try {
        let changed = false

        for (const [key, data] of [...dragCache.entries()]) {
            try {
                if (!(await exists(data.path))) {
                    dragCache.delete(key)
                    diskDownloaded.delete(key)
                    diskChecked.delete(key)
                    changed = true
                }
            } catch {
                // Ignore transient fs errors.
            }
        }

        const col = downloadsCollection()
        if (col) {
            let pathsPruned = false
            for (const uuid of [...col.sample_uuids]) {
                const candidatePaths = new Set<string>(
                    Array.isArray(col.file_paths?.[uuid])
                        ? col.file_paths[uuid]
                        : []
                )
                const asset = col.samples[uuid]
                if (asset && isSamplesDirValid()) {
                    const currentPath = await savedSamplePath(asset)
                    if (currentPath) candidatePaths.add(currentPath)
                }

                const alive: string[] = []
                for (const p of candidatePaths) {
                    try {
                        if (await exists(p)) alive.push(p)
                    } catch {
                        // Ignore transient fs errors.
                    }
                }

                if (alive.length === 0) {
                    removeDownloadedSample(uuid)
                    clearSampleDownloadState(uuid)
                    changed = true
                } else if (col.file_paths) {
                    const prev = col.file_paths[uuid] ?? []
                    if (
                        prev.length !== alive.length ||
                        prev.some((p, i) => p !== alive[i])
                    ) {
                        col.file_paths[uuid] = alive
                        pathsPruned = true
                    }
                }
            }
            if (pathsPruned) {
                saveCollections()
            }
        }

        if (changed) {
            bumpState()
        }
    } finally {
        reconcilingDisk = false
        if (reconcileQueued) {
            reconcileQueued = false
            void syncDownloadsWithDisk()
        }
    }
}

if (typeof window !== "undefined") {
    window.addEventListener("focus", () => {
        void syncDownloadsWithDisk()
    })
    document.addEventListener("visibilitychange", () => {
        if (!document.hidden) {
            void syncDownloadsWithDisk()
        }
    })
    window.setInterval(() => {
        if (document.hidden) return
        const col = downloadsCollection()
        if (
            dragCache.size > 0 ||
            diskDownloaded.size > 0 ||
            (col?.sample_uuids.length ?? 0) > 0
        ) {
            void syncDownloadsWithDisk()
        }
    }, 2000)
    window.setTimeout(() => {
        void syncDownloadsWithDisk()
    }, 600)
}

const cacheKey = (s: SampleAsset) =>
    `${config.samples_dir ?? ""}:${s.uuid}:${semitonesFor(s)}:${config.transpose.enabled ? config.transpose.mode : ""}:${renderProfileKey(s)}`

const dawCacheKey = (s: SampleAsset, bpm: number) =>
    `${cacheKey(s)}:daw-grid-v3:${bpm.toFixed(2)}:${tempoMultiplierFor(s)}:${config.cut_mp3_delay}`

async function dragIconForSample(sampleAsset: SampleAsset): Promise<string> {
    try {
        const pack = sampleAsset.parents?.items?.[0] as PackAsset | undefined
        if (!pack?.uuid) return await createInvisibleIcon()

        const cacheDir = await appCacheDir()
        const iconPath = await join(cacheDir, `${pack.uuid}.png`)
        if (await exists(iconPath)) return iconPath

        const packImageUrl = pack.files?.[0]?.url
        if (!packImageUrl) return await createInvisibleIcon()

        const response = await fetch(packImageUrl)
        if (!response.ok) return await createInvisibleIcon()
        const buffer = await response.arrayBuffer()

        if (!(await exists(cacheDir))) {
            await mkdir(cacheDir, { recursive: true }).catch(() => {})
        }

        const resized = await resizeImageToCorner(buffer)
        const file = await create(iconPath)
        await file.write(resized)
        await file.close()
        return iconPath
    } catch {
        return await createInvisibleIcon()
    }
}

export function isSampleDownloaded(sampleAsset: SampleAsset): boolean {
    void stateVersion
    const key = cacheKey(sampleAsset)
    if (dragCache.has(key) || diskDownloaded.has(key)) return true
    return downloadsCollection()?.sample_uuids.includes(sampleAsset.uuid) ?? false
}

export function isSampleDownloading(sampleAsset: SampleAsset): boolean {
    void stateVersion
    return inFlight.has(cacheKey(sampleAsset))
}

export function isDawSampleDownloading(
    sampleAsset: SampleAsset,
    dawBpm: number
): boolean {
    void stateVersion
    return inFlight.has(dawCacheKey(sampleAsset, dawBpm))
}

/**
 * Lightweight, non-blocking existence check so samples saved in previous
 * sessions immediately display as downloaded and can be dragged on first try.
 */
export function checkSampleDownloadedOnDisk(sampleAsset: SampleAsset) {
    if (!isSamplesDirValid()) return
    const key = cacheKey(sampleAsset)
    if (dragCache.has(key) || diskDownloaded.has(key) || diskChecked.has(key)) {
        return
    }
    diskChecked.add(key)

    void (async () => {
        try {
            const path = await savedSamplePath(sampleAsset)
            if (!path || !(await exists(path))) return
            diskDownloaded.add(key)
            recordDownloadedSample(sampleAsset, path)

            const pack = sampleAsset.parents?.items?.[0] as PackAsset | undefined
            const cacheDir = await appCacheDir()
            const cachedPackIcon = pack?.uuid
                ? await join(cacheDir, `${pack.uuid}.png`)
                : null
            const iconPath =
                cachedPackIcon && (await exists(cachedPackIcon))
                    ? cachedPackIcon
                    : await createInvisibleIcon()

            if (!dragCache.has(key)) {
                dragCache.set(key, { path, iconPath })
            }
            bumpState()
        } catch {
            // Non-fatal; explicit download/drag will re-check cleanly.
        }
    })()
}

/**
 * Downloads a sample WAV into the configured Samples Directory and builds its
 * cached drag icon. Idempotent and deduplicated. Never called on preview/click.
 */
export function downloadSample(
    sampleAsset: SampleAsset,
    options?: { notifyReadyToDrag?: boolean }
): Promise<DragData | null> {
    if (!isSamplesDirValid()) {
        settingsDialog.open = true
        return Promise.resolve(null)
    }

    const key = cacheKey(sampleAsset)
    const cached = dragCache.get(key)
    if (cached) return Promise.resolve(cached)
    const existing = inFlight.get(key)
    if (existing) return existing

    const p = (async () => {
        try {
            const path = await saveSample(sampleAsset)
            const iconPath = await dragIconForSample(sampleAsset)

            const data = { path, iconPath }
            dragCache.set(key, data)
            diskDownloaded.add(key)
            recordDownloadedSample(sampleAsset, path)
            bumpState()
            if (options?.notifyReadyToDrag) {
                const displayName = sampleAsset.name.split("/").slice(-1)[0]
                toast({
                    title: "Sample downloaded — drag again to drop",
                    description: displayName,
                    variant: "success",
                    duration: 3000,
                    onClick: () => {
                        void revealItemInDir(path)
                    },
                })
            }
            return data
        } catch (e) {
            console.error("⚠️ Failed downloading sample", e)
            const valid = await validateSamplesDir().catch(() => false)
            if (!valid) {
                settingsDialog.open = true
            }
            toast({
                title: "Download failed",
                description: valid
                    ? "Could not save sample to your Samples Directory."
                    : "Please select a valid Samples Directory in Settings.",
                variant: "error",
            })
            return null
        } finally {
            inFlight.delete(key)
            bumpState()
        }
    })()
    inFlight.set(key, p)
    bumpState()
    return p
}

export const prefetchSampleDrag = downloadSample

export async function revealDownloadedSample(sampleAsset: SampleAsset) {
    const key = cacheKey(sampleAsset)
    const col = downloadsCollection()
    const path =
        dragCache.get(key)?.path ??
        col?.file_paths?.[sampleAsset.uuid]?.[0] ??
        (await savedSamplePath(sampleAsset))

    if (path && (await exists(path))) {
        await revealItemInDir(path).catch(() => {})
        return
    }

    clearSampleDownloadState(sampleAsset.uuid)
    removeDownloadedSample(sampleAsset.uuid)
    bumpState()
    toast({
        title: "File not found on disk",
        description: "Removed from Downloads.",
        variant: "destructive",
    })
}

export async function deleteDownloadedSample(sampleAsset: SampleAsset) {
    const key = cacheKey(sampleAsset)
    const col = downloadsCollection()
    const paths = new Set<string>()

    const cached = dragCache.get(key)?.path
    if (cached) paths.add(cached)
    for (const p of col?.file_paths?.[sampleAsset.uuid] ?? []) {
        if (p) paths.add(p)
    }
    const currentPath = await savedSamplePath(sampleAsset)
    if (currentPath) paths.add(currentPath)

    const parentDirs = new Set<string>()
    let deletedAny = false
    for (const p of paths) {
        try {
            if (await exists(p)) {
                await remove(p)
                deletedAny = true
                parentDirs.add(await dirname(p))
            }
        } catch (e) {
            console.error("⚠️ Failed deleting downloaded sample", p, e)
        }
    }

    // Remove now-empty pack subdirectories inside Samples Directory so no empty shells remain.
    const rootDir = config.samples_dir?.replace(/[\\/]+$/, "")
    for (const dir of parentDirs) {
        const normalized = dir.replace(/[\\/]+$/, "")
        if (!rootDir || normalized === rootDir) continue
        try {
            const entries = await readDir(dir)
            const meaningful = entries.filter((entry) => entry.name !== ".DS_Store")
            if (meaningful.length === 0) {
                await remove(dir, { recursive: true })
            }
        } catch {
            // Non-fatal if folder is in use or already gone.
        }
    }

    clearSampleDownloadState(sampleAsset.uuid)
    removeDownloadedSample(sampleAsset.uuid)
    bumpState()

    const displayName = sampleAsset.name.split("/").slice(-1)[0]
    toast({
        title: deletedAny ? "Download deleted" : "Removed from Downloads",
        description: displayName,
        variant: "destructive",
        duration: 3000,
    })
}

export async function revealOrDownloadSample(sampleAsset: SampleAsset) {
    if (!isSamplesDirValid()) {
        settingsDialog.open = true
        return
    }

    const key = cacheKey(sampleAsset)
    if (dragCache.has(key) || diskDownloaded.has(key)) {
        const path =
            dragCache.get(key)?.path ?? (await savedSamplePath(sampleAsset))
        if (path && (await exists(path))) {
            await revealItemInDir(path).catch(() => {})
            return
        }
        // File was deleted externally; clear stale cache and download again.
        dragCache.delete(key)
        diskDownloaded.delete(key)
        diskChecked.delete(key)
        removeDownloadedSample(sampleAsset.uuid)
        bumpState()
    }

    await downloadSample(sampleAsset)
}

export function prefetchDawSampleDrag(
    sampleAsset: SampleAsset,
    dawBpm: number,
    options?: { notifyReadyToDrag?: boolean }
): Promise<DragData | null> {
    if (!isSamplesDirValid()) {
        settingsDialog.open = true
        return Promise.resolve(null)
    }

    const key = dawCacheKey(sampleAsset, dawBpm)
    const cached = dragCache.get(key)
    if (cached) return Promise.resolve(cached)
    const existing = inFlight.get(key)
    if (existing) return existing

    const p = (async () => {
        try {
            const path = await saveDawStretchedSample(sampleAsset, dawBpm)
            const iconPath = await dragIconForSample(sampleAsset)
            const data = { path, iconPath }
            dragCache.set(key, data)
            recordDownloadedSample(sampleAsset, path)
            bumpState()
            if (options?.notifyReadyToDrag) {
                const displayName = sampleAsset.name.split("/").slice(-1)[0]
                toast({
                    title: `Stretched (${Math.round(dawBpm)} BPM) ready — drag again`,
                    description: displayName,
                    variant: "success",
                    duration: 3000,
                    onClick: () => {
                        void revealItemInDir(path)
                    },
                })
            }
            return data
        } catch (e) {
            console.error("⚠️ Failed preparing DAW-stretched sample for drag", e)
            const valid = await validateSamplesDir().catch(() => false)
            if (!valid) {
                settingsDialog.open = true
            }
            return null
        } finally {
            inFlight.delete(key)
            bumpState()
        }
    })()
    inFlight.set(key, p)
    bumpState()
    return p
}

/**
 * dragstart handler. MUST stay synchronous: on macOS the native drag session
 * snapshots `NSApp.currentEvent`, so any `await` before `startDrag` leaves it
 * stale/nil and crashes AppKit (EXC_BAD_ACCESS in NSViewAlignRect). We therefore
 * start the native drag immediately when the file is already downloaded;
 * otherwise we download it on demand so the next drag drops immediately.
 */
export function handleSampleDrag(event: DragEvent, sampleAsset: SampleAsset) {
    event.preventDefault()
    const key = cacheKey(sampleAsset)
    const data = dragCache.get(key)
    if (data) {
        startDrag({ item: [data.path], icon: data.iconPath }).catch(() => {
            dragCache.delete(key)
            diskDownloaded.delete(key)
            diskChecked.delete(key)
            bumpState()
            void syncDownloadsWithDisk()
        })
    } else {
        console.log("🫳 Downloading on drag:", sampleAsset.name)
        void downloadSample(sampleAsset, { notifyReadyToDrag: true })
    }
}

export function handleDawSampleDrag(
    event: DragEvent,
    sampleAsset: SampleAsset,
    dawBpm: number
) {
    event.preventDefault()
    const key = dawCacheKey(sampleAsset, dawBpm)
    const data = dragCache.get(key)
    if (data) {
        startDrag({ item: [data.path], icon: data.iconPath }).catch(() => {
            dragCache.delete(key)
            bumpState()
        })
    } else {
        console.log("🫳 Downloading DAW-stretched sample on drag:", sampleAsset.name)
        void prefetchDawSampleDrag(sampleAsset, dawBpm, {
            notifyReadyToDrag: true,
        })
    }
}
