import { SimpleFilter, SoundTouch, WebAudioBufferSource } from "soundtouchjs"

import { spectralStretch, warmupSpectralStretch } from "./spectral-stretch"
import type { StretchProfile } from "./stretch-profile.svelte"

type WarmupRequest = {
    kind: "warmup"
}

type RenderRequest = {
    kind?: "render"
    id: number
    profile?: StretchProfile
    channels: Float32Array[]
    sampleRate: number
    semitones: number
    tempoRatio: number
    trimStartSeconds: number
    maxDurationSeconds: number | null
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

const BLOCK = 4096

class WorkerAudioBuffer {
    readonly length: number
    readonly numberOfChannels: number
    readonly sampleRate: number
    readonly duration: number
    private readonly channels: Float32Array[]

    constructor({
        length,
        numberOfChannels,
        sampleRate,
        channels,
    }: {
        length: number
        numberOfChannels: number
        sampleRate: number
        channels?: Float32Array[]
    }) {
        this.length = length
        this.numberOfChannels = numberOfChannels
        this.sampleRate = sampleRate
        this.duration = length / sampleRate
        this.channels =
            channels ??
            Array.from(
                { length: numberOfChannels },
                () => new Float32Array(length)
            )
    }

    getChannelData(channel: number) {
        return this.channels[channel]
    }

    copyToChannel(data: Float32Array, channel: number) {
        this.channels[channel].set(data.subarray(0, this.length))
    }

    copyFromChannel(destination: Float32Array, channel: number) {
        destination.set(
            this.channels[channel].subarray(0, destination.length)
        )
    }
}

function fromChannels(channels: Float32Array[], sampleRate: number) {
    const length = Math.min(...channels.map((channel) => channel.length))
    return new WorkerAudioBuffer({
        length,
        numberOfChannels: channels.length,
        sampleRate,
        channels: channels.map((channel) => channel.subarray(0, length)),
    })
}

function transformAudioBuffer(
    buffer: WorkerAudioBuffer,
    semitones: number,
    tempoRatio: number
): WorkerAudioBuffer {
    const shouldPitch = !!semitones
    const shouldTempo =
        Number.isFinite(tempoRatio) && Math.abs(tempoRatio - 1) >= 0.001
    if (!shouldPitch && !shouldTempo) return buffer

    const channelCount = buffer.numberOfChannels
    const sampleRate = buffer.sampleRate
    const originalLength = buffer.length
    const targetLength = shouldTempo
        ? Math.max(1, Math.round(originalLength / tempoRatio))
        : originalLength
    const padFrames = Math.ceil(sampleRate * 0.5)
    const padded = new WorkerAudioBuffer({
        length: originalLength + padFrames,
        numberOfChannels: channelCount,
        sampleRate,
    })

    for (let channel = 0; channel < channelCount; channel++) {
        padded.copyToChannel(buffer.getChannelData(channel), channel)
    }

    const soundtouch = new SoundTouch()
    soundtouch.stretch.setParameters(sampleRate, 0, 0, 8)
    soundtouch.stretch.quickSeek = false
    if (shouldPitch) soundtouch.pitchSemitones = semitones
    if (shouldTempo) soundtouch.tempo = tempoRatio

    const source = new WebAudioBufferSource(padded)
    const filter = new SimpleFilter(source, soundtouch)
    const interleaved = new Float32Array(BLOCK * 2)
    const output = new WorkerAudioBuffer({
        length: targetLength,
        numberOfChannels: channelCount,
        sampleRate,
    })
    const left = output.getChannelData(0)
    const right = channelCount > 1 ? output.getChannelData(1) : null
    let writeIndex = 0
    let extracted = 0

    while (
        writeIndex < targetLength &&
        (extracted = filter.extract(interleaved, BLOCK)) > 0
    ) {
        const writable = Math.min(extracted, targetLength - writeIndex)
        for (let i = 0; i < writable; i++) {
            left[writeIndex + i] = interleaved[i * 2]
            if (right) right[writeIndex + i] = interleaved[i * 2 + 1]
        }
        writeIndex += writable
    }

    if (writeIndex < targetLength) throw new Error("Classic stretch ended before the audio tail was rendered")
    return output
}

function writeString(view: DataView, offset: number, value: string) {
    for (let i = 0; i < value.length; i++) {
        view.setUint8(offset + i, value.charCodeAt(i))
    }
}

function encodeWav(channels: Float32Array[], sampleRate: number) {
    const channelCount = channels.length
    const frameCount = Math.min(...channels.map((channel) => channel.length))
    const bytesPerSample = 2
    const dataBytes = frameCount * channelCount * bytesPerSample
    const buffer = new ArrayBuffer(44 + dataBytes)
    const view = new DataView(buffer)

    writeString(view, 0, "RIFF")
    view.setUint32(4, 36 + dataBytes, true)
    writeString(view, 8, "WAVE")
    writeString(view, 12, "fmt ")
    view.setUint32(16, 16, true)
    view.setUint16(20, 1, true)
    view.setUint16(22, channelCount, true)
    view.setUint32(24, sampleRate, true)
    view.setUint32(28, sampleRate * channelCount * bytesPerSample, true)
    view.setUint16(32, channelCount * bytesPerSample, true)
    view.setUint16(34, 16, true)
    writeString(view, 36, "data")
    view.setUint32(40, dataBytes, true)

    let offset = 44
    for (let frame = 0; frame < frameCount; frame++) {
        for (let channel = 0; channel < channelCount; channel++) {
            const sample = Math.max(-1, Math.min(1, channels[channel][frame]))
            view.setInt16(
                offset,
                sample < 0 ? sample * 0x8000 : sample * 0x7fff,
                true
            )
            offset += bytesPerSample
        }
    }

    return new Uint8Array(buffer)
}

async function renderToWav(request: RenderRequest) {
    if (!Number.isFinite(request.tempoRatio) || request.tempoRatio < 0.125 || request.tempoRatio > 8 ||
        !Number.isFinite(request.semitones) || Math.abs(request.semitones) > 48 ||
        !Number.isFinite(request.sampleRate) || request.sampleRate < 8000 || request.sampleRate > 192000 ||
        request.channels.length < 1 || request.channels.length > 2 ||
        !Number.isFinite(request.trimStartSeconds) || request.trimStartSeconds < 0 ||
        (request.maxDurationSeconds !== null && (!Number.isFinite(request.maxDurationSeconds) || request.maxDurationSeconds <= 0))) {
        throw new Error("Unsupported audio render parameters")
    }
    // Remove decoder delay in SOURCE time, before stretching. Trimming a fixed
    // 12 ms afterwards shifts the first beat by a different amount at each tempo.
    const sourceLength = Math.min(...request.channels.map((channel) => channel.length))
    if (sourceLength / request.tempoRatio * request.channels.length > 64 * 1024 * 1024) {
        throw new Error("Rendered audio exceeds the 256 MiB working-buffer limit")
    }
    const trimStart = Math.min(sourceLength, Math.max(0,
        Math.round(request.trimStartSeconds * request.sampleRate)))
    const sourceFrames = request.maxDurationSeconds === null
        ? sourceLength - trimStart
        : Math.max(0, Math.round(request.maxDurationSeconds * request.tempoRatio * request.sampleRate))
    const sourceEnd = Math.min(sourceLength, trimStart + sourceFrames)
    if (sourceEnd <= trimStart) throw new Error("Sample has no audio frames to render")
    const source = fromChannels(request.channels.map((channel) =>
        channel.subarray(trimStart, sourceEnd)), request.sampleRate)
    const unchanged = !request.semitones && Math.abs(request.tempoRatio - 1) < 0.000001
    const rendered = unchanged ? source : request.profile === "classic"
        ? transformAudioBuffer(source, request.semitones, request.tempoRatio)
        : fromChannels(await spectralStretch(
            Array.from({ length: source.numberOfChannels }, (_, c) => source.getChannelData(c)),
            request.sampleRate, request.semitones, request.tempoRatio, request.profile === "drums"
        ), request.sampleRate)
    const channels = Array.from(
        { length: rendered.numberOfChannels },
        (_, channel) => rendered.getChannelData(channel)
    )
    // Avoid flat-topping newly generated peaks; preserve channel balance with
    // one gain for the whole render (no pumping or independent channel limiting).
    let peak = 1
    for (const channel of channels) {
        for (const sample of channel) {
            if (!Number.isFinite(sample)) throw new Error("Audio renderer produced a non-finite sample")
            peak = Math.max(peak, Math.abs(sample))
        }
    }
    if (peak > 1) {
        const gain = 0.999 / peak
        for (const channel of channels) {
            for (let i = 0; i < channel.length; i++) channel[i] *= gain
        }
    }
    const wavData = encodeWav(channels, rendered.sampleRate)

    return {
        wavData,
        durationSeconds: rendered.duration,
    }
}

self.onmessage = async (event: MessageEvent<RenderRequest | WarmupRequest>) => {
    const request = event.data
    if (request.kind === "warmup") {
        void warmupSpectralStretch().catch(() => {})
        return
    }

    try {
        const { wavData, durationSeconds } = await renderToWav(request)
        const response: RenderResponse = {
            id: request.id,
            ok: true,
            wavData,
            durationSeconds,
        }
        self.postMessage(response, { transfer: [wavData.buffer] })
    } catch (err) {
        const response: RenderResponse = {
            id: request.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
        }
        self.postMessage(response)
    }
}
