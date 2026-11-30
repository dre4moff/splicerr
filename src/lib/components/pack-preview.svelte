<script lang="ts">
    import * as HoverCard from "$lib/components/ui/hover-card/index.js"
    import type { PackAsset } from "$lib/splice/types"
    import { cn } from "$lib/utils"

    const {
        pack,
        side = "left",
        size = 12,
        class: className,
        onopenpack,
    }: {
        pack: PackAsset | undefined
        side?: "right" | "top" | "bottom" | "left"
        size?: number
        class?: string
        onopenpack?: (pack: PackAsset) => void
    } = $props()

    const name = $derived(pack?.name.split("/").slice(-1)[0])
    const imgSrc = $derived(pack?.files[0]?.url)
    const sizeStyle = $derived(
        `width: ${size * 0.25}rem; height: ${size * 0.25}rem;`
    )

    const openPackInApp = () => {
        if (!pack) return
        onopenpack?.(pack)
    }

    const handleKeydown = (event: KeyboardEvent) => {
        if (event.key === "Enter" || event.key === " ") {
            event.preventDefault()
            openPackInApp()
        }
    }
</script>

{#if pack}
    <HoverCard.Root>
        <HoverCard.Trigger
            class="flex-shrink-0 cursor-pointer"
            role="button"
            tabindex={0}
            title={`Open pack "${name}"`}
            onclick={(event) => {
                event.stopPropagation()
                openPackInApp()
            }}
            onkeydown={handleKeydown}
            onmousedown={(event) => event.stopPropagation()}
            ondragstart={(event) => event.preventDefault()}
        >
            <img
                src={imgSrc}
                alt={name}
                class={cn(
                    "rounded-xl border border-white/10 object-cover shadow-lg shadow-black/20",
                    className
                )}
                style={sizeStyle}
                draggable="false"
                loading="lazy"
                decoding="async"
            />
        </HoverCard.Trigger>
        <HoverCard.Content {side} class="flex flex-col justify-center gap-2">
            <button
                class="cursor-pointer"
                title={`Open pack "${name}"`}
                onclick={(event) => {
                    event.stopPropagation()
                    openPackInApp()
                }}
            >
                <img src={imgSrc} alt={name} class="w-full rounded" />
            </button>
            <p class="text-sm font-medium">{name}</p>
        </HoverCard.Content>
    </HoverCard.Root>
{:else}
    <div
        class={cn(
            "rounded-xl flex-shrink-0 bg-white/[0.08] border border-white/10",
            className
        )}
        style={sizeStyle}
    ></div>
{/if}
