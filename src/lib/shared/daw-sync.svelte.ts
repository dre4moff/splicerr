import { invoke } from "@tauri-apps/api/core"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"
import type { SampleAsset } from "$lib/splice/types"
import { formatKey } from "$lib/utils"
import { globalAudio } from "./audio.svelte"
import { config } from "./config.svelte"
import { getDescrambledSampleBytes } from "./store.svelte"
import { semitonesFor } from "./transpose.svelte"
import {
    isOneShotSample,
    originalSampleBpm,
    tempoMultiplierFor,
} from "./sample-tempo.svelte"
import { toast } from "./toasts.svelte"

const MAX_PACKET_AGE_MS = 250

export const ONE_SHOT_NOTE_RATES = [
    { beats: 2, label: "1/2", about: "half note" },
    { beats: 1, label: "1/4", about: "quarter note" },
    { beats: 0.5, label: "1/8", about: "eighth note" },
    { beats: 0.25, label: "1/16", about: "sixteenth note" },
] as const

export const ONE_SHOT_BAR_RATES = [
    { beats: 4, label: "1 Bar", short: "1B", about: "1 bar" },
    { beats: 8, label: "2 Bars", short: "2B", about: "2 bars" },
    { beats: 16, label: "4 Bars", short: "4B", about: "4 bars" },
] as const

export function formatOneShotRateShort(beats: number): string {
    const all: ReadonlyArray<{ beats: number; label: string; short?: string }> = [
        ...ONE_SHOT_NOTE_RATES,
        ...ONE_SHOT_BAR_RATES,
    ]
    const hit = all.find((r) => Math.abs(r.beats - beats) < 0.02)
    return hit ? (hit.short ?? hit.label) : `${beats}b`
}

export const dawSync = $state({
    pluginInstalled: false,
    connected: false,
    bridgeActive: true,
    hostName: "DAW",
    playing: false,
    auditionPlaying: false,
    playbackEnabled: true,
    waitingForBar: false,
    nextPhraseBarNumber: 1,
    bpm: null as number | null,
    ppqPosition: 0,
    barNumber: 1,
    beatInBar: 1,
    beatsPerBar: 4,
    timeSignatureNumerator: 4,
    timeSignatureDenominator: 4,
    audioPort: 0,
    instanceId: 0,
    tempoSyncEnabled: true,
    oneShotRepeatEnabled: true,
    oneShotRepeatBeats: 4,
    loadedSampleDurationSeconds: 0,
    samplePositionSeconds: null as number | null,
    sampleActive: false,
    visualCurrentTime: 0,
    visualDuration: 0,
    loadingSample: false,
    lastPacketAt: 0,
    lastError: null as string | null,
})

let unlisten: UnlistenFn | null = null
let statusTimer: number | null = null
let heartbeatTimer: number | null = null
let visualTimer = 0
let loadedSampleUuid: string | null = null
let loadGeneration = 0
let userManuallyPausedInBridge = false
let lastTransportPlaySeq: number | null = null
let lastTransportStopSeq: number | null = null
let warnedLegacyPlugin = false

function clamp(v: number, min: number, max: number) {
    return Math.min(max, Math.max(min, v))
}

function positiveModulo(value: number, divisor: number) {
    if (!Number.isFinite(value) || !Number.isFinite(divisor) || divisor <= 0) return 0
    return ((value % divisor) + divisor) % divisor
}

function validTimeSig(v: unknown, fallback: number) {
    return typeof v === "number" && Number.isFinite(v)
        ? Math.max(1, Math.round(v))
        : fallback
}

function cleanTitle(asset: SampleAsset): string {
    const raw = asset.name.split("/").slice(-1)[0] || asset.name || "Untitled"
    return raw.replace(/\.(wav|aif|aiff|mp3)$/i, "")
}

function sampleKeyLabel(asset: SampleAsset | null): string {
    if (!asset?.key) return ""
    return formatKey(asset.key, asset.chord_type) ?? ""
}

