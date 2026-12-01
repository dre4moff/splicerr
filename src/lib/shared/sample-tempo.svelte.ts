import type { SampleAsset } from "$lib/splice/types"

export type TempoMultiplier = 0.5 | 1 | 2

const state = $state({
    multiplier: 1 as TempoMultiplier,
})

export function originalSampleBpm(asset: SampleAsset | null): number {
    const bpm = asset?.bpm
    return bpm && Number.isFinite(bpm) && bpm > 0 ? bpm : 0
}

export function tempoMultiplierFor(_asset?: SampleAsset | null): TempoMultiplier {
    return state.multiplier
}

export function setTempoMultiplier(_asset: SampleAsset | null, multiplier: TempoMultiplier) {
    state.multiplier = multiplier === 0.5 || multiplier === 2 ? multiplier : 1
}

export function effectiveSampleBpm(asset: SampleAsset | null) {
    const bpm = originalSampleBpm(asset)
    return bpm > 0 ? bpm * state.multiplier : 0
}

export function isOneShotSample(asset: SampleAsset | null) {
    if (!asset) return false
    if (asset.asset_category_slug === "loop") return false
    if (asset.asset_category_slug === "oneshot") return true
    return asset.duration <= 3000
}
