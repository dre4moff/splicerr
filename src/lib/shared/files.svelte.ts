import type { SampleAsset } from "$lib/splice/types"
import { appCacheDir, join, dirname } from "@tauri-apps/api/path"
import { exists, create, mkdir, rename, remove } from "@tauri-apps/plugin-fs"
import {
    getDescrambledSampleBytes,
    getDescrambledSampleURL,
} from "./store.svelte"
import { config, isSamplesDirValid } from "$lib/shared/config.svelte"
import {
    semitonesFor,
    transposeSuffix,
} from "$lib/shared/transpose.svelte"
import {
    decodeAudioFromArrayBuffer,
    decodeAudioFromURL,
} from "$lib/shared/wav"
import { renderAudioBufferToWav } from "$lib/shared/audio-render-worker-client"

import { effectiveSampleBpm, isOneShotSample, tempoMultiplierFor } from "./sample-tempo.svelte"

import { stretchProfileFor, renderProfileKey } from "./stretch-profile.svelte"

export type DawStretchedSample = {
    path: string
    durationSeconds: number
    previewSlot?: number
}

type EncodeOptions = {
    shouldCancel?: () => boolean
    releaseSourceAfterRender?: boolean
    signal?: AbortSignal
    usePreviewCache?: boolean
}

let loadedDawPreviewSlot = 0

export function markDawPreviewSlotLoaded(slot: number | undefined) {
    if (slot === 0 || slot === 1) {
        loadedDawPreviewSlot = slot
    }
}