export function transposeLabelFor(asset: SampleAsset | null): string {
    const t = config.transpose
    if (!t.enabled) return ""
    if (t.mode === "key") {
        const semi = asset ? semitonesFor(asset) : 0
        if (!asset?.key) return t.target_key
        return semi === 0 ? t.target_key : `${t.target_key} (${semi > 0 ? "+" : ""}${semi})`
    }
    const s = t.semitones
    return s === 0 ? "" : `${s > 0 ? "+" : ""}${s} st`
}

/** True whenever Splicerr Bridge plugin is connected AND active. */
export function isBridgeRoutingActive(): boolean {
    return dawSync.connected && dawSync.bridgeActive
}

export function isDawTransportActive(): boolean {
    return isBridgeRoutingActive()
}

export function isSampleModified(asset: SampleAsset | null): boolean {
    if (!asset) return false
    if (semitonesFor(asset) !== 0) return true
    if (Math.abs(tempoMultiplierFor(asset) - 1) > 0.01) return true
    if (
        isBridgeRoutingActive() &&
        !isOneShotSample(asset) &&
        dawSync.bpm &&
        dawSync.bpm > 0 &&
        originalSampleBpm(asset) > 0 &&
        Math.abs(dawSync.bpm - originalSampleBpm(asset)) > 0.25
    ) {
        return true
    }
    return false
}

function effectiveVisualDuration(): number {
    if (dawSync.loadedSampleDurationSeconds > 0) return dawSync.loadedSampleDurationSeconds
    const asset = globalAudio.currentAsset
    if (asset && asset.duration > 0) return asset.duration / 1000
    return 0
}

function updateDawVisualPosition() {
    const duration = effectiveVisualDuration()
    dawSync.visualDuration = duration
    if (!isBridgeRoutingActive() || !dawSync.auditionPlaying || duration <= 0) {
        dawSync.visualCurrentTime = 0
        return
    }
    const ageMs = Math.max(0, Date.now() - dawSync.lastPacketAt)
    const asset = globalAudio.currentAsset
    const oneShot = isOneShotSample(asset)
    if (dawSync.samplePositionSeconds !== null) {
        if (oneShot && !dawSync.sampleActive) {
            dawSync.visualCurrentTime = 0
            return
        }
        const mult = tempoMultiplierFor(asset)
        const srcBpm = originalSampleBpm(asset)
        let rate = 1
        if (!oneShot) {
            if (dawSync.tempoSyncEnabled && srcBpm > 0 && dawSync.bpm && dawSync.bpm > 0) {
                rate = clamp((dawSync.bpm / srcBpm) * mult, 0.25, 4)
            } else {
                rate = mult
            }
        }
        const interp = dawSync.samplePositionSeconds + (ageMs / 1000) * rate
        dawSync.visualCurrentTime = oneShot
            ? clamp(interp, 0, duration)
            : positiveModulo(interp, duration)
        return
    }
    dawSync.visualCurrentTime = 0
}

function startVisualClock() {
    if (visualTimer || !isBridgeRoutingActive() || !dawSync.auditionPlaying || document.hidden) {
        return
    }
    const step = () => {
        visualTimer = 0
        updateDawVisualPosition()
        if (isBridgeRoutingActive() && dawSync.auditionPlaying && !document.hidden) {
            visualTimer = window.requestAnimationFrame(step)
        }
    }
    visualTimer = window.requestAnimationFrame(step)
}

async function sendControl(patch: Record<string, unknown>) {
    if (!dawSync.connected || !dawSync.audioPort) return
    try {
        await invoke("daw_update_control", {
            args: {
                audioPort: dawSync.audioPort,
                ...patch,
            },
        })
    } catch (err) {
        dawSync.lastError = String(err)
    }
}

