<script lang="ts">
    import { invoke } from "@tauri-apps/api/core"
    import { cn } from "$lib/utils"
    import Button from "$lib/components/ui/button/button.svelte"
    import * as Popover from "$lib/components/ui/popover/index.js"
    import { Switch } from "$lib/components/ui/switch/index.js"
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
    import { settingsDialog } from "$lib/shared/config.svelte"
    import { saveDawStretchedSample, saveSample } from "$lib/shared/files.svelte"
    import TagBadge from "$lib/components/tag-badge.svelte"
    import { assetIcons } from "$lib/shared/icons.svelte"
    import CircleX from "lucide-svelte/icons/circle-x"
    import VolumeX from "lucide-svelte/icons/volume-x"
    import Volume1 from "lucide-svelte/icons/volume-1"
    import Volume2 from "lucide-svelte/icons/volume-2"
    import Cable from "lucide-svelte/icons/cable"
    import Copy from "lucide-svelte/icons/copy"
    import Check from "lucide-svelte/icons/check"
    import FileAudio from "lucide-svelte/icons/file-audio"
    import TransposeDialog from "$lib/components/transpose-dialog.svelte"
    import {
        ONE_SHOT_BAR_RATES,
        ONE_SHOT_NOTE_RATES,
        dawSync,
        formatOneShotRateShort,
        isBridgeRoutingActive,
        isSampleModified,
        notifyDawTempoChanged,
        seekDawSampleRatio,
        setDawOneShotRepeatBeats,
        setDawOneShotRepeatEnabled,
        toggleBridgeActive,
        toggleDawSyncedPlayback,
    } from "$lib/shared/daw-sync.svelte"
    import {
        handleDawSampleDrag,
        prefetchDawSampleDrag,
    } from "$lib/shared/drag.svelte"
    import {
        isOneShotSample,
        originalSampleBpm,
        setTempoMultiplier,
        tempoMultiplierFor,
        type TempoMultiplier,
    } from "$lib/shared/sample-tempo.svelte"
    import { toast } from "$lib/shared/toasts.svelte"

    const tempoOptions: { value: TempoMultiplier; label: string }[] = [
        { value: 0.5, label: "½" },
        { value: 1, label: "1×" },
        { value: 2, label: "2×" },
    ]

    let bridgeMenuOpen = $state(false)
    let copying = $state(false)
    let copiedRecently = $state(false)
    let copyTimer: number | null = null
    const pasteShortcut =
        typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent)
            ? "⌘V"
            : "Ctrl+V"

    const current = $derived(globalAudio.currentAsset)
    const bridgeActive = $derived(isBridgeRoutingActive())
    const modified = $derived(isSampleModified(current))
    const oneShot = $derived(isOneShotSample(current))

    $effect(() => {
        const multiplier = tempoMultiplierFor(globalAudio.currentAsset)
        if (!bridgeActive && globalAudio.ref) {
            globalAudio.ref.preservesPitch = true
            globalAudio.ref.playbackRate = multiplier
        }
    })

    $effect(() => {
        if (!dawSync.connected) {
            bridgeMenuOpen = false
        }
    })

    $effect(() => {
        return () => {
            if (copyTimer !== null) clearTimeout(copyTimer)
        }
    })

    function changeTempo(multiplier: TempoMultiplier) {
        if (!globalAudio.currentAsset) return
        setTempoMultiplier(globalAudio.currentAsset, multiplier)
        if (bridgeActive) notifyDawTempoChanged()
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

    const currentPack = $derived(current?.parents.items[0])
    const currentName = $derived(current?.name.split("/").slice(-1)[0])
    const dawStatusLabel = $derived(
        !dawSync.connected
            ? "DAW off"
            : !dawSync.bridgeActive
              ? "Bridge off"
              : `${Math.round(dawSync.bpm ?? 0)} BPM`
    )
    const dawStatusTitle = $derived(
        !dawSync.connected
            ? dawSync.pluginInstalled
                ? "Add Splicerr Bridge (AU/VST3) on a track in any DAW to sync"
                : "Install Splicerr Bridge plugin in Settings"
            : bridgeActive
              ? `DAW Bridge synced (${dawSync.bpm?.toFixed(1) ?? "--"} BPM · Bar ${dawSync.barNumber}) — click for options`
              : "DAW Bridge paused — click to re-enable sync"
    )
    const tempoSubtitle = $derived.by(() => {
        if (!current) return ""
        if (bridgeActive && oneShot) {
            return dawSync.oneShotRepeatEnabled
                ? `Repeat ${formatOneShotRateShort(dawSync.oneShotRepeatBeats)}`
                : "One-shot"
        }
        const srcBpm = originalSampleBpm(current)
        if (bridgeActive && dawSync.bpm && dawSync.bpm > 0 && srcBpm > 0) {
            return `${Math.round(dawSync.bpm * tempoMultiplierFor(current))} BPM`
        }
        if (srcBpm > 0) {
            return `${Math.round(srcBpm * tempoMultiplierFor(current))} BPM`
        }
        return ""
    })
    const progressCurrentTime = $derived(
        bridgeActive ? dawSync.visualCurrentTime : globalAudio.currentTime
    )
    const progressDuration = $derived(
        bridgeActive ? dawSync.visualDuration || 0 : globalAudio.duration || 0
    )
    const progressRatio = $derived(
        progressDuration > 0 ? Math.min(1, Math.max(0, progressCurrentTime / progressDuration)) : 0
    )
    const playbackPaused = $derived(
        bridgeActive ? !dawSync.auditionPlaying : globalAudio.paused
    )
    const isBusy = $derived(
        (bridgeActive && dawSync.loadingSample) || globalAudio.loading || loading.samplesCount > 0
    )

    function handleProgressInput(event: Event) {
        const value = Number((event.currentTarget as HTMLInputElement).value)
        if (bridgeActive) {
            if (progressDuration > 0 && current) {
                seekDawSampleRatio(current, value / progressDuration)
            }
            return
        }
        if (!globalAudio.ref) return
        globalAudio.ref.currentTime = value
        globalAudio.currentTime = value
    }

    function handleDisconnectedBridgeClick() {
        if (!dawSync.pluginInstalled) {
            settingsDialog.open = true
            return
        }
        toast({
            title: "Add Splicerr Bridge in your DAW",
            description: "Load Splicerr Bridge (AU / VST3) on a track in any DAW to sync automatically.",
            duration: 3200,
            onClick: () => {
                settingsDialog.open = true
            },
        })
    }

    async function handleCopySample() {
        if (!current || copying) return
        copying = true
        try {
            const useModified = modified
            const targetBpm = bridgeActive && dawSync.bpm && dawSync.bpm > 0 ? dawSync.bpm : 0
            const path = useModified
                ? await saveDawStretchedSample(current, targetBpm, {
                      tempoSyncEnabled: bridgeActive,
                  })
                : await saveSample(current)
            await invoke("copy_file_to_clipboard", { path })
            copiedRecently = true
            if (copyTimer !== null) clearTimeout(copyTimer)
            copyTimer = window.setTimeout(() => {
                copiedRecently = false
            }, 1800)
            toast({
                title: useModified ? "Copied modified WAV" : "Copied WAV",
                description: `Press ${pasteShortcut} in your DAW to paste directly onto a track`,
                duration: 2200,
            })
        } catch (err) {
            toast({
                title: "Copy failed",
                description: String(err),
                variant: "error",
                duration: 2800,
            })
        } finally {
            copying = false
        }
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
            if (!bridgeActive && globalAudio.ref) {
                globalAudio.ref.preservesPitch = true
                globalAudio.ref.playbackRate = tempoMultiplierFor(globalAudio.currentAsset)
            }
        }}
        onloadstart={() => {
            globalAudio.loading = true
        }}
        oncanplaythrough={() => {
            globalAudio.loading = false
        }}
    ></audio>
    <input
        style="--progress: {progressRatio * 100 || 0}%"
        type="range"
        class="slider-nothumb h-1.5"
        min={0}
        max={progressDuration || 1}
        step="any"
        value={progressCurrentTime}
        oninput={handleProgressInput}
        onclick={() => {
            if (!bridgeActive && globalAudio.ref?.src) {
                void globalAudio.ref.play().catch(() => {})
            }
        }}
    />
    <div class="flex min-h-0 flex-1 items-center justify-between py-2.5 px-5 gap-5">
        <div class="flex gap-1.5">
            <Button
                variant="ghost"
                size="icon-lg"
                class="rounded-full"
                onclick={onprev}
                disabled={!current}><SkipBack /></Button
            >
            <Button
                variant="ghost"
                size="icon-lg"
                class="rounded-full bg-white/[0.12] hover:bg-white/[0.18]"
                onclick={() => toggleDawSyncedPlayback()}
                disabled={!current}
            >
                {#if isBusy}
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
                disabled={!current}><SkipForward /></Button
            >
        </div>
        {#if current}
            <div class="flex gap-4 items-center shrink min-w-0">
                <PackPreview side="top" pack={currentPack} {onopenpack} />
                <div class="text-muted-foreground">
                    {#if current.asset_category_slug in assetIcons}
                        {@const Icon = assetIcons[current.asset_category_slug]}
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
                            {#each current.tags as tag}
                                {@const active = dataStore.tags.includes(tag.uuid)}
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
            {#if dawSync.connected}
                <Popover.Root bind:open={bridgeMenuOpen}>
                    <Popover.Trigger
                        class={cn(
                            "hidden sm:flex h-9 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium tabular-nums transition-colors",
                            bridgeActive
                                ? "glass-pill text-foreground"
                                : "text-muted-foreground hover:text-foreground"
                        )}
                        title={dawStatusTitle}
                    >
                        <span
                            class={cn(
                                "size-1.5 rounded-full transition-colors",
                                bridgeActive ? "bg-emerald-400" : "bg-muted-foreground/45"
                            )}
                        ></span>
                        <Cable class="size-4" />
                        <span>{dawStatusLabel}</span>
                    </Popover.Trigger>
                    <Popover.Content side="top" align="center" class="w-64 p-4">
                        <div class="flex items-center justify-between gap-2">
                            <div class="min-w-0">
                                <div class="truncate text-sm font-semibold text-foreground">
                                    DAW Bridge
                                </div>
                                <div class="text-[11px] text-muted-foreground tabular-nums">
                                    {dawSync.bpm ? `${Math.round(dawSync.bpm)} BPM` : "-- BPM"} · {dawSync.timeSignatureNumerator}/{dawSync.timeSignatureDenominator} · Bar {dawSync.barNumber}
                                </div>
                            </div>
                            <Switch
                                checked={dawSync.bridgeActive}
                                onCheckedChange={() => {
                                    const nowActive = toggleBridgeActive()
                                    toast({
                                        title: nowActive ? "DAW Bridge synced" : "DAW Bridge off",
                                        description: nowActive
                                            ? "Synced to your DAW tempo & transport"
                                            : "Playing locally at original BPM",
                                        duration: 1800,
                                    })
                                }}
                            />
                        </div>

                        <p class="mt-2 text-[11px] leading-relaxed text-muted-foreground">
                            {bridgeActive
                                ? "Audio & tempo automatically synced with your DAW."
                                : "Paused — auditioning on local speakers at original BPM."}
                        </p>

                        {#if current && oneShot && bridgeActive}
                            <div class="mt-3 space-y-2 border-t border-border pt-3">
                                <div class="flex items-center justify-between gap-2">
                                    <span class="text-xs font-medium text-foreground">
                                        One-Shot Repeat
                                    </span>
                                    <Switch
                                        checked={dawSync.oneShotRepeatEnabled}
                                        onCheckedChange={(v) => setDawOneShotRepeatEnabled(v)}
                                    />
                                </div>

                                <div
                                    class={cn(
                                        "space-y-1.5",
                                        !dawSync.oneShotRepeatEnabled && "opacity-45"
                                    )}
                                >
                                    <div class="grid grid-cols-4 gap-1">
                                        {#each ONE_SHOT_NOTE_RATES as rate}
                                            {@const active =
                                                dawSync.oneShotRepeatEnabled &&
                                                Math.abs(dawSync.oneShotRepeatBeats - rate.beats) <
                                                    0.02}
                                            <button
                                                type="button"
                                                class={cn(
                                                    "h-7 rounded-md text-xs font-medium tabular-nums transition-colors",
                                                    active
                                                        ? "bg-primary text-primary-foreground"
                                                        : "bg-secondary text-muted-foreground hover:text-foreground"
                                                )}
                                                onclick={() => setDawOneShotRepeatBeats(rate.beats)}
                                            >
                                                {rate.label}
                                            </button>
                                        {/each}
                                    </div>
                                    <div class="grid grid-cols-3 gap-1">
                                        {#each ONE_SHOT_BAR_RATES as rate}
                                            {@const active =
                                                dawSync.oneShotRepeatEnabled &&
                                                Math.abs(dawSync.oneShotRepeatBeats - rate.beats) <
                                                    0.02}
                                            <button
                                                type="button"
                                                class={cn(
                                                    "h-7 rounded-md text-xs font-medium tabular-nums transition-colors",
                                                    active
                                                        ? "bg-primary text-primary-foreground"
                                                        : "bg-secondary text-muted-foreground hover:text-foreground"
                                                )}
                                                onclick={() => setDawOneShotRepeatBeats(rate.beats)}
                                            >
                                                {rate.label}
                                            </button>
                                        {/each}
                                    </div>
                                </div>
                            </div>
                        {/if}

                        {#if current}
                            <div class="mt-3 border-t border-border pt-3">
                                <Button
                                    variant="outline"
                                    size="sm"
                                    class="w-full gap-1.5 text-xs"
                                    disabled={copying}
                                    onclick={() => void handleCopySample()}
                                >
                                    {#if copying}
                                        <LoaderCircle class="size-3.5 animate-spin" />
                                    {:else if copiedRecently}
                                        <Check class="size-3.5" />
                                    {:else}
                                        <Copy class="size-3.5" />
                                    {/if}
                                    <span>
                                        {copiedRecently
                                            ? "Copied to Clipboard"
                                            : modified
                                              ? `Copy Modified WAV (${pasteShortcut})`
                                              : `Copy WAV (${pasteShortcut})`}
                                    </span>
                                </Button>
                            </div>
                        {/if}
                    </Popover.Content>
                </Popover.Root>
            {:else}
                <button
                    type="button"
                    class="hidden sm:flex h-9 items-center gap-1.5 rounded-md px-2 text-xs font-medium tabular-nums text-muted-foreground hover:text-foreground transition-colors"
                    title={dawStatusTitle}
                    onclick={handleDisconnectedBridgeClick}
                >
                    <Cable class="size-4" />
                    <span>{dawStatusLabel}</span>
                </button>
            {/if}

            {#if current && bridgeActive && dawSync.bpm}
                <Tooltip.Provider>
                    <Tooltip.Root>
                        <Tooltip.Trigger
                            class="glass-control hidden sm:flex h-9 w-9 items-center justify-center rounded-full text-muted-foreground hover:text-foreground cursor-grab"
                            draggable="true"
                            onpointerdown={() =>
                                prefetchDawSampleDrag(current, dawSync.bpm!, true)}
                            onmouseenter={() =>
                                prefetchDawSampleDrag(current, dawSync.bpm!, true)}
                            ondragstart={(event) =>
                                handleDawSampleDrag(event, current, dawSync.bpm!, true)}
                        >
                            <FileAudio class="size-4" />
                        </Tooltip.Trigger>
                        <Tooltip.Content>
                            Drag current sample stretched to {Math.round(dawSync.bpm)} BPM
                        </Tooltip.Content>
                    </Tooltip.Root>
                </Tooltip.Provider>
            {/if}

            {#if current}
                <div class="flex shrink-0 flex-col items-center gap-0.5">
                    <div
                        class="glass-pill flex rounded-full"
                        role="group"
                        aria-label="Sample playback speed"
                    >
                        {#each tempoOptions as option}
                            <button
                                class={cn(
                                    "rounded-full px-2 py-1 text-xs",
                                    tempoMultiplierFor(current) === option.value
                                        ? "bg-white/20 text-foreground"
                                        : "text-muted-foreground"
                                )}
                                aria-pressed={tempoMultiplierFor(current) === option.value}
                                title={option.value === 0.5
                                    ? "Half speed"
                                    : option.value === 2
                                      ? "Double speed"
                                      : "Normal speed"}
                                onclick={() => changeTempo(option.value)}>{option.label}</button
                            >
                        {/each}
                    </div>
                    {#if tempoSubtitle}
                        <span class="text-[10px] text-muted-foreground tabular-nums">
                            {tempoSubtitle}
                        </span>
                    {/if}
                </div>
            {/if}

            <TransposeDialog />

            <div
                class={cn("flex items-center gap-2 transition-opacity", bridgeActive && "opacity-35")}
                title={bridgeActive ? "Volume controlled by your DAW track" : undefined}
            >
                <Button
                    variant="ghost"
                    size="icon-lg"
                    class="shrink-0 rounded-full disabled:pointer-events-none"
                    disabled={bridgeActive}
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
                    class="slider-nothumb h-1.5 rounded-full disabled:pointer-events-none"
                    min={0}
                    max={1}
                    step="any"
                    disabled={bridgeActive}
                    bind:value={globalAudio.volume}
                />
            </div>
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
