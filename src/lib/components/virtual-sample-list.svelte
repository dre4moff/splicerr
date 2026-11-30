<script lang="ts" generics="T extends { uuid: string }">
    import type { Snippet } from "svelte"
    import { SAMPLE_ROW_HEIGHT, visibleRange } from "$lib/shared/virtual-list"

    let { samples, viewport, row, onvisiblechange }: {
        samples: T[]
        viewport: HTMLElement | null
        row: Snippet<[T, number]>
        onvisiblechange?: (visible: T[]) => void
    } = $props()

    let scrollTop = $state(0)
    let viewportHeight = $state(600)
    let scrollDirection = $state<"down" | "up">("down")
    const range = $derived(visibleRange(samples.length, scrollTop, viewportHeight))

    // Feature: Directional scroll look-ahead reporting.
    // Emits currently visible rows followed by 4 look-ahead rows in the active
    // scroll direction so preview audio pre-warms ahead of the user's cursor.
    $effect(() => {
        if (!onvisiblechange) return
        const visibleCount = Math.max(1, Math.ceil(viewportHeight / SAMPLE_ROW_HEIGHT))
        const first = Math.min(
            Math.max(0, samples.length - visibleCount),
            Math.floor(Math.max(0, scrollTop) / SAMPLE_ROW_HEIGHT)
        )
        const visible = samples.slice(first, first + visibleCount)
        const lookAhead =
            scrollDirection === "down"
                ? samples.slice(first + visibleCount, first + visibleCount + 4)
                : samples.slice(Math.max(0, first - 4), first).reverse()
        onvisiblechange([...visible, ...lookAhead])
    })

    $effect(() => {
        const node = viewport
        if (!node) return
        let prevScrollTop = node.scrollTop
        const update = () => {
            const nextScrollTop = node.scrollTop
            if (nextScrollTop > prevScrollTop) scrollDirection = "down"
            else if (nextScrollTop < prevScrollTop) scrollDirection = "up"
            prevScrollTop = nextScrollTop
            scrollTop = nextScrollTop
            viewportHeight = node.clientHeight
        }
        node.addEventListener("scroll", update, { passive: true })
        const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update)
        observer?.observe(node)
        window.addEventListener("resize", update)
        update()
        return () => {
            node.removeEventListener("scroll", update)
            observer?.disconnect()
            window.removeEventListener("resize", update)
        }
    })
</script>

<div style:padding-top={`${range.top}px`} style:padding-bottom={`${range.bottom}px`} style:overflow-anchor="none">
    {#each samples.slice(range.start, range.end) as sample, index (sample.uuid)}
        <div style:height={`${SAMPLE_ROW_HEIGHT}px`} class="pb-1">
            {@render row(sample, range.start + index)}
        </div>
    {/each}
</div>