function currentControlSnapshot(asset: SampleAsset | null) {
    return {
        bridgeActive: dawSync.bridgeActive,
        auditionPlaying: dawSync.auditionPlaying,
        userPaused: userManuallyPausedInBridge,
        tempoSyncEnabled: true,
        tempoMultiplier: tempoMultiplierFor(asset),
        semitones: asset ? semitonesFor(asset) : config.transpose.enabled ? config.transpose.semitones : 0,
        oneShotRepeatEnabled: dawSync.oneShotRepeatEnabled,
        oneShotRepeatBeats: dawSync.oneShotRepeatBeats,
        transposeLabel: transposeLabelFor(asset),
    }
}

async function ensureDescrambledBridgeFile(asset: SampleAsset): Promise<string> {
    const cached = await invoke<string | null>("get_bridge_audio_file", { uuid: asset.uuid })
    if (cached) return cached

    const bytes = await getDescrambledSampleBytes(asset)
    return await invoke<string>("write_bridge_audio_file", {
        uuid: asset.uuid,
        bytes: Array.from(bytes),
    })
}

async function pushSampleToBridge(
    asset: SampleAsset,
    { play = false, seekRatio = null }: { play?: boolean; seekRatio?: number | null } = {}
) {
    if (!asset || !dawSync.connected || !dawSync.audioPort) return

    const gen = ++loadGeneration
    const audioPort = dawSync.audioPort
    const sameSample = loadedSampleUuid === asset.uuid

    if (play) {
        userManuallyPausedInBridge = false
        dawSync.auditionPlaying = true
        dawSync.playbackEnabled = true
        globalAudio.ref?.pause()
        globalAudio.paused = true
    }

    if (sameSample) {
        const patch = {
            ...currentControlSnapshot(asset),
            ...(play ? { auditionPlaying: true, userPaused: false, ...(seekRatio === null ? { retrigger: true } : {}) } : {}),
            ...(seekRatio !== null ? { seekRatio } : {}),
        }
        await sendControl(patch)
        startVisualClock()
        return
    }

    dawSync.loadingSample = true
    try {
        const localPath = await ensureDescrambledBridgeFile(asset)
        if (gen !== loadGeneration || !dawSync.connected || dawSync.audioPort !== audioPort) return

        const packName = asset.parents?.items?.[0]?.name?.split("/").slice(-1)[0] ?? ""
        await invoke("daw_load_sample", {
            args: {
                audioPort,
                uuid: asset.uuid,
                path: localPath,
                oneShot: isOneShotSample(asset),
                durationMs: asset.duration || 0,
                sourceBpm: originalSampleBpm(asset) || null,
                tempoSyncEnabled: true,
                tempoMultiplier: tempoMultiplierFor(asset),
                semitones: semitonesFor(asset),
                oneShotRepeatEnabled: dawSync.oneShotRepeatEnabled,
                oneShotRepeatBeats: dawSync.oneShotRepeatBeats,
                auditionPlaying: play ? true : dawSync.auditionPlaying,
                userPaused: play ? false : userManuallyPausedInBridge,
                title: cleanTitle(asset),
                artist: "",
                pack: packName,
                keyLabel: sampleKeyLabel(asset),
                transposeLabel: transposeLabelFor(asset),
            },
        })

        if (gen !== loadGeneration) return
        loadedSampleUuid = asset.uuid
        dawSync.loadedSampleDurationSeconds = (asset.duration || 0) / 1000
        dawSync.samplePositionSeconds = 0

        if (seekRatio !== null && seekRatio > 0) {
            await sendControl({ seekRatio, auditionPlaying: true, userPaused: false })
        }
        startVisualClock()
    } catch (err) {
        if (gen === loadGeneration) {
            const msg = err instanceof Error ? err.message : String(err)
            dawSync.lastError = msg
            dawSync.auditionPlaying = false
            dawSync.playbackEnabled = false
            toast({
                title: "Bridge failed to load sample",
                description: msg,
                variant: "error",
                duration: 3000,
            })
        }
    } finally {
        if (gen === loadGeneration) {
            dawSync.loadingSample = false
        }
    }
}

