<script lang="ts">
    import SampleListEntry from "./sample-list-entry.svelte"
    import VirtualSampleList from "$lib/components/virtual-sample-list.svelte"
    import { SAMPLE_ROW_HEIGHT } from "$lib/shared/virtual-list"
    import SearchInput from "$lib/components/search-input.svelte"
    import { ScrollArea } from "$lib/components/ui/scroll-area"
    import { onMount, tick } from "svelte"
    import SortSelect from "$lib/components/sort-select.svelte"
    import Search from "lucide-svelte/icons/search"
    import Smile from "lucide-svelte/icons/smile"
    import Ghost from "lucide-svelte/icons/ghost"
    import Library from "lucide-svelte/icons/library"
    import Download from "lucide-svelte/icons/download"
    import FolderOpen from "lucide-svelte/icons/folder-open"
    import Shuffle from "lucide-svelte/icons/shuffle"
    import Button from "$lib/components/ui/button/button.svelte"
    import ProgressLoading from "$lib/components/progress-loading.svelte"
    import Separator from "$lib/components/ui/separator/separator.svelte"
    import SortHeader from "$lib/components/sort-header.svelte"
    import ChevronDown from "lucide-svelte/icons/chevron-down"
    import ChevronLeft from "lucide-svelte/icons/chevron-left"
    import ChevronRight from "lucide-svelte/icons/chevron-right"
    import { cn } from "$lib/utils"
    import AssetCategorySelect from "$lib/components/asset-category-select.svelte"
    import BpmSelect from "$lib/components/bpm-select.svelte"
    import AudioPlayer from "$lib/components/audio-player.svelte"
    import TagBadge from "$lib/components/tag-badge.svelte"
    import { globalAudio } from "$lib/shared/audio.svelte"
    import type { AssetSortType } from "$lib/splice/types"
    import { loading } from "$lib/shared/loading.svelte"
    import {
        dataStore,
        storeCallbacks,
        queryStore,
        fetchAssets,
        hydrateStartupCache,
        markStartupInteracted,
        DEFAULT_SORT,
        randomSeed,
        fetchNextPage,
        prefetchVisibleSamples,
        toggleSearchTag,
    } from "$lib/shared/store.svelte"
    import {
        backLabel,
        bindHistoryScroll,
        canGoBack,
        canGoForward,
        forwardLabel,
        goBack,
        goForward,
        initNavigationHistory,
        navigateToPack,
        recordBrowseNavigation,
    } from "$lib/shared/history.svelte"
    import { warmupAudioRenderWorker } from "$lib/shared/audio-render-worker-client"
    import KeySelect from "$lib/components/key-select.svelte"
    import CollectionsSidebar from "$lib/components/collections-sidebar.svelte"
    import { viewStore, toggleCollectionTag } from "$lib/shared/view.svelte"
    import {
        collectionSamples,
        DOWNLOADS_UUID,
        findCollection,
        removeSample,
    } from "$lib/shared/collections.svelte"
    import { config } from "$lib/shared/config.svelte"
    import { revealItemInDir } from "@tauri-apps/plugin-opener"
    import { dawSync, isDawTransportActive, toggleDawSyncedPlayback } from "$lib/shared/daw-sync.svelte"
    import type { PackAsset } from "$lib/splice/types"

    // Single source of truth for the active view. The header, list, empty state
    // and row actions all key off this one derived, so they can never disagree
    // mid-switch (which used to flash "Empty collection" over Browse). Falls back
    // to browse if the active collection was deleted.
    const view = $derived.by(() => {
        if (viewStore.mode === "collection" && viewStore.collectionUuid) {
            const collection = findCollection(viewStore.collectionUuid)
            if (collection) return { kind: "collection" as const, collection }
        }
        return { kind: "browse" as const }
    })

    const activeCollection = $derived(
        view.kind === "collection" ? view.collection : null
    )

    // The samples shown in the main list: search results in browse mode,
    // the collection's stored samples (optionally tag-filtered) in collection mode.
    const shownSamples = $derived.by(() => {
        // Splice pagination can return the same sample on more than one page.
        // The results list is keyed by uuid, and a duplicate key throws in
        // Svelte 5 (each_key_duplicate), which breaks rendering of that part of
        // the list — rows and waveforms vanish. Dedupe by uuid so keys are
        // always unique.
        const dedupeByUuid = <T extends { uuid: string }>(samples: T[]) => {
            const seen = new Set<string>()
            return samples.filter((sample) => {
                if (seen.has(sample.uuid)) return false
                seen.add(sample.uuid)
                return true
            })
        }
        if (view.kind !== "collection")
            return dedupeByUuid(dataStore.sampleAssets)
        const samples = collectionSamples(view.collection.uuid)
        if (viewStore.tagFilter.length == 0) return dedupeByUuid(samples)
        return dedupeByUuid(
            samples.filter((sample) =>
                viewStore.tagFilter.every((tagUuid) =>
                    sample.tags.some((tag) => tag.uuid == tagUuid)
                )
            )
        )
    })

    // Aggregated tag counts across the open collection's samples, most common first.
    const collectionTagSummary = $derived.by(() => {
        if (view.kind !== "collection") return []
        const counts = new Map<
            string,
            { uuid: string; label: string; count: number }
        >()
        for (const sample of collectionSamples(view.collection.uuid)) {
            for (const tag of sample.tags) {
                const entry = counts.get(tag.uuid) ?? {
                    uuid: tag.uuid,
                    label: tag.label,
                    count: 0,
                }
                entry.count++
                counts.set(tag.uuid, entry)
            }
        }
        return [...counts.values()].sort((a, b) => b.count - a.count)
    })

    // Which empty-state to show, derived from the same source as the list so the
    // message can never disagree with what's actually rendered.
    const emptyStateKind = $derived.by(() => {
        if (shownSamples.length > 0) return null
        if (view.kind === "collection") {
            return viewStore.tagFilter.length > 0
                ? "no-tag-match"
                : "empty-collection"
        }
        if (loading.fetchError) return "error"
        if (loading.beforeFirstLoad) return "welcome"
        return "no-results"
    })

    // TODO: Taxonomy comboboxes (maybe just pass all tags to each)
    // const instrumentTags = $derived(() =>
    //     dataStore.tag_summary.filter(
    //         (entry) => entry.tag.taxonomy.name == "Instrument"
    //     )
    // )

    // const genreTags = $derived(() =>
    //     dataStore.tag_summary.filter(
    //         (entry) => entry.tag.taxonomy.name == "Genre"
    //     )
    // )

    storeCallbacks.onbeforedataupdate = () => {
        // The tag drawer/viewport only exist in browse mode; a fetch can resolve
        // while a collection is open, so bail out if they're not mounted.
        viewportRef?.scrollTo({ top: 0, behavior: "auto" })
    }

    storeCallbacks.onbeforetagsupdate = () => {
        if (!tagsDrawerRef || !tagsContainerRef) return
        tagsDrawerRef.style.height = `${tagsContainerRef.offsetHeight}px`
    }

    let expandTags = $state(false)

    let viewportRef = $state<HTMLElement>(null!)
    let tagsContainerRef = $state<HTMLElement>(null!)
    let tagsDrawerRef = $state<HTMLElement>(null!)
    let searchInputRef = $state<HTMLInputElement>(null!)

    $effect(() => {
        const container = tagsContainerRef
        const drawer = tagsDrawerRef
        if (!container || !drawer) return
        const resize = () => { drawer.style.height = `${container.offsetHeight}px` }
        const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(resize)
        observer?.observe(container)
        // Keep the panel usable on WebKit versions without ResizeObserver.
        if (!observer) { dataStore.tag_summary; expandTags; void tick().then(resize) }
        window.addEventListener("resize", resize)
        resize()
        return () => {
            observer?.disconnect()
            window.removeEventListener("resize", resize)
        }
    })

    const selectedSampleIndex = $derived(
        shownSamples.findIndex(
            (sampleAsset) => sampleAsset.uuid == globalAudio.currentAsset?.uuid
        )
    )

    const updateSort = (newSort: AssetSortType) => {
        if (viewStore.mode !== "browse") return
        if (queryStore.sort == newSort) {
            if (queryStore.order == "DESC") {
                queryStore.order = "ASC"
            } else {
                queryStore.sort = DEFAULT_SORT
                queryStore.order = "DESC"
            }
        } else {
            queryStore.sort = newSort
            queryStore.order = "DESC"
        }
        fetchAssets()
    }

    const openPack = (pack: PackAsset) => {
        navigateToPack(pack)
    }

    const submitBrowseFilter = () => {
        recordBrowseNavigation()
        void fetchAssets()
    }

    const selectOrPlaySample = (sampleAsset: (typeof shownSamples)[number]) => {
        if (isDawTransportActive()) {
            globalAudio.selectSampleAsset(sampleAsset, false)
            return
        }

        globalAudio.playSampleAsset(sampleAsset)
    }

    async function revealSample(index: number) {
        if (!viewportRef) return
        const top = index * SAMPLE_ROW_HEIGHT
        if (top < viewportRef.scrollTop) viewportRef.scrollTop = top
        else if (top + SAMPLE_ROW_HEIGHT > viewportRef.scrollTop + viewportRef.clientHeight) {
            viewportRef.scrollTop = top + SAMPLE_ROW_HEIGHT - viewportRef.clientHeight
        }
        // Mount the target row before focusing it during keyboard navigation.
        await tick()
        document.getElementById(`sample-list-entry-${shownSamples[index]?.uuid}`)
            ?.scrollIntoView({ block: "nearest" })
    }

    const gotoPrev = () => {
        const currentIndex = shownSamples.findIndex(
            (asset) => asset.uuid === globalAudio.currentAsset?.uuid
        )
        if (currentIndex > 0) {
            const sampleAsset = shownSamples[currentIndex - 1]
            selectOrPlaySample(sampleAsset)
            void revealSample(currentIndex - 1)
        }
    }

    const gotoNext = () => {
        const currentIndex = shownSamples.findIndex(
            (asset) => asset.uuid === globalAudio.currentAsset?.uuid
        )
        if (currentIndex !== -1 && currentIndex + 1 < shownSamples.length) {
            const sampleAsset = shownSamples[currentIndex + 1]
            selectOrPlaySample(sampleAsset)
            void revealSample(currentIndex + 1)
        }
    }

    // const updateTagSummary = () =>
    //     dataStore.tag_summary.sort(
    //         (a: any, b: any) =>
    //             Number(dataStore.tags.includes(b.tag.uuid)) -
    //             Number(dataStore.tags.includes(a.tag.uuid))
    //     )

    let visiblePrefetchTimer: ReturnType<typeof setTimeout> | null = null
    let lastVisibleKey = ""

    function handleVisibleSamplesChange(visible: (typeof shownSamples)[number][]) {
        if (dawSync.connected || visible.length === 0) return
        const targetSlice = visible.slice(0, 14)
        const key = targetSlice.map((s) => s.uuid).join(",")
        if (key === lastVisibleKey) return
        lastVisibleKey = key

        if (visiblePrefetchTimer !== null) {
            clearTimeout(visiblePrefetchTimer)
            visiblePrefetchTimer = null
        }

        // First paint starts immediately; scrolling settles briefly (40ms)
        // before warming visible rows + directional look-ahead over Rust pool.
        const delay = dataStore.descrambledSamples.size === 0 ? 0 : 40
        if (delay === 0) {
            prefetchVisibleSamples(targetSlice)
        } else {
            visiblePrefetchTimer = setTimeout(() => {
                visiblePrefetchTimer = null
                prefetchVisibleSamples(targetSlice)
            }, delay)
        }
    }

    onMount(() => {
        const viewport = viewportRef
        const onScroll = () => {
            if (viewportRef.scrollTop > 40) {
                markStartupInteracted()
            }
            if (
                viewStore.mode === "browse" &&
                !loading.assets &&
                viewportRef.scrollTop + viewportRef.clientHeight >=
                    viewportRef.scrollHeight - viewportRef.clientHeight * 2.5
            ) {
                void fetchNextPage()
            }
        }
        viewport.addEventListener("scroll", onScroll, { passive: true })

        bindHistoryScroll(
            () => viewportRef?.scrollTop ?? 0,
            (top) => {
                void tick().then(() => {
                    viewportRef?.scrollTo({ top, behavior: "auto" })
                })
            }
        )
        initNavigationHistory()

        const onWindowKeyDown = (event: KeyboardEvent) => {
            if ((event.metaKey && event.key === "[") || (event.altKey && event.key === "ArrowLeft")) {
                event.preventDefault()
                void goBack()
            } else if ((event.metaKey && event.key === "]") || (event.altKey && event.key === "ArrowRight")) {
                event.preventDefault()
                void goForward()
            }
        }
        const onWindowMouseUp = (event: MouseEvent) => {
            if (event.button === 3) {
                event.preventDefault()
                void goBack()
            } else if (event.button === 4) {
                event.preventDefault()
                void goForward()
            }
        }
        window.addEventListener("keydown", onWindowKeyDown)
        window.addEventListener("mouseup", onWindowMouseUp)

        searchInputRef.focus()

        // Hydrate cached default Browse snapshot synchronously (< 5ms) so
        // waveforms & SSD-cached samples are playable immediately on launch,
        // while live GraphQL refreshes in the background.
        hydrateStartupCache()
        fetchAssets()
        const warmupTimer = setTimeout(() => warmupAudioRenderWorker(), 350)
        return () => {
            clearTimeout(warmupTimer)
            if (visiblePrefetchTimer !== null) {
                clearTimeout(visiblePrefetchTimer)
                visiblePrefetchTimer = null
            }
            window.removeEventListener("keydown", onWindowKeyDown)
            window.removeEventListener("mouseup", onWindowMouseUp)
            viewport.removeEventListener("scroll", onScroll)
            storeCallbacks.onbeforedataupdate = null
            storeCallbacks.onbeforetagsupdate = null
        }
    })
