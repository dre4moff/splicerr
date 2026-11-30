import type { StretchProfile } from "./stretch-profile.svelte"

type RenderAudioOptions = {
    profile?: StretchProfile
    semitones: number
    tempoRatio: number
    trimStartSeconds: number
    maxDurationSeconds: number | null
    signal?: AbortSignal
    priority?: "high" | "background"
}

type WorkerRenderAudioOptions = Omit<RenderAudioOptions, "signal" | "priority">

type RenderRequest = WorkerRenderAudioOptions & {
    id: number
    channels: Float32Array[]
    sampleRate: number
}

type RenderResponse =
    | {
          id: number
          ok: true
          wavData: Uint8Array
          durationSeconds: number
      }
    | {
          id: number
          ok: false
          error: string
      }

type RenderResult = { wavData: Uint8Array; durationSeconds: number }
type RenderJob = {
    request: RenderRequest
    transfer: ArrayBuffer[]
    resolve: (value: RenderResult) => void
    reject: (reason?: unknown) => void
    cleanup: () => void
}

let worker: Worker | null = null
let activeId: number | null = null
let nextId = 1
// Queue on the main thread: aborted jobs can be removed before transferring audio.
const pending = new Map<number, RenderJob>()

function abortError() {
    return new DOMException("Audio render cancelled", "AbortError")
}

function throwIfAborted(signal?: AbortSignal) {
    if (signal?.aborted) throw abortError()
}

function yieldToEventLoop() {
    return new Promise<void>((resolve) => window.setTimeout(resolve, 0))
}

async function copyAudioBufferChannels(buffer: AudioBuffer, signal?: AbortSignal) {
    const channels = Array.from(
        { length: buffer.numberOfChannels },
        () => new Float32Array(buffer.length)
    )
    // Short/medium preview buffers (< ~34s) copy synchronously in < 0.5ms,
    // avoiding unnecessary setTimeout(0) event-loop clamp delays.
    if (buffer.length <= 1_500_000) {
        for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
            throwIfAborted(signal)
            channels[channel].set(buffer.getChannelData(channel))
        }
        return channels
    }
    const chunkFrames = 262_144
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        const source = buffer.getChannelData(channel)
        const destination = channels[channel]
        for (let offset = 0; offset < buffer.length; offset += chunkFrames) {
            throwIfAborted(signal)
            destination.set(source.subarray(offset, offset + chunkFrames), offset)
            await yieldToEventLoop()
        }
    }
    throwIfAborted(signal)
    return channels
}

function stopWorker() {
    if (worker) {
        worker.onmessage = null
        worker.onerror = null
        worker.onmessageerror = null
        worker.terminate()
        worker = null
    }
    activeId = null
}

function failActiveJob(error: Error) {
    const id = activeId
    stopWorker()
    if (id !== null) {
        const job = pending.get(id)
        pending.delete(id)
        job?.cleanup()
        job?.reject(error)
    }
    pumpQueue()
}

function getWorker() {
    if (worker) return worker
    worker = new Worker(new URL("./audio-render-worker.ts", import.meta.url), {
        type: "module",
    })
    worker.onmessage = (event: MessageEvent<RenderResponse>) => {
        const response = event.data
        if (response.id !== activeId) return
        const job = pending.get(response.id)
        pending.delete(response.id)
        activeId = null
        job?.cleanup()
        if (response.ok) {
            job?.resolve({ wavData: response.wavData, durationSeconds: response.durationSeconds })
        } else {
            job?.reject(new Error(response.error))
        }
        pumpQueue()
    }
    worker.onerror = (event) => {
        event.preventDefault()
        failActiveJob(new Error(event.message || "Audio render worker failed"))
    }
    worker.onmessageerror = () => failActiveJob(new Error("Invalid audio worker response"))
    return worker
}

function pumpQueue() {
    if (activeId !== null) return
    const next = pending.entries().next()
    if (next.done) return
    const [id, job] = next.value
    activeId = id
    try {
        getWorker().postMessage(job.request, { transfer: job.transfer })
    } catch (err) {
        queueMicrotask(() => {
            if (activeId === id) failActiveJob(err instanceof Error ? err : new Error(String(err)))
        })
    }
}

export function isAudioRenderWorkerIdle(): boolean {
    return activeId === null && pending.size === 0
}

/** Spawns the audio worker and pre-compiles Signalsmith WASM during idle startup. */
export function warmupAudioRenderWorker() {
    if (typeof Worker === "undefined") return
    try {
        getWorker().postMessage({ kind: "warmup" })
    } catch {
        // ignore warmup failure
    }
}

export function cancelAudioRenderWorker() {
    stopWorker()
    for (const job of pending.values()) {
        job.cleanup()
        job.reject(abortError())
    }
    pending.clear()
}

export async function renderAudioBufferToWav(buffer: AudioBuffer, options: RenderAudioOptions) {
    throwIfAborted(options.signal)
    const channels = await copyAudioBufferChannels(buffer, options.signal)
    const id = nextId++
    const { signal, priority, ...workerOptions } = options
    return new Promise<RenderResult>((resolve, reject) => {
        if (signal?.aborted) {
            reject(abortError())
            return
        }
        const onAbort = () => {
            const job = pending.get(id)
            if (!job) return
            pending.delete(id)
            job.cleanup()
            // Stop CPU work immediately, preserving unrelated queued exports.
            if (activeId === id) stopWorker()
            reject(abortError())
            pumpQueue()
        }
        const newJob: RenderJob = {
            request: { id, channels, sampleRate: buffer.sampleRate, ...workerOptions },
            transfer: channels.map((channel) => channel.buffer as ArrayBuffer),
            resolve,
            reject,
            cleanup: () => signal?.removeEventListener("abort", onAbort),
        }
        if (priority === "high" && pending.size > 0) {
            // Place interactive playback jobs ahead of any queued background jobs.
            const entries = [...pending.entries()]
            pending.clear()
            for (const [existingId, existingJob] of entries) {
                if (existingId === activeId) pending.set(existingId, existingJob)
            }
            pending.set(id, newJob)
            for (const [existingId, existingJob] of entries) {
                if (existingId !== activeId) pending.set(existingId, existingJob)
            }
        } else {
            pending.set(id, newJob)
        }
        signal?.addEventListener("abort", onAbort, { once: true })
        pumpQueue()
    })
}
