import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import ts from 'typescript'
import { compileModule } from 'svelte/compiler'

const { build } = createRequire(import.meta.resolve('vite'))('esbuild')

const temporary = await mkdtemp(join(tmpdir(), 'splicerr-search-check-'))
try {
    const outfile = join(temporary, 'store.mjs')
    const stubs = {
        '$lib/splice/api': 'export const SamplesSearch = {}; export const querySplice = (...args) => globalThis.searchRequest(...args)',
        './collections.svelte': 'export const refreshSampleUrl = async () => false',
        './audio.svelte': 'export const globalAudio = { currentAsset: null }',
        './transpose.svelte': 'export const semitonesFor = () => 0',
        './wav': 'export const decodeAudioFromURL = () => { throw new Error("Unexpected audio decode") }; export const decodeAudioFromArrayBuffer = () => { throw new Error("Unexpected audio decode") }',
        '$lib/shared/audio-render-worker-client': 'export const renderAudioBufferToWav = () => { throw new Error("Unexpected audio render") }; export const isAudioRenderWorkerIdle = () => true',
        './stretch-profile.svelte': 'export const stretchProfileFor = () => "auto"; export const renderProfileKey = () => "auto"',
    }
    await build({
        entryPoints: {
            store: resolve('src/lib/shared/store.svelte.ts'),
            virtual: resolve('src/lib/shared/virtual-list.ts'),
            waveform: resolve('src/lib/shared/waveform.ts'),
        }, outdir: temporary, outExtension: { '.js': '.mjs' }, bundle: true,
        platform: 'node', format: 'esm', conditions: ['browser'],
        plugins: [{ name: 'store-check', setup(builder) {
            builder.onResolve({ filter: /.*/ }, args => {
                if (stubs[args.path]) return { path: args.path, namespace: 'stub' }
                if (args.path.startsWith('$lib/')) return { path: resolve('src/lib', args.path.slice(5) + '.ts') }
            })
            builder.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs[args.path], loader: 'js' }))
            builder.onLoad({ filter: /\.svelte\.ts$/ }, async args => ({
                contents: compileModule(ts.transpileModule(await readFile(args.path, 'utf8'), {
                    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
                }).outputText, { filename: args.path, generate: 'client' }).js.code,
                loader: 'js',
            }))
        } }],
    })
    const store = await import(pathToFileURL(outfile).href)
    const { dataStore, queryStore, fetchAssets, fetchNextPage, toggleSearchTag } = store
    const requests = []
    const result = (page = 1, totalPages = 2, items = [{ uuid: 'a', tags: [] }]) => ({ data: { assetsSearch: {
        items, response_metadata: { records: 100 }, pagination_metadata: { currentPage: page, totalPages }, tag_summary: [],
    } } })
    globalThis.searchRequest = async (_, variables) => { requests.push(variables); return result(variables.page) }
    await fetchAssets()
    const tag = (uuid, taxonomy) => ({ uuid, label: uuid, taxonomy: { name: taxonomy }, __typename: 'Tag' })
    await toggleSearchTag(tag('trap', 'Genre'))
    await toggleSearchTag(tag('hats', 'Instrument'))
    await toggleSearchTag(tag('kicks', 'Instrument'))
    assert.deepEqual([...dataStore.tags], ['trap', 'kicks'], 'New sound type replaces the previous type and preserves the genre')
    assert.deepEqual(requests.at(-1).tags, ['kicks', 'trap'])
    await toggleSearchTag(tag('kicks', 'Instrument'))
    assert.deepEqual([...dataStore.tags], ['trap'], 'Clicking an active sound type removes it')
    queryStore.key = null; queryStore.chord_type = 'minor'
    await fetchAssets()
    assert.equal(requests.at(-1).key, null)
    assert.equal(requests.at(-1).chord_type, 'minor')
    queryStore.chord_type = 'major'; await fetchAssets()
    assert.equal(requests.at(-1).key, null)
    assert.equal(requests.at(-1).chord_type, 'major')
    await fetchNextPage()
    assert.equal(requests.at(-1).page, 2)
    assert.equal(dataStore.sampleAssets.length, 1, 'Repeated samples across pages are deduplicated')
    const beforeEnd = requests.length
    await fetchNextPage()
    assert.equal(requests.length, beforeEnd, 'Scrolling at the end sends no more requests')

    queryStore.query = 'retry'
    let failPage = true
    globalThis.searchRequest = async (_, vars) => {
        requests.push(vars)
        if (vars.page === 2 && failPage) return null
        return result(vars.page)
    }
    await fetchAssets(); await fetchNextPage()
    failPage = false
    await fetchAssets()
    assert.equal(requests.at(-1).page, 2, 'Retry must retry the failed page')

    const queued = []
    globalThis.searchRequest = (_, vars) => new Promise(resolveRequest => queued.push({ vars, resolveRequest }))
    queryStore.query = 'slow'
    const slow = fetchAssets()
    const duplicate = fetchAssets()
    assert.equal(slow, duplicate, 'Identical in-flight searches share their request')
    queryStore.query = 'latest'
    const latest = fetchAssets()
    assert.equal(queued.length, 2)
    queued[1].resolveRequest(result(1, 1, [{ uuid: 'latest', tags: [] }]))
    await latest
    queued[0].resolveRequest(result(1, 1, [{ uuid: 'stale', tags: [] }]))
    await slow
    assert.equal(dataStore.sampleAssets[0].uuid, 'latest', 'An old response cannot replace a newer search')

    const { visibleRange, SAMPLE_ROW_HEIGHT } = await import(pathToFileURL(join(temporary, 'virtual.mjs')).href)
    for (const length of [0, 1, 50, 3000, 100000]) {
        for (const top of [0, 500, 10000000]) {
            const range = visibleRange(length, top, 600)
            assert.ok(range.start >= 0 && range.end <= length && range.end >= range.start)
            assert.ok(range.end - range.start <= 21, 'Mounted rows stay bounded even for very large lists')
            assert.equal(range.top + (range.end - range.start) * SAMPLE_ROW_HEIGHT + range.bottom, length * SAMPLE_ROW_HEIGHT)
        }
    }
    const { waveformPath, loadWaveformPath } = await import(pathToFileURL(join(temporary, 'waveform.mjs')).href)
    assert.throws(() => waveformPath([NaN]))
    assert.throws(() => waveformPath([]))
    assert.equal((waveformPath(Array(8000).fill(0.5)).match(/L /g) ?? []).length, 1024, 'SVG complexity stays bounded')
    let active = 0, maxActive = 0, downloads = 0
    const waits = []
    globalThis.fetch = (_, { signal }) => new Promise((resolveFetch, reject) => {
        downloads++; active++; maxActive = Math.max(active, maxActive)
        const finish = () => { active--; resolveFetch(new Response('[0,0.2,0.8,1]')) }
        waits.push(finish)
        signal.addEventListener('abort', () => { active--; reject(new DOMException('Aborted', 'AbortError')) }, { once: true })
    })
    const controllers = Array.from({ length: 12 }, () => new AbortController())
    const waveforms = controllers.map((controller, i) => loadWaveformPath(`waveform-${i}`, controller.signal))
    // Abort a queued download before it consumes a network slot.
    const cancelled = assert.rejects(waveforms[11], { name: 'AbortError' })
    controllers[11].abort()
    await new Promise(resolveTurn => setTimeout(resolveTurn, 0))
    while (waits.length) { waits.shift()(); await new Promise(resolveTurn => setTimeout(resolveTurn, 0)) }
    await Promise.all([...waveforms.slice(0, 11), cancelled])
    assert.equal(maxActive, 8, 'Waveform downloads never exceed eight concurrent requests')
    assert.equal(downloads, 11, 'An aborted queued waveform is never downloaded')
    const cached = await loadWaveformPath('waveform-0', new AbortController().signal)
    assert.ok(cached.startsWith('M 0'))
    assert.equal(downloads, 11, 'Scrolling back reuses the cached waveform')
    const firstController = new AbortController()
    const firstSubscriber = loadWaveformPath('shared-waveform', firstController.signal)
    const secondSubscriber = loadWaveformPath('shared-waveform', new AbortController().signal)
    const firstCancelled = assert.rejects(firstSubscriber, { name: 'AbortError' })
    firstController.abort()
    await firstCancelled
    await new Promise(resolveTurn => setTimeout(resolveTurn, 0))
    assert.equal(downloads, 12, 'Subscribers share one download')
    assert.equal(active, 1, 'Cancelling one subscriber keeps the other download alive')
    waits.shift()()
    assert.ok((await secondSubscriber).startsWith('M 0'))
    console.log('PASS: sound-type replacement, genres, major/minor modes, pagination/retry, stale/duplicate requests, large lists, waveform limits/cache/cancellation')
} finally {
    await rm(temporary, { recursive: true, force: true })
}
