import createSignalsmith, { type SignalsmithModule } from "./generated/signalsmith.mjs"

let engine: Promise<SignalsmithModule> | null = null

export async function warmupSpectralStretch(): Promise<void> {
    await (engine ??= createSignalsmith().catch((error) => {
        engine = null
        throw error
    }))
}

/** Offline processing in the render worker; no AudioWorklet or external service. */
export async function spectralStretch(
    channels: Float32Array[], sampleRate: number, semitones: number,
    tempoRatio: number, percussive: boolean
): Promise<Float32Array[]> {
    const wasm = await (engine ??= createSignalsmith().catch((error) => {
        engine = null
        throw error
    }))
    const count = channels.length
    const length = channels[0].length
    const targetLength = Math.max(1, Math.round(length / tempoRatio))
    if (percussive) {
        // Shorter analysis windows reduce transient smearing. Preserve enough
        // frequency resolution for bass drums; overlap both channels identically.
        wasm._configure(count, Math.round(sampleRate * 0.06), Math.round(sampleRate * 0.015), false)
    } else {
        wasm._presetDefault(count, sampleRate)
    }
    wasm._reset()
    wasm._setTransposeSemitones(semitones, 8000 / sampleRate)

    const inputLatency = wasm._inputLatency()
    const outputLatency = wasm._outputLatency()
    const block = 1024
    const capacity = Math.max(inputLatency, outputLatency, Math.ceil(block * tempoRatio) + 1, block)
    const pointer = wasm._setBuffers(count, capacity)
    const output = Array.from({ length: count }, () => new Float32Array(targetLength))
    let generated = 0

    const fillInput = (start: number, frames: number) => {
        for (let c = 0; c < count; c++) {
            const view = new Float32Array(wasm.HEAP8.buffer, pointer + c * capacity * 4, frames)
            view.fill(0)
            const end = Math.min(length, start + frames)
            if (end > start) view.set(channels[c].subarray(start, end))
        }
    }
    const collect = (frames: number) => {
        // The documented seek/flush contract yields outputLatency preroll.
        const discard = Math.min(frames, Math.max(0, outputLatency - generated))
        const writeAt = Math.max(0, generated - outputLatency)
        const writable = Math.min(frames - discard, targetLength - writeAt)
        if (writable > 0) {
            for (let c = 0; c < count; c++) {
                // Recreate views after processing: Emscripten may have grown memory.
                const view = new Float32Array(wasm.HEAP8.buffer,
                    pointer + (count + c) * capacity * 4, frames)
                output[c].set(view.subarray(discard, discard + writable), writeAt)
            }
        }
        generated += frames
    }

    fillInput(0, inputLatency)
    wasm._seek(inputLatency, tempoRatio)
    let consumed = 0
    for (let offset = 0; offset < targetLength; offset += block) {
        const frames = Math.min(block, targetLength - offset)
        // Cumulative endpoints avoid accumulating rounding drift over long loops.
        const nextConsumed = Math.round((offset + frames) * length / targetLength)
        const inputFrames = nextConsumed - consumed
        fillInput(inputLatency + consumed, inputFrames)
        wasm._process(inputFrames, frames)
        collect(frames)
        consumed = nextConsumed
    }
    // Input above includes inputLatency silence beyond EOF, as required by the
    // fixed-length API. Flush the remaining tail and compensate the exact latency.
    wasm._flush(outputLatency)
    collect(outputLatency)
    wasm._reset()
    return output
}
