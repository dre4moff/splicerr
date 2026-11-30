/**
 * Feature: Type-safe Splice media file resolution and pooled Rust media fetch.
 * - Matches audio and waveform files by `asset_file_type_slug` (with safe
 *   extension/index fallbacks) so samples whose `files[]` order differs still play.
 * - Routes CDN downloads through the Rust `fast_fetch_bytes` keep-alive pool +
 *   RAM/SSD cache, eliminating repeated cold TLS handshakes and CORS retries.
 */
import { invoke } from "@tauri-apps/api/core"
import { fetch as tauriFetch } from "@tauri-apps/plugin-http"
import type { AssetFile, SampleAsset } from "$lib/splice/types"

export class FastFetchHttpError extends Error {
    status: number
    constructor(status: number, message: string) {
        super(message)
        this.name = "FastFetchHttpError"
        this.status = status
    }
}

function hasTauriRuntime(): boolean {
    return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window
}

function isAudioFile(file: AssetFile): boolean {
    const slug = file.asset_file_type_slug?.toLowerCase() ?? ""
    if (slug.includes("mp3") || slug.includes("audio") || slug.includes("wav")) {
        return true
    }
    const path = file.path?.toLowerCase() ?? ""
    return path.endsWith(".mp3") || path.endsWith(".wav") || path.endsWith(".ogg")
}

function isWaveformFile(file: AssetFile): boolean {
    const slug = file.asset_file_type_slug?.toLowerCase() ?? ""
    if (slug.includes("waveform")) return true
    const path = file.path?.toLowerCase() ?? ""
    return path.endsWith(".json")
}

export function getSampleAudioUrl(sampleAsset: SampleAsset): string | null {
    const files = sampleAsset.files ?? []
    const matched = files.find((f) => f?.url && isAudioFile(f))
    return matched?.url ?? files[0]?.url ?? null
}

export function getSampleWaveformUrl(sampleAsset: SampleAsset): string {
    const files = sampleAsset.files ?? []
    const matched = files.find((f) => f?.url && isWaveformFile(f))
    return matched?.url ?? files[1]?.url ?? ""
}

/**
 * Downloads raw bytes from a Splice CDN URL using the pooled keep-alive Rust
 * HTTP client (single IPC call, reused TLS sockets, zero CORS round-trip).
 * Falls back cleanly to standard fetch / tauriFetch in non-Tauri environments.
 */
export async function fastFetchBytes(
    url: string,
    signal?: AbortSignal
): Promise<Uint8Array> {
    if (signal?.aborted) {
        throw new DOMException("Fetch cancelled", "AbortError")
    }

    if (hasTauriRuntime()) {
        try {
            const buffer = await invoke<ArrayBuffer>("fast_fetch_bytes", { url })
            if (signal?.aborted) {
                throw new DOMException("Fetch cancelled", "AbortError")
            }
            return new Uint8Array(buffer)
        } catch (err) {
            if (signal?.aborted) {
                throw new DOMException("Fetch cancelled", "AbortError")
            }
            const msg = String(err)
            const httpMatch = msg.match(/\bHTTP (\d{3})\b/)
            if (httpMatch) {
                throw new FastFetchHttpError(Number(httpMatch[1]), msg)
            }
            console.info("🌐 fast_fetch_bytes fallback:", msg)
        }
    }

    const response = await fetch(url, { signal }).catch((err) => {
        if (signal?.aborted) throw err
        return tauriFetch(url, { signal })
    })
    if (!response.ok) {
        throw new FastFetchHttpError(
            response.status,
            `HTTP ${response.status} ${response.statusText}`
        )
    }
    const arrayBuffer = await response.arrayBuffer()
    if (signal?.aborted) {
        throw new DOMException("Fetch cancelled", "AbortError")
    }
    return new Uint8Array(arrayBuffer)
}
