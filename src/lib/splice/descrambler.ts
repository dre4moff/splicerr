/**
 * Feature: Safe sample descrambling with plain-audio detection and bounds checks.
 * Unscrambled MP3/WAV/OGG/FLAC previews pass through untouched, and scrambled
 * headers are bounds-clamped so malformed payloads never hang or corrupt audio.
 */
function looksLikePlainAudio(data: Uint8Array): boolean {
    if (data.length < 4) return true
    // ID3 tag ("ID3")
    if (data[0] === 0x49 && data[1] === 0x44 && data[2] === 0x33) return true
    // Raw MPEG audio frame sync (0xFF followed by 0xE0..0xFF)
    if (data[0] === 0xff && (data[1] & 0xe0) === 0xe0) return true
    // RIFF / WAVE
    if (
        data[0] === 0x52 &&
        data[1] === 0x49 &&
        data[2] === 0x46 &&
        data[3] === 0x46
    ) {
        return true
    }
    // OggS / fLaC
    if (
        (data[0] === 0x4f && data[1] === 0x67 && data[2] === 0x67 && data[3] === 0x53) ||
        (data[0] === 0x66 && data[1] === 0x4c && data[2] === 0x61 && data[3] === 0x43)
    ) {
        return true
    }
    return false
}

export function descrambleSample(data: Uint8Array) {
    if (data.length <= 28 || looksLikePlainAudio(data)) {
        return data
    }

    const rawSize = data
        .subarray(2, 10)
        .reduce(
            (accumulator, byte, index) => accumulator + byte * 256 ** index,
            0
        )
    const audioData = data.slice(28)
    if (!Number.isFinite(rawSize) || rawSize <= 0 || rawSize > audioData.length * 4) {
        return data
    }

    const dataSize = Math.min(rawSize, audioData.length)
    const encodingBlock = String.fromCharCode(...data.subarray(10, 28))

    let passIndex = descramblePass(0, audioData, encodingBlock, dataSize) + dataSize
    if (passIndex < audioData.length) {
        descramblePass(
            passIndex,
            audioData,
            encodingBlock,
            Math.min(passIndex + dataSize, audioData.length)
        )
    }

    return audioData
}

function descramblePass(
    startIndex: number,
    data: Uint8Array,
    encodingBlock: string,
    endIndex: number
) {
    const limit = Math.min(endIndex, data.length)
    for (
        let encodingIndex = 0;
        startIndex < limit;
        startIndex++, encodingIndex = (encodingIndex + 1) % encodingBlock.length
    ) {
        data[startIndex] ^= encodingBlock.charCodeAt(encodingIndex)
    }
    return startIndex
}