</script>

<div class="macos-shell flex size-full min-h-0 flex-col overflow-hidden p-3">
    <div class="glass-panel flex min-h-0 flex-1 overflow-hidden rounded-[26px]">
        <CollectionsSidebar />
        <main class="flex min-h-0 flex-grow flex-col min-w-0">
    <div class="flex flex-shrink-0 flex-col px-5 pt-5 pb-3 gap-4">
        <div class="flex gap-3 justify-between items-center">
            <!-- Feature: Persistent Splice-style Back/Forward history controls
                 pinned to the top-left on every screen (Browse, Pack, Downloads,
                 Likes, Collections) so users can step freely back and forth. -->
            <div class="flex items-center gap-1 flex-shrink-0">
                <Button
                    variant="ghost"
                    size="icon"
                    class="size-9 rounded-full bg-white/[0.06] text-muted-foreground hover:bg-white/[0.14] hover:text-foreground disabled:opacity-30"
                    disabled={!canGoBack()}
                    title={backLabel()}
                    aria-label={backLabel()}
                    onclick={() => void goBack()}
                >
                    <ChevronLeft size="18" />
                </Button>
                <Button
                    variant="ghost"
                    size="icon"
                    class="size-9 rounded-full bg-white/[0.06] text-muted-foreground hover:bg-white/[0.14] hover:text-foreground disabled:opacity-30"
                    disabled={!canGoForward()}
                    title={forwardLabel()}
                    aria-label={forwardLabel()}
                    onclick={() => void goForward()}
                >
                    <ChevronRight size="18" />
                </Button>
            </div>
            {#if view.kind === "browse"}
                <SearchInput
                    bind:value={queryStore.query}
                    onsubmit={submitBrowseFilter}
                    class="max-w-[720px] flex-grow"
                    bind:inputRef={searchInputRef}
                />
                <KeySelect
                    bind:key={queryStore.key}
                    bind:chord_type={queryStore.chord_type}
                    onselect={submitBrowseFilter}
                />
                <BpmSelect
                    bind:bpm={queryStore.bpm}
                    bind:min_bpm={queryStore.min_bpm}
                    bind:max_bpm={queryStore.max_bpm}
                    onsubmit={submitBrowseFilter}
                />
                <AssetCategorySelect
                    bind:asset_category_slug={queryStore.asset_category_slug}
                    onselect={submitBrowseFilter}
                />
            {:else}
                <div class="flex flex-grow items-center justify-between gap-3 min-w-0">
                    <h2 class="text-xl font-bold truncate">
                        {activeCollection?.name ?? "Collection"}
                    </h2>
                    {#if activeCollection?.uuid === DOWNLOADS_UUID && config.samples_dir}
                        <Button
                            variant="outline"
                            size="sm"
                            class="h-8 gap-1.5 text-xs shrink-0"
                            onclick={() => {
                                if (config.samples_dir) {
                                    void revealItemInDir(config.samples_dir).catch(() => {})
                                }
                            }}
                        >
                            <FolderOpen size="14" />
                            Open folder
                        </Button>
                    {/if}
                </div>
            {/if}
        </div>

        {#if view.kind === "browse" && queryStore.parent_asset_pack}
            {@const activePack = queryStore.parent_asset_pack}
            {@const packTitle = activePack.name?.split("/").slice(-1)[0] ?? queryStore.parent_asset_name ?? "Pack"}
            {@const packImg = activePack.files?.[0]?.url}
            <div class="glass-panel flex items-center gap-3.5 rounded-[22px] p-3">
                {#if packImg}
                    <img
                        src={packImg}
                        alt={packTitle}
                        class="size-16 rounded-xl border border-white/10 object-cover shadow-lg flex-shrink-0"
                        draggable="false"
                    />
                {:else}
                    <div class="size-16 rounded-xl border border-white/10 bg-white/[0.08] flex-shrink-0"></div>
                {/if}
                <div class="min-w-0 flex-grow">
                    <div class="flex items-center gap-2">
                        <span class="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                            Pack
                        </span>
                        <span class="text-xs text-muted-foreground tabular-nums">
                            {loading.assets
                                ? "· Loading..."
                                : `· ${dataStore.total_records.toLocaleString()} sounds`}
                        </span>
                    </div>
                    <h2 class="truncate text-xl font-bold leading-tight text-foreground">
                        {packTitle}
                    </h2>
                </div>
            </div>
        {/if}

        {#if view.kind === "browse"}
        {#if dataStore.tags.length > 0}
            <div class="flex flex-wrap items-center gap-2" aria-label="Active search tags">
                {#each dataStore.tags as uuid (uuid)}
                    <Button variant="outline" size="sm" class="glass-pill glass-pill-active h-7 rounded-full"
                        aria-label={`Remove ${dataStore.tagLabels[uuid] ?? uuid} filter`}
                        onclick={() => toggleSearchTag({ uuid, label: dataStore.tagLabels[uuid] ?? uuid, __typename: "Tag" })}>
                        {dataStore.tagLabels[uuid] ?? uuid} ×
                    </Button>
                {/each}
                <Button variant="ghost" size="sm" class="h-7" onclick={() => { dataStore.tags = []; fetchAssets() }}>
                    Clear tags
                </Button>
            </div>
        {/if}
        <div
            class="transition-[height] ease-in-out overflow-clip"
            bind:this={tagsDrawerRef}
        >
            <div
                class="flex justify-between gap-2"
                bind:this={tagsContainerRef}
            >
                <div
                    class={cn(
                        "min-w-0 relative",
                        !expandTags &&
                            "pr-4 after:content-[''] after:absolute after:inset-y-0 after:right-0 after:w-4 after:bg-gradient-to-r after:from-transparent after:to-background after:pointer-events-none"
                    )}
                >
                    <div
                        class={cn(
                            "flex text-nowrap gap-2 overflow-clip flex-shrink",
                            expandTags && "flex-wrap"
                        )}
                    >
                        {#each dataStore.tag_summary as tag}
                            {@const active = dataStore.tags.includes(
                                tag.tag.uuid
                            )}
                            <TagBadge
                                label={tag.tag.label}
                                count={tag.count}
                                {active}
                                onclick={() => toggleSearchTag(tag.tag)}
                            />
                        {/each}
                    </div>
                </div>
                <Button
                    variant="outline"
                    size="icon"
                    aria-label={expandTags ? "Collapse tags" : "Show all tags"}
                    onclick={() => {
                        expandTags = !expandTags
                        tick().then(() => {
                            tagsDrawerRef.style.height =
                                tagsContainerRef.offsetHeight + "px"
                        })
                    }}
                    class="shrink-0 h-8 px-5 rounded-full text-muted-foreground"
                >
                    <ChevronDown
                        size="18"
                        class={cn(
                            "transition-transform ease-in-out",
                            expandTags ? "rotate-[-180deg]" : ""
                        )}
                    /></Button
                >
            </div>
        </div>

        <div class="flex justify-between items-center gap-2">
            <div class="text-muted-foreground text-sm flex-grow tabular-nums">
                {dataStore.total_records.toLocaleString()} results
            </div>
            <Button
                variant="outline"
                size="icon"
                onclick={() => {
                    queryStore.random_seed = randomSeed()
                    queryStore.sort = "random"
                    queryStore.order = "DESC"
                    fetchAssets()
                }}
            >
                <Shuffle />
            </Button>
            <SortSelect
                bind:sort={queryStore.sort}
                onselect={() => { queryStore.order = "DESC"; fetchAssets() }}
                order={queryStore.order}
            />
        </div>
        {:else}
        <div class="flex flex-col gap-2">
            {#if collectionTagSummary.length > 0}
                <div class="flex flex-wrap gap-1 max-h-24 overflow-y-auto">
                    {#each collectionTagSummary as tag (tag.uuid)}
                        {@const active = viewStore.tagFilter.includes(tag.uuid)}
                        <TagBadge
                            label={tag.label}
                            count={tag.count}
                            {active}
                            onclick={() => toggleCollectionTag(tag.uuid)}
                        />
                    {/each}
                </div>
            {/if}
            <div class="text-muted-foreground text-xs">
                {shownSamples.length.toLocaleString()} sounds
            </div>
        </div>
        {/if}

        <div class="glass-panel flex flex-col overflow-hidden rounded-[22px]">
            <div
                class="flex gap-2 items-center justify-between overflow-clip px-6 py-4"
            >
                <div class="w-12 flex-shrink-0 text-xs uppercase tracking-wide text-muted-foreground">
                    Pack
                </div>
                <div
                    class="w-12 flex-shrink-0 text-xs text-muted-foreground"
                ></div>
                <SortHeader
                    value="name"
                    label="Filename"
                    sort={queryStore.sort}
                    order={queryStore.order}
                    onsort={updateSort}
                    class="min-w-32 w-96 flex-[3_1_auto]"
                />
                <div class="min-w-40 w-[220px] flex-grow md:block hidden text-xs uppercase tracking-wide text-muted-foreground">
                    Waveform
                </div>
                <SortHeader
                    value="duration"
                    label="Time"
                    sort={queryStore.sort}
                    order={queryStore.order}
                    onsort={updateSort}
                    class="flex-shrink-0 w-14 flex-grow"
                />
                <SortHeader
                    value="key"
                    label="Key"
                    sort={queryStore.sort}
                    order={queryStore.order}
                    onsort={updateSort}
                    class="flex-shrink-0 w-14 flex-grow"
                />
                <SortHeader
                    value="bpm"
                    label="BPM"
                    sort={queryStore.sort}
                    order={queryStore.order}
                    onsort={updateSort}
                    class="flex-shrink-0 w-14 flex-grow"
                />
            </div>
            <ProgressLoading
                loading={loading.assets || loading.waveformsCount > 0}
            />
        </div>
    </div>
    <ScrollArea
        class="px-5 min-h-0 flex-1 before:content-[''] before:absolute before:inset-x-0 before:top-0 before:h-6 before:bg-gradient-to-t before:from-transparent before:to-background/80 before:pointer-events-none after:content-[''] after:absolute after:inset-x-0 after:bottom-0 after:h-6 after:bg-gradient-to-b after:from-transparent after:to-background/80 after:pointer-events-none"
        bind:viewportRef
        onkeydown={(e) => {
            switch (e.key) {
                case "ArrowUp":
                    e.preventDefault()
                    gotoPrev()
                    break
                case "ArrowDown":
                    e.preventDefault()
                    gotoNext()
                    break
                case "ArrowLeft":
                    e.preventDefault()
                    gotoPrev()
                    break
                case "ArrowRight":
                    e.preventDefault()
                    gotoNext()
                    break
                case " ":
                    e.preventDefault()
                    toggleDawSyncedPlayback()
                    break
            }
        }}
    >
        <div class="flex flex-col pb-4 min-h-full">
            {#if shownSamples.length > 0}
            <VirtualSampleList
                samples={shownSamples}
                viewport={viewportRef}
                onvisiblechange={handleVisibleSamplesChange}
            >
            {#snippet row(sampleAsset, index)}
                {@const selected =
                    globalAudio.currentAsset?.uuid == sampleAsset.uuid}
                <SampleListEntry
                    {sampleAsset}
                    {selected}
                    playing={selected &&
                        (isDawTransportActive()
                            ? dawSync.playing && dawSync.playbackEnabled
                            : !globalAudio.paused)}
                    collectionUuid={view.kind === "collection"
                        ? view.collection.uuid
                        : null}
                    onopenpack={openPack}
                    onremove={() => {
                        if (view.kind === "collection")
                            removeSample(
                                view.collection.uuid,
                                sampleAsset.uuid
                            )
                    }}
                />
            {/snippet}
            </VirtualSampleList>
            {:else}
                <div
                    class="flex flex-col gap-2 justify-center items-center size-full text-muted-foreground"
                >
                    {#if emptyStateKind === "no-tag-match"}
                        <Search size="48" />
                        <p class="font-bold text-xl">No matches</p>
                        <p class="text-sm">No sounds match the selected tags.</p>
                    {:else if emptyStateKind === "empty-collection"}
                        {#if activeCollection?.uuid === DOWNLOADS_UUID}
                            <Download size="48" />
                            <p class="font-bold text-xl">No downloaded samples yet</p>
                            <p class="text-sm">
                                Click the download button or drag a sample to save it locally.
                            </p>
                        {:else}
                            <Library size="48" />
                            <p class="font-bold text-xl">Empty collection</p>
                            <p class="text-sm">
                                Add sounds from Browse using the menu on each row.
                            </p>
                        {/if}
                    {:else if emptyStateKind === "error"}
                        <Ghost size="48" />
                        <p class="font-bold text-xl">Something went wrong :/</p>
                        <p class="text-sm">Couldn't load any samples</p>
                        <Button onclick={fetchAssets}>Retry</Button>
                    {:else if emptyStateKind === "welcome"}
                        <Smile size="48" />
                        <p class="font-bold text-xl">Hey there!</p>
                        <p class="text-sm">Make some cool music, will ya?</p>
                    {:else}
                        <Search size="48" />
                        <p class="font-bold text-xl">No results</p>
                        <p class="text-sm">Try different keywords</p>
                    {/if}
                </div>
            {/if}
            {#if view.kind === "browse" && loading.fetchError && dataStore.sampleAssets.length > 0}
                <div
                    class="flex flex-col py-8 gap-2 justify-center items-center text-muted-foreground"
                >
                    <Ghost size="48" />
                    <p class="font-bold text-xl">Something went wrong :/</p>
                    <p class="text-sm">Couldn't load any more samples</p>
                    <Button onclick={fetchAssets}>Retry</Button>
                </div>
            {/if}
        </div>
    </ScrollArea>
        </main>
    </div>
    <AudioPlayer onprev={gotoPrev} onnext={gotoNext} onopenpack={openPack} />
</div>
