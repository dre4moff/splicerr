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
    import Shuffle from "lucide-svelte/icons/shuffle"
    import Pin from "lucide-svelte/icons/pin"
    import Button from "$lib/components/ui/button/button.svelte"
    import ProgressLoading from "$lib/components/progress-loading.svelte"
    import Separator from "$lib/components/ui/separator/separator.svelte"
    import SortHeader from "$lib/components/sort-header.svelte"
    import ChevronDown from "lucide-svelte/icons/chevron-down"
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
        DEFAULT_SORT,
        randomSeed,
        openPackSamples,
        closePackSamples,
        fetchNextPage,
        toggleSearchTag,
    } from "$lib/shared/store.svelte"
    import KeySelect from "$lib/components/key-select.svelte"
    import CollectionsSidebar from "$lib/components/collections-sidebar.svelte"
    import { viewStore, toggleCollectionTag } from "$lib/shared/view.svelte"
    import {
        collectionSamples,
        findCollection,
        removeSample,
    } from "$lib/shared/collections.svelte"
    import { config, toggleAlwaysOnTop } from "$lib/shared/config.svelte"
    import { toast } from "$lib/shared/toasts.svelte"
    import {
        auditionSampleInBridge,
        dawSync,
        isBridgeRoutingActive,
        toggleDawSyncedPlayback,
    } from "$lib/shared/daw-sync.svelte"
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
        viewStore.mode = "browse"
        viewStore.collectionUuid = null
        viewStore.tagFilter = []
        openPackSamples(pack)
    }

    const selectOrPlaySample = (sampleAsset: (typeof shownSamples)[number]) => {
        auditionSampleInBridge(sampleAsset)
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

    onMount(() => {
        const viewport = viewportRef
        const onScroll = () => {
            if (
                viewStore.mode === "browse" &&
                !loading.assets &&
                viewportRef.scrollTop + viewportRef.clientHeight >=
                    viewportRef.scrollHeight - viewportRef.clientHeight
            ) {
                void fetchNextPage()
            }
        }
        viewport.addEventListener("scroll", onScroll, { passive: true })

        searchInputRef.focus()

        fetchAssets()
        return () => {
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
            {#if view.kind === "browse"}
                <SearchInput
                    bind:value={queryStore.query}
                    onsubmit={fetchAssets}
                    class="max-w-[720px] flex-grow"
                    bind:inputRef={searchInputRef}
                />
                <KeySelect
                    bind:key={queryStore.key}
                    bind:chord_type={queryStore.chord_type}
                    onselect={fetchAssets}
                />
                <BpmSelect
                    bind:bpm={queryStore.bpm}
                    bind:min_bpm={queryStore.min_bpm}
                    bind:max_bpm={queryStore.max_bpm}
                    onsubmit={fetchAssets}
                />
                <AssetCategorySelect
                    bind:asset_category_slug={queryStore.asset_category_slug}
                    onselect={fetchAssets}
                />
            {:else}
                <h2 class="flex-grow text-xl font-bold truncate">
                    {activeCollection?.name ?? "Collection"}
                </h2>
            {/if}
            <Button
                variant={config.always_on_top ? "default" : "outline"}
                size="icon"
                class="flex-shrink-0"
                aria-pressed={config.always_on_top}
                title={config.always_on_top
                    ? "Pinned on top of DAW (click to unpin)"
                    : "Pin window on top of DAW"}
                aria-label={config.always_on_top ? "Unpin window" : "Pin window on top"}
                onclick={async () => {
                    const pinned = await toggleAlwaysOnTop()
                    toast({
                        title: pinned ? "Pinned on top" : "Unpinned",
                        description: pinned
                            ? "Splicerr stays above your DAW & other windows"
                            : "Normal window layering restored",
                        duration: 1800,
                    })
                }}
            >
                <Pin size={15} fill={config.always_on_top ? "currentColor" : "none"} />
            </Button>
        </div>

        {#if view.kind === "browse" && queryStore.parent_asset_name}
            <div class="flex items-center gap-2 text-sm text-muted-foreground">
                <span class="truncate">
                    Pack: <span class="font-medium text-foreground"
                        >{queryStore.parent_asset_name}</span
                    >
                </span>
                <Button
                    variant="ghost"
                    size="sm"
                    class="h-7 px-2"
                    onclick={closePackSamples}
                >
                    Clear
                </Button>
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
            <VirtualSampleList samples={shownSamples} viewport={viewportRef}>
            {#snippet row(sampleAsset, index)}
                {@const selected =
                    globalAudio.currentAsset?.uuid == sampleAsset.uuid}
                <SampleListEntry
                    {sampleAsset}
                    {selected}
                    playing={selected &&
                        (isBridgeRoutingActive()
                            ? dawSync.auditionPlaying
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
                        <Library size="48" />
                        <p class="font-bold text-xl">Empty collection</p>
                        <p class="text-sm">
                            Add sounds from Browse using the menu on each row.
                        </p>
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
