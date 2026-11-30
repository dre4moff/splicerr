<script lang="ts">
    import { cn } from "$lib/utils"
    import Button from "$lib/components/ui/button/button.svelte"
    import Play from "lucide-svelte/icons/play"
    import Pause from "lucide-svelte/icons/pause"
    import SkipForward from "lucide-svelte/icons/skip-forward"
    import SkipBack from "lucide-svelte/icons/skip-back"
    import { globalAudio } from "$lib/shared/audio.svelte"
    import type { MouseEventHandler } from "svelte/elements"
    import type { PackAsset } from "$lib/splice/types"
    import LoaderCircle from "lucide-svelte/icons/loader-circle"
    import { loading } from "$lib/shared/loading.svelte"
    import PackPreview from "$lib/components/pack-preview.svelte"
    import * as Tooltip from "$lib/components/ui/tooltip"
    import { dataStore, toggleSearchTag, searchTagCount } from "$lib/shared/store.svelte"
    import TagBadge from "$lib/components/tag-badge.svelte"
    import { assetIcons } from "$lib/shared/icons.svelte"
    import CircleX from "lucide-svelte/icons/circle-x"
    import VolumeX from "lucide-svelte/icons/volume-x"
    import Volume1 from "lucide-svelte/icons/volume-1"
    import Volume2 from "lucide-svelte/icons/volume-2"
    import Cable from "lucide-svelte/icons/cable"
    import FileAudio from "lucide-svelte/icons/file-audio"
    import TransposeDialog from "$lib/components/transpose-dialog.svelte"
    import {
        dawSync,
        isDawTransportActive,
        toggleDawSyncedPlayback,
        notifyDawTempoChanged,
    } from "$lib/shared/daw-sync.svelte"
    import {
        handleDawSampleDrag,
        isDawSampleDownloading,
    } from "$lib/shared/drag.svelte"

    import { effectiveSampleBpm, tempoMultiplierFor, setTempoMultiplier, type TempoMultiplier } from "$lib/shared/sample-tempo.svelte"

    const tempoOptions: { value: TempoMultiplier; label: string }[] = [
        { value: 0.5, label: "½" },
        { value: 1, label: "1×" },
        { value: 2, label: "2×" },
    ]
    $effect(() => {
        const multiplier = tempoMultiplierFor(globalAudio.currentAsset)
        if (!dawSync.connected && globalAudio.ref) {
            globalAudio.ref.preservesPitch = true
            globalAudio.ref.playbackRate = multiplier
        }
    })

    function changeTempo(multiplier: TempoMultiplier) {
        if (!globalAudio.currentAsset) return
        setTempoMultiplier(globalAudio.currentAsset, multiplier)
        if (dawSync.connected) notifyDawTempoChanged()
    }

    let {
        class: className,
        onnext,
        onprev,
        onopenpack,
        ...restProps
    }: {
        class?: string
        onnext: MouseEventHandler<HTMLButtonElement> &
            MouseEventHandler<HTMLAnchorElement>
        onprev: MouseEventHandler<HTMLButtonElement> &
            MouseEventHandler<HTMLAnchorElement>
        onopenpack?: (pack: PackAsset) => void
    } = $props()

    const currentPack = $derived(globalAudio.currentAsset?.parents.items[0])
    const currentName = $derived(globalAudio.currentAsset?.name.split("/").slice(-1)[0])
    const dawStatusLabel = $derived(
        !dawSync.connected
            ? "DAW off"
            : dawSync.waitingForBar
              ? `Bar ${dawSync.nextPhraseBarNumber}`
              : `${Math.round(dawSync.bpm ?? 0)} BPM`
    )
    const dawStatusTitle = $derived(
        !dawSync.connected
            ? "Splicerr Bridge not connected"
            : dawSync.waitingForBar
              ? `Waiting for 4-bar phrase at bar ${dawSync.nextPhraseBarNumber}`
              : `Connected: ${dawSync.bpm?.toFixed(2) ?? "--"} BPM, bar ${dawSync.barNumber}`
    )
    const progressCurrentTime = $derived(
        isDawTransportActive() ? dawSync.visualCurrentTime : globalAudio.currentTime
    )
    const progressDuration = $derived(
        isDawTransportActive()
            ? dawSync.visualDuration || 0
            : globalAudio.duration || 0
    )
    const progressRatio = $derived(
        progressDuration > 0 ? progressCurrentTime / progressDuration : 0
    )
    const playbackPaused = $derived(
        isDawTransportActive() ? !dawSync.playbackEnabled : globalAudio.paused
    )

    function handleProgressInput(event: Event) {
        if (isDawTransportActive()) return
        globalAudio.currentTime = Number((event.currentTarget as HTMLInputElement).value)
    }
</script>