export function auditionSampleInBridge(
    sample: SampleAsset,
    { seekRatio = null }: { seekRatio?: number | null } = {}
) {
    if (!sample) return
    void globalAudio.selectSampleAsset(sample, false)
    if (!isBridgeRoutingActive()) {
        const durSec = (sample.duration || 0) / 1000
        const from = seekRatio !== null && durSec > 0 ? seekRatio * durSec : 0
        void globalAudio.playSampleAsset(sample, from)
        return
    }
    void pushSampleToBridge(sample, { play: true, seekRatio })
}

export function toggleDawSyncedPlayback() {
    const asset = globalAudio.currentAsset
    if (!asset) return
    if (!isBridgeRoutingActive()) {
        if (globalAudio.paused) {
            void globalAudio.playSampleAsset(asset, globalAudio.currentTime)
        } else {
            globalAudio.ref?.pause()
        }
        return
    }
    if (dawSync.auditionPlaying) {
        userManuallyPausedInBridge = true
        dawSync.auditionPlaying = false
        dawSync.playbackEnabled = false
        void sendControl({ auditionPlaying: false, userPaused: true })
    } else {
        userManuallyPausedInBridge = false
        void pushSampleToBridge(asset, { play: true })
    }
}

export function setDawSyncedPlaybackEnabled(enabled: boolean) {
    const next = Boolean(enabled)
    if (!isBridgeRoutingActive()) return
    userManuallyPausedInBridge = !next
    dawSync.auditionPlaying = next
    dawSync.playbackEnabled = next
    if (next && globalAudio.currentAsset) {
        void pushSampleToBridge(globalAudio.currentAsset, { play: true })
    } else {
        void sendControl({ auditionPlaying: false, userPaused: true })
    }
}

export function toggleBridgeActive(): boolean {
    const next = !dawSync.bridgeActive
    dawSync.bridgeActive = next
    dawSync.tempoSyncEnabled = true
    if (next) {
        globalAudio.ref?.pause()
        globalAudio.paused = true
        userManuallyPausedInBridge = false
        void sendControl({
            ...currentControlSnapshot(globalAudio.currentAsset),
            bridgeActive: true,
            tempoSyncEnabled: true,
            userPaused: false,
        })
        if (globalAudio.currentAsset) {
            void pushSampleToBridge(globalAudio.currentAsset, { play: dawSync.playing })
        }
    } else {
        dawSync.auditionPlaying = false
        dawSync.playbackEnabled = false
        void sendControl({ bridgeActive: false, auditionPlaying: false, userPaused: true })
    }
    return next
}

export function setDawOneShotRepeatEnabled(enabled: boolean) {
    dawSync.oneShotRepeatEnabled = Boolean(enabled)
    if (isBridgeRoutingActive()) {
        void sendControl({ oneShotRepeatEnabled: dawSync.oneShotRepeatEnabled })
    }
}

export function setDawOneShotRepeatBeats(beats: number) {
    const next = clamp(Number(beats) || 4, 0.25, 32)
    dawSync.oneShotRepeatBeats = next
    dawSync.oneShotRepeatEnabled = true
    if (isBridgeRoutingActive()) {
        void sendControl({
            oneShotRepeatEnabled: true,
            oneShotRepeatBeats: next,
        })
    }
}

export function seekDawSampleRatio(sample: SampleAsset, ratio: number) {
    const clamped = clamp(Number(ratio) || 0, 0, 0.999)
    if (!sample) return
    if (!isBridgeRoutingActive()) {
        const durSec = (sample.duration || 0) / 1000
        void globalAudio.playSampleAsset(sample, durSec > 0 ? clamped * durSec : 0)
        return
    }
    auditionSampleInBridge(sample, { seekRatio: clamped })
}

export function notifyDawTempoChanged() {
    if (!isBridgeRoutingActive()) return
    const asset = globalAudio.currentAsset
    if (!asset) return
    void sendControl({
        tempoSyncEnabled: true,
        tempoMultiplier: tempoMultiplierFor(asset),
    })
}