const sanitizePath = (path: string) => path.replace(/[^a-zA-Z0-9#_\-\.\/]/g, "_")

// Insert a suffix (e.g. transpose tag) right before the file extension.
const withSuffix = (name: string, suffix: string) => {
    if (!suffix) return name
    const dot = name.lastIndexOf(".")
    return dot === -1
        ? name + suffix
        : name.slice(0, dot) + suffix + name.slice(dot)
}

const sampleAssetPath = (sampleAsset: SampleAsset, suffix = "") =>
    sanitizePath(
        `${sampleAsset.parents?.items?.[0]?.name || "Uncategorized"}/${withSuffix(sampleAsset.name, suffix)}`
    )

async function ensureFileDirectoryExists(filePath: string) {
    await mkdir(await dirname(filePath), { recursive: true })
}

function yieldToEventLoop() {
    // Rendering/saving must also progress when the app window is hidden.
    return new Promise<void>((resolve) => window.setTimeout(resolve, 0))
}

async function writeFileChunked(filePath: string, data: Uint8Array) {
    await ensureFileDirectoryExists(filePath)
    const temporaryPath = `${filePath}.${crypto.randomUUID()}.tmp`
    let published = false
    try {
        const file = await create(temporaryPath)
        try {
            const chunkSize = 1024 * 1024
            for (let offset = 0; offset < data.byteLength; offset += chunkSize) {
                const chunk = data.subarray(offset, offset + chunkSize)
                let written = 0
                while (written < chunk.byteLength) {
                    const count = await file.write(chunk.subarray(written))
                    if (count <= 0) throw new Error("Sample write made no progress")
                    written += count
                }
                await yieldToEventLoop()
            }
        } finally {
            await file.close()
        }
        // Publish only a complete WAV, so another render/drag cannot read half a file.
        await rename(temporaryPath, filePath)
        published = true
    } finally {
        if (!published) await remove(temporaryPath).catch(() => {})
    }
}

export async function absoluteSamplePath(sampleAsset: SampleAsset, suffix = "") {
    if (!config.samples_dir) {
        throw new Error("❌ Samples Directory not set")
    }

    if (!isSamplesDirValid()) {
        throw new Error("❌ Samples Directory invalid")
    }

    return await join(config.samples_dir, sampleAssetPath(sampleAsset, suffix))
}

function estimatedRenderedDurationSeconds(
    sampleAsset: SampleAsset,
    tempoRatio: number
) {
    const metadataSeconds = sampleAsset.duration / 1000
    if (!Number.isFinite(metadataSeconds) || metadataSeconds <= 0) return 0
    if (!Number.isFinite(tempoRatio) || tempoRatio <= 0) return metadataSeconds
    return metadataSeconds / tempoRatio
}

async function encodeSampleWavWithDuration(
    sampleAsset: SampleAsset,
    semitones = semitonesFor(sampleAsset),
    tempoRatio = 1,
    trimToMetadataDuration = true,
    options: EncodeOptions = {}
): Promise<{ wavData: Uint8Array; durationSeconds: number }> {
    const throwIfCancelled = () => {
        if (options.shouldCancel?.() || options.signal?.aborted) {
            throw new DOMException("Sample render cancelled", "AbortError")
        }
    }

    throwIfCancelled()
    const profile = stretchProfileFor(sampleAsset)
    const correctDelay = config.cut_mp3_delay
    const decoded = options.releaseSourceAfterRender
        ? await (async () => {
              const bytes = await getDescrambledSampleBytes(
                  sampleAsset,
                  options.signal
              )
              const arrayBuffer = bytes.buffer.slice(
                  bytes.byteOffset,
                  bytes.byteOffset + bytes.byteLength
              )
              return await decodeAudioFromArrayBuffer(arrayBuffer, {
                  isolatedContext: true,
                  signal: options.signal,
              })
          })()
        : await decodeAudioFromURL(await getDescrambledSampleURL(sampleAsset), {
              signal: options.signal,
          })

    throwIfCancelled()
    const sourceDuration = sampleAsset.duration / 1000
    const metadataDuration = sourceDuration / tempoRatio
    // A gapless decoder may already have removed MP3 delay. Never unconditionally
    // cut into a kick at frame zero: trim only excess duration beyond metadata.
    const excess = Number.isFinite(sourceDuration) && sourceDuration > 0
        ? Math.max(0, decoded.duration - sourceDuration) : 0
    const trimStartSeconds = correctDelay ? Math.min(0.012, excess) : 0
    const rendered = await renderAudioBufferToWav(decoded, {
        semitones,
        tempoRatio,
        profile,
        trimStartSeconds,
        maxDurationSeconds: trimToMetadataDuration && Number.isFinite(metadataDuration) && metadataDuration > 0
            ? metadataDuration : null,
        signal: options.signal,
    })
    throwIfCancelled()

    console.info(
        "🎚️ Encoded sample duration",
        {
            name: sampleAsset.name,
            metadataSeconds: sampleAsset.duration / 1000,
            decodedSeconds: decoded.duration,
            renderedSeconds: rendered.durationSeconds,
            trimToMetadataDuration,
        }
    )

    return {
        wavData: rendered.wavData,
        durationSeconds: rendered.durationSeconds,
    }
}

/**
 * Descrambles a sample and returns its decoded, trimmed WAV bytes (16-bit),
 * pitch-shifted by `semitones` (defaults to the current transpose setting).
 * Pure: does no disk I/O, so it's reused for both saving and zip export.
 */
export async function encodeSampleWav(
    sampleAsset: SampleAsset,
    semitones = semitonesFor(sampleAsset),
    tempoRatio = 1,
    trimToMetadataDuration = true,
    options: EncodeOptions = {}
): Promise<Uint8Array> {
    return (
        await encodeSampleWavWithDuration(
            sampleAsset,
            semitones,
            tempoRatio,
            trimToMetadataDuration,
            options
        )
    ).wavData
}

export async function savedSamplePath(sampleAsset: SampleAsset): Promise<string | null> {
    if (!config.samples_dir || !isSamplesDirValid()) return null
    const semitones = semitonesFor(sampleAsset)
    return await join(
        config.samples_dir,
        sampleAssetPath(
            sampleAsset,
            `${transposeSuffix(semitones)}${semitones ? `_${renderProfileKey(sampleAsset)}` : ""}`
        )
    )
}

export async function saveSample(sampleAsset: SampleAsset) {
    const semitones = semitonesFor(sampleAsset)
    const absolutePath = await absoluteSamplePath(
        sampleAsset,
        `${transposeSuffix(semitones)}${semitones ? `_${renderProfileKey(sampleAsset)}` : ""}`
    )

    if (!absolutePath) {
        throw new Error("❌ Invalid path")
    }

    if (await exists(absolutePath)) {
        console.log("🗃️ Sample already exists at", absolutePath)
        return absolutePath
    }

    const wavData = await encodeSampleWav(sampleAsset, semitones)

    console.log("🏆 Sample converted! Saving at", absolutePath)

    await writeFileChunked(absolutePath, wavData)

    console.log("🎉 Success!")

    return absolutePath
}

export async function saveDawStretchedSampleInfo(
    sampleAsset: SampleAsset,
    dawBpm: number,
    options: EncodeOptions = {}
): Promise<DawStretchedSample> {
    const semitones = semitonesFor(sampleAsset)
    const sourceBpm = effectiveSampleBpm(sampleAsset)
    const oneShot = isOneShotSample(sampleAsset)
    const tempoRatio =
        !oneShot && sourceBpm && sourceBpm > 0 && dawBpm > 0
            ? Number(dawBpm.toFixed(2)) / sourceBpm
            : tempoMultiplierFor(sampleAsset)
    const suffix = `${transposeSuffix(semitones)}_daw_${renderProfileKey(sampleAsset)}_${dawBpm.toFixed(2)}bpm_${tempoMultiplierFor(sampleAsset)}x_${config.cut_mp3_delay ? "cut" : "raw"}`
    const previewSlot = options.usePreviewCache ? loadedDawPreviewSlot ^ 1 : undefined
    const absolutePath = options.usePreviewCache
        ? await join(await appCacheDir(), `daw_preview_${previewSlot}.wav`)
        : await absoluteSamplePath(sampleAsset, suffix)

    if (!absolutePath) {
        throw new Error("❌ Invalid path")
    }

    if (!options.usePreviewCache && (await exists(absolutePath))) {
        console.log("🗃️ DAW-stretched sample already exists at", absolutePath)
        if (options.shouldCancel?.()) {
            throw new DOMException("Sample render cancelled", "AbortError")
        }
        return {
            path: absolutePath,
            durationSeconds: estimatedRenderedDurationSeconds(
                sampleAsset,
                tempoRatio
            ),
        }
    }

    const { wavData, durationSeconds } = await encodeSampleWavWithDuration(
        sampleAsset,
        semitones,
        tempoRatio,
        true,
        {
            ...options,
            releaseSourceAfterRender: true,
        }
    )

    if (options.shouldCancel?.()) {
        throw new DOMException("Sample render cancelled", "AbortError")
    }

    console.log("🏆 DAW-stretched sample converted! Saving at", absolutePath)

    await writeFileChunked(absolutePath, wavData)

    console.log("🎉 DAW-stretched sample saved!")

    return { path: absolutePath, durationSeconds, previewSlot }
}

export async function saveDawStretchedSample(
    sampleAsset: SampleAsset,
    dawBpm: number
) {
    return (await saveDawStretchedSampleInfo(sampleAsset, dawBpm)).path
}

export async function absolutePackImagePath(sampleAsset: SampleAsset) {
    if (!config.samples_dir) {
        throw new Error("❌ Samples Directory not set")
    }

    if (!isSamplesDirValid()) {
        throw new Error("❌ Samples Directory invalid")
    }

    const pack = sampleAsset.parents.items[0]
    const packDir = sanitizePath(pack.name)
    return await join(config.samples_dir, packDir, "cover.jpg")
}

export async function savePackImage(sampleAsset: SampleAsset) {
    const pack = sampleAsset.parents.items[0]
    const packImageUrl = pack?.files[0].url

    const absolutePath = await absolutePackImagePath(sampleAsset)

    if (!absolutePath) {
        throw new Error("❌ Invalid path")
    }

    if (await exists(absolutePath)) {
        console.log("🗃️ Image already exists at", absolutePath)
        return absolutePath
    }

    try {
        const response = await fetch(packImageUrl)
        if (!response.ok) throw new Error("Failed to fetch image")
        const buffer = await response.arrayBuffer()

        console.log("🖼️ Saving pack image at", absolutePath)

        await ensureFileDirectoryExists(absolutePath)

        const file = await create(absolutePath)
        await file.write(new Uint8Array(buffer))
        await file.close()

        console.log("🎉 Pack image saved!")

        return absolutePath
    } catch (e: any) {
        console.log(e.message)
        if (e instanceof TypeError && (e.message.includes("Failed to fetch") || e.message.includes("Load failed"))) {
            console.warn("⚠️ CORS error or network issue when fetching pack image", e)
            return null
        }
        throw e
    }
}