<div
    class={cn(
        "glass-panel mx-3 mt-3 flex h-[74px] w-[calc(100%-1.5rem)] flex-shrink-0 flex-col overflow-hidden rounded-[24px]",
        className
    )}
    {...restProps}
>
    <audio
        bind:this={globalAudio.ref}
        bind:paused={globalAudio.paused}
        bind:currentTime={globalAudio.currentTime}
        bind:duration={globalAudio.duration}
        bind:volume={globalAudio.volume}
        onloadedmetadata={() => {
            if (!dawSync.connected) {
                globalAudio.ref.preservesPitch = true
                globalAudio.ref.playbackRate = tempoMultiplierFor(globalAudio.currentAsset)
            }
        }}
        onloadstart={() => {
            globalAudio.loading = true
            // TODO: Move into list component
        }}
        oncanplay={() => {
            globalAudio.loading = false
        }}
        oncanplaythrough={() => {
            globalAudio.loading = false
        }}
        onplaying={() => {
            globalAudio.loading = false
        }}
        onerror={() => {
            globalAudio.loading = false
        }}
        onemptied={() => {
            globalAudio.loading = false
        }}
    ></audio>
    <input
        style="--progress: {progressRatio * 100 || 0}%"
        type="range"
        class="slider-nothumb h-1.5"
        min={0}
        max={progressDuration}
        step="any"
        value={progressCurrentTime}
        oninput={handleProgressInput}
        onclick={() => {
            if (!isDawTransportActive()) globalAudio.ref.play()
        }}
    />
    <div class="flex min-h-0 flex-1 items-center justify-between py-2.5 px-5 gap-5">
        <div class="flex gap-1.5">
            <Button
                variant="ghost"
                size="icon-lg"
                class="rounded-full"
                onclick={onprev}
                disabled={!globalAudio.currentAsset}><SkipBack /></Button
            >
            <Button
                variant="ghost"
                size="icon-lg"
                class="rounded-full bg-white/[0.12] hover:bg-white/[0.18]"
                onclick={() => toggleDawSyncedPlayback()}
                disabled={!globalAudio.currentAsset}
            >
                {#if globalAudio.loading || loading.samplesCount}
                    <LoaderCircle class="animate-spin" />
                {:else if playbackPaused}
                    <Play />
                {:else}
                    <Pause />
                {/if}
            </Button>
            <Button
                variant="ghost"
                size="icon-lg"
                class="rounded-full"
                onclick={onnext}
                disabled={!globalAudio.currentAsset}><SkipForward /></Button
            >
        </div>
        {#if globalAudio.currentAsset}
            <div class="flex gap-4 items-center shrink min-w-0">
                <PackPreview side="top" pack={currentPack} {onopenpack} />
                <div class="text-muted-foreground">
                    {#if globalAudio.currentAsset.asset_category_slug in assetIcons}
                        {@const Icon =
                            assetIcons[
                                globalAudio.currentAsset.asset_category_slug
                            ]}
                        <Icon class="group-hover:hidden" />
                    {:else}
                        <CircleX class="group-hover:hidden" />
                    {/if}
                </div>
                <div class="min-w-32 overflow-clip">
                    <div
                        class="text-left pr-4 relative after:content-[''] after:absolute after:inset-y-0 after:right-0 after:w-5 after:bg-gradient-to-r after:from-transparent after:to-background/0 after:pointer-events-none"
                    >
                        <Tooltip.Provider>
                            <Tooltip.Root>
                                <Tooltip.Trigger
                                    class="overflow-clip text-nowrap cursor-grab text-sm font-medium"
                                >
                                    {currentName}
                                </Tooltip.Trigger>
                                <Tooltip.Content>
                                    {currentName}
                                </Tooltip.Content>
                            </Tooltip.Root>
                        </Tooltip.Provider>
                        <div
                            class="flex gap-1 text-xs overflow-clip text-nowrap pr-2 pt-1"
                        >
                            {#each globalAudio.currentAsset.tags as tag}
                                {@const active = dataStore.tags.includes(
                                    tag.uuid
                                )}
                                <TagBadge
                                    label={tag.label}
                                    variant="ghost"
                                    class="h-6 px-2 py-0 text-[11px]"
                                    count={searchTagCount(tag.uuid)}
                                    onclick={() => {
                                        if (!active) {
                                            toggleSearchTag(tag)
                                        }
                                    }}
                                />
                            {/each}
                        </div>
                    </div>
                </div>
            </div>
        {/if}
        <div class="flex items-center gap-2">
            <Tooltip.Provider>
                <Tooltip.Root>
                    <Tooltip.Trigger
                        class={cn(
                            "hidden sm:flex h-9 items-center gap-1.5 rounded-md px-2 text-xs font-medium tabular-nums",
                            dawSync.connected
                                ? dawSync.waitingForBar
                                  ? "glass-pill text-foreground"
                                  : "glass-pill text-foreground"
                                : "text-muted-foreground"
                        )}
                    >
                        <Cable class="size-4" />
                        <span>{dawStatusLabel}</span>
                    </Tooltip.Trigger>
                    <Tooltip.Content>
                        {dawStatusTitle}
                    </Tooltip.Content>
                </Tooltip.Root>
            </Tooltip.Provider>
            {#if globalAudio.currentAsset && dawSync.connected && dawSync.bpm}
                {@const dawDragging = isDawSampleDownloading(
                    globalAudio.currentAsset,
                    dawSync.bpm
                )}
                <Tooltip.Provider>
                    <Tooltip.Root>
                        <Tooltip.Trigger
                            class="glass-control hidden sm:flex h-9 w-9 items-center justify-center rounded-full text-muted-foreground hover:text-foreground cursor-grab"
                            draggable="true"
                            ondragstart={(event) =>
                                handleDawSampleDrag(
                                    event,
                                    globalAudio.currentAsset!,
                                    dawSync.bpm!
                                )}
                        >
                            {#if dawDragging}
                                <LoaderCircle class="size-4 animate-spin" />
                            {:else}
                                <FileAudio class="size-4" />
                            {/if}
                        </Tooltip.Trigger>
                        <Tooltip.Content>
                            {#if dawDragging}
                                Rendering stretched sample...
                            {:else}
                                Drag current sample stretched to {Math.round(
                                    dawSync.bpm
                                )} BPM
                            {/if}
                        </Tooltip.Content>
                    </Tooltip.Root>
                </Tooltip.Provider>
            {/if}
            {#if globalAudio.currentAsset}
                <div class="flex shrink-0 flex-col items-center gap-0.5">
                    <div class="glass-pill flex rounded-full" role="group" aria-label="Sample playback speed">
                        {#each tempoOptions as option}
                            <button
                                class={cn("rounded-full px-2 py-1 text-xs", tempoMultiplierFor(globalAudio.currentAsset) === option.value ? "bg-white/20 text-foreground" : "text-muted-foreground")}
                                aria-pressed={tempoMultiplierFor(globalAudio.currentAsset) === option.value}
                                title={option.value === 0.5 ? "Half speed" : option.value === 2 ? "Double speed" : "Normal speed"}
                                onclick={() => changeTempo(option.value)}
                            >{option.label}</button>
                        {/each}
                    </div>
                    {#if effectiveSampleBpm(globalAudio.currentAsset) > 0}
                        <span class="text-[10px] text-muted-foreground tabular-nums">{dawSync.connected ? "Source " : ""}{(dawSync.connected ? effectiveSampleBpm(globalAudio.currentAsset) : (globalAudio.currentAsset.bpm ?? 0) * tempoMultiplierFor(globalAudio.currentAsset)).toFixed(1)} BPM</span>
                    {/if}
                </div>
            {/if}
            <TransposeDialog />
            <Button
                variant="ghost"
                size="icon-lg"
                class="shrink-0 rounded-full"
                onclick={() => globalAudio.toggleMute()}
            >
                {#if globalAudio.volume == 0}
                    <VolumeX />
                {:else if globalAudio.volume < 0.5}
                    <Volume1 />
                {:else}
                    <Volume2 />
                {/if}
            </Button>
            <input
                style="--progress: {globalAudio.volume * 100}%"
                type="range"
                class="slider-nothumb h-1.5 rounded-full"
                min={0}
                max={1}
                step="any"
                bind:value={globalAudio.volume}
            />
        </div>
    </div>
</div>

<style>
    .slider-nothumb {
        -webkit-appearance: none;
        appearance: none;
        background: transparent;
        cursor: pointer;
        width: 100%;
        overflow: clip;
    }

    .slider-nothumb:focus {
        outline: none;
    }

    .slider-nothumb-track {
        height: 100%;
        background: linear-gradient(
            to right,
            theme("colors.muted.foreground") 0%,
            theme("colors.muted.foreground") calc(var(--progress, 0%)),
            theme("colors.muted.DEFAULT") calc(var(--progress, 0%)),
            theme("colors.muted.DEFAULT") 100%
        );
    }

    .slider-nothumb-thumb {
        -webkit-appearance: none;
        appearance: none;
        width: 1rem;
        height: 100%;
        opacity: 0;
    }

    .slider-nothumb::-webkit-slider-runnable-track {
        @apply slider-nothumb-track;
    }

    .slider-nothumb::-webkit-slider-thumb {
        @apply slider-nothumb-thumb;
    }

    .slider-nothumb:focus::-webkit-slider-thumb {
        @apply slider-nothumb-thumb;
    }

    .slider-nothumb::-moz-range-track {
        @apply slider-nothumb-track;
    }

    .slider-nothumb::-moz-range-thumb {
        @apply slider-nothumb-thumb;
    }

    .slider-nothumb:focus::-moz-range-thumb {
        @apply slider-nothumb-thumb;
    }
</style>