export function notifyDawTransposeChanged() {
    if (!isBridgeRoutingActive()) return
    const asset = globalAudio.currentAsset
    void sendControl({
        semitones: asset ? semitonesFor(asset) : config.transpose.enabled ? config.transpose.semitones : 0,
        transposeLabel: transposeLabelFor(asset),
    })
}

export async function refreshBridgeInstalledState(): Promise<boolean> {
    try {
        dawSync.pluginInstalled = Boolean(await invoke<boolean>("bridge_plugins_installed"))
    } catch {
        dawSync.pluginInstalled = false
    }
    return dawSync.pluginInstalled
}

function handlePacket(payload: unknown) {
    let packet: Record<string, unknown> | null = null
    try {
        packet = typeof payload === "string" ? JSON.parse(payload) : (payload as Record<string, unknown>)
    } catch {
        return
    }
    if (!packet || packet.source !== "splicerr-bridge") return

    if (typeof packet.version === "number" && packet.version < 3 && !warnedLegacyPlugin) {
        warnedLegacyPlugin = true
        toast({
            title: "Outdated Splicerr Bridge plugin detected",
            description: "Reinstall Splicerr Bridge in Settings and restart your DAW.",
            variant: "error",
            duration: 5000,
        })
    }

    const receivedAt = Date.now()
    const prevConnected = dawSync.connected
    const prevAudioPort = dawSync.audioPort
    const prevInstanceId = dawSync.instanceId

    const playing = typeof packet.playing === "boolean" ? packet.playing : dawSync.playing
    const bpm =
        typeof packet.bpm === "number" && Number.isFinite(packet.bpm) && packet.bpm > 0
            ? packet.bpm
            : dawSync.bpm
    const rawPpq =
        typeof packet.ppqPosition === "number" && Number.isFinite(packet.ppqPosition)
            ? packet.ppqPosition
            : dawSync.ppqPosition
    const ageMs =
        typeof packet.packetSentAtMs === "number" && Number.isFinite(packet.packetSentAtMs)
            ? clamp(receivedAt - packet.packetSentAtMs, 0, MAX_PACKET_AGE_MS)
            : 0
    const ppqPosition = playing && bpm && bpm > 0 ? rawPpq + (ageMs / 1000) * (bpm / 60) : rawPpq

    dawSync.connected = true
    dawSync.pluginInstalled = true
    dawSync.playing = playing
    dawSync.bpm = bpm
    dawSync.ppqPosition = ppqPosition
    if (typeof packet.hostName === "string" && packet.hostName.trim()) {
        dawSync.hostName = packet.hostName.trim()
    }
    dawSync.audioPort =
        typeof packet.audioPort === "number" && packet.audioPort > 0
            ? Math.round(packet.audioPort)
            : dawSync.audioPort
    dawSync.instanceId =
        typeof packet.instanceId === "number" ? packet.instanceId : dawSync.instanceId

    dawSync.timeSignatureNumerator = validTimeSig(
        packet.timeSignatureNumerator,
        dawSync.timeSignatureNumerator
    )
    dawSync.timeSignatureDenominator = validTimeSig(
        packet.timeSignatureDenominator,
        dawSync.timeSignatureDenominator
    )
    dawSync.beatsPerBar = dawSync.timeSignatureNumerator * (4 / dawSync.timeSignatureDenominator)
    const beatsPerBar = Math.max(1, dawSync.beatsPerBar)
    dawSync.barNumber = Math.max(1, Math.floor(ppqPosition / beatsPerBar) + 1)
    dawSync.beatInBar = positiveModulo(ppqPosition, beatsPerBar) + 1

    if (
        typeof packet.loadedSampleDurationSeconds === "number" &&
        packet.loadedSampleDurationSeconds > 0
    ) {
        dawSync.loadedSampleDurationSeconds = packet.loadedSampleDurationSeconds
    }
    if (typeof packet.samplePositionSeconds === "number" && packet.samplePositionSeconds >= 0) {
        dawSync.samplePositionSeconds = packet.samplePositionSeconds
    }
    if (typeof packet.sampleActive === "boolean") {
        dawSync.sampleActive = packet.sampleActive
    }
    if (typeof packet.effectivePlaying === "boolean") {
        dawSync.auditionPlaying = packet.effectivePlaying
        dawSync.playbackEnabled = packet.effectivePlaying
    }
    if (typeof packet.userPaused === "boolean") {
        userManuallyPausedInBridge = packet.userPaused
    }

    dawSync.lastPacketAt = receivedAt
    dawSync.lastError = null

    const isNewSession =
        !prevConnected ||
        dawSync.audioPort !== prevAudioPort ||
        (dawSync.instanceId > 0 && dawSync.instanceId !== prevInstanceId)

    if (isNewSession) {
        loadedSampleUuid = null
        userManuallyPausedInBridge = false
        lastTransportPlaySeq =
            typeof packet.transportPlaySeq === "number" ? packet.transportPlaySeq : null
        lastTransportStopSeq =
            typeof packet.transportStopSeq === "number" ? packet.transportStopSeq : null

        if (dawSync.bridgeActive) {
            globalAudio.ref?.pause()
            globalAudio.paused = true
        }

        const asset = globalAudio.currentAsset
        void sendControl(currentControlSnapshot(asset))
        if (dawSync.bridgeActive && asset) {
            void pushSampleToBridge(asset, { play: playing })
        }
    } else {
        if (
            typeof packet.transportStopSeq === "number" &&
            packet.transportStopSeq !== lastTransportStopSeq
        ) {
            lastTransportStopSeq = packet.transportStopSeq
            if (dawSync.bridgeActive && typeof packet.effectivePlaying !== "boolean") {
                dawSync.auditionPlaying = false
                dawSync.playbackEnabled = false
            }
        }
        if (
            typeof packet.transportPlaySeq === "number" &&
            packet.transportPlaySeq !== lastTransportPlaySeq
        ) {
            lastTransportPlaySeq = packet.transportPlaySeq
            if (
                dawSync.bridgeActive &&
                globalAudio.currentAsset &&
                !userManuallyPausedInBridge &&
                loadedSampleUuid !== globalAudio.currentAsset.uuid
            ) {
                void pushSampleToBridge(globalAudio.currentAsset, { play: true })
            }
        }
    }

    updateDawVisualPosition()
    startVisualClock()
}

export async function startDawSync() {
    if (unlisten) return
    void refreshBridgeInstalledState()
    try {
        unlisten = await listen("daw-sync", (event) => handlePacket(event.payload))
    } catch {
        return
    }
    statusTimer = window.setInterval(() => {
        const connected = dawSync.lastPacketAt > 0 && Date.now() - dawSync.lastPacketAt < 1500
        const wasConnected = dawSync.connected
        dawSync.connected = connected
        if (!connected && wasConnected) {
            dawSync.playing = false
            dawSync.auditionPlaying = false
            dawSync.playbackEnabled = false
            dawSync.audioPort = 0
            dawSync.instanceId = 0
            loadedSampleUuid = null
            lastTransportPlaySeq = null
            lastTransportStopSeq = null
            dawSync.loadedSampleDurationSeconds = 0
            dawSync.samplePositionSeconds = null
            dawSync.sampleActive = false
            dawSync.visualCurrentTime = 0
            dawSync.visualDuration = 0
        }
    }, 350)

    // Keep C++ Splicerr Bridge's appConnected status alive continuously (plugin times out at 5s).
    heartbeatTimer = window.setInterval(() => {
        if (dawSync.connected && dawSync.audioPort > 0) {
            void sendControl({ bridgeActive: dawSync.bridgeActive })
        }
    }, 1000)
}

export function stopDawSync() {
    if (unlisten) {
        unlisten()
        unlisten = null
    }
    if (statusTimer !== null) {
        clearInterval(statusTimer)
        statusTimer = null
    }
    if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer)
        heartbeatTimer = null
    }
    if (visualTimer) {
        cancelAnimationFrame(visualTimer)
        visualTimer = 0
    }
}
