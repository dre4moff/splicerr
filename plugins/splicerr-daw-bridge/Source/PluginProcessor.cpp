#include "PluginProcessor.h"
#include "PluginEditor.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <limits>

std::atomic<uint64_t> SplicerrBridgeAudioProcessor::nextInstanceId { 1 };
std::atomic<uint64_t> SplicerrBridgeAudioProcessor::primaryInstanceId { 0 };

namespace
{
double optionalOrZero(juce::Optional<double> value)
{
    return value.hasValue() ? *value : 0.0;
}

juce::String jsonBool(bool value)
{
    return value ? "true" : "false";
}

juce::String jsonEscape(const juce::String& s)
{
    return s.replace("\\", "\\\\")
            .replace("\"", "\\\"")
            .replace("\n", " ")
            .replace("\r", " ");
}

double positiveModulo(double value, double divisor)
{
    if (! std::isfinite(value) || ! std::isfinite(divisor) || divisor <= 0.0)
        return 0.0;
    const auto r = std::fmod(value, divisor);
    return r < 0.0 ? r + divisor : r;
}

double circularBeatDiff(double a, double b, double period)
{
    if (period <= 0.0)
        return 0.0;
    auto diff = std::fmod(a - b, period);
    if (diff > period * 0.5)
        diff -= period;
    else if (diff < -period * 0.5)
        diff += period;
    return diff;
}

float readLinear(const float* data, int numFrames, double pos, bool wrap)
{
    if (data == nullptr || numFrames <= 0)
        return 0.0f;
    if (wrap)
    {
        const auto p = positiveModulo(pos, static_cast<double>(numFrames));
        const auto i0 = juce::jlimit(0, numFrames - 1, static_cast<int>(std::floor(p)));
        const auto i1 = (i0 + 1) % numFrames;
        const auto frac = static_cast<float>(p - std::floor(p));
        return data[i0] + (data[i1] - data[i0]) * frac;
    }
    if (pos < 0.0 || pos >= static_cast<double>(numFrames))
        return 0.0f;
    const auto i0 = juce::jlimit(0, numFrames - 1, static_cast<int>(std::floor(pos)));
    const auto i1 = juce::jmin(i0 + 1, numFrames - 1);
    const auto frac = static_cast<float>(pos - std::floor(pos));
    return data[i0] + (data[i1] - data[i0]) * frac;
}
} // namespace

SplicerrBridgeAudioProcessor::SplicerrBridgeAudioProcessor()
    : AudioProcessor(BusesProperties()
                         .withInput("Input", juce::AudioChannelSet::stereo(), false)
                         .withOutput("Output", juce::AudioChannelSet::stereo(), true)),
      instanceId(nextInstanceId.fetch_add(1)),
      sendSocket(false),
      recvSocket(false)
{
    primaryInstanceId.store(instanceId);
    const auto rawHost = juce::String(juce::PluginHostType().getHostDescription());
    hostDescription = (rawHost.isNotEmpty() && rawHost != "Unknown") ? rawHost : "DAW";

    formatManager.registerBasicFormats();

    scratchInL.assign(static_cast<size_t>(maxStretchInFrames), 0.0f);
    scratchInR.assign(static_cast<size_t>(maxStretchInFrames), 0.0f);
    scratchOutL.assign(static_cast<size_t>(maxBlockFrames), 0.0f);
    scratchOutR.assign(static_cast<size_t>(maxBlockFrames), 0.0f);

    stretcher.presetDefault(2, 44100.0f, true);
    stretcherConfiguredRate = 44100.0;
    const auto preRollSize = static_cast<size_t>(juce::jmax(1024, stretcher.seekLength() + 64));
    seekPreRollL.assign(preRollSize, 0.0f);
    seekPreRollR.assign(preRollSize, 0.0f);

    startLoaderThread();
    startUdpReceiver();
    startTimerHz(timerHz);
}

SplicerrBridgeAudioProcessor::~SplicerrBridgeAudioProcessor()
{
    stopTimer();
    stopUdpReceiver();
    stopLoaderThread();

    uint64_t expected = instanceId;
    primaryInstanceId.compare_exchange_strong(expected, 0);
}

bool SplicerrBridgeAudioProcessor::isPrimaryInstance() const noexcept
{
    const auto cur = primaryInstanceId.load();
    return cur == 0 || cur == instanceId;
}

void SplicerrBridgeAudioProcessor::prepareToPlay(double sampleRate, int samplesPerBlock)
{
    const auto safeRate = (std::isfinite(sampleRate) && sampleRate >= 8000.0 && sampleRate <= 384000.0)
        ? sampleRate
        : 44100.0;
    currentSampleRate.store(safeRate);

    const auto outCap = static_cast<size_t>(juce::jmax(maxBlockFrames, samplesPerBlock * 2));
    if (scratchOutL.size() < outCap)
    {
        scratchOutL.assign(outCap, 0.0f);
        scratchOutR.assign(outCap, 0.0f);
    }

    if (std::abs(stretcherConfiguredRate - safeRate) > 1.0)
    {
        stretcher.presetDefault(2, static_cast<float>(safeRate), true);
        stretcherConfiguredRate = safeRate;
        const auto preRollSize = static_cast<size_t>(juce::jmax(1024, stretcher.seekLength() + 64));
        seekPreRollL.assign(preRollSize, 0.0f);
        seekPreRollR.assign(preRollSize, 0.0f);
        stretcherPrimed = false;

        // If a sample was already loaded at a different sample rate, re-resample on background thread
        std::shared_ptr<const LoadedSample> existing;
        {
            std::lock_guard<std::mutex> lock(sampleMutex);
            existing = loadedSample;
        }
        if (existing != nullptr && std::abs(existing->sampleRate - safeRate) > 1.0 && existing->filePath.isNotEmpty())
        {
            PendingLoadRequest req;
            req.path = existing->filePath;
            req.uuid = existing->uuid;
            req.oneShot = existing->oneShot;
            req.durationMs = existing->durationSeconds * 1000.0;
            req.sourceBpm = existing->sourceBpm;
            req.targetSampleRate = safeRate;
            enqueueSampleLoad(req);
        }
    }

    stretcher.reset();
    stretcher.setTransposeSemitones(static_cast<float>(pitchSemitones.load()));
    lastConfiguredSemitones = pitchSemitones.load();
    stretcherPrimed = false;
    envGain = 0.0f;
    wasAudible = false;
    sendSnapshot(true);
}

void SplicerrBridgeAudioProcessor::releaseResources()
{
    meterPeakL.store(0.0f);
    meterPeakR.store(0.0f);
}

bool SplicerrBridgeAudioProcessor::isBusesLayoutSupported(const BusesLayout& layouts) const
{
    const auto& mainIn = layouts.getMainInputChannelSet();
    const auto& mainOut = layouts.getMainOutputChannelSet();
    const auto outOk = mainOut == juce::AudioChannelSet::mono()
        || mainOut == juce::AudioChannelSet::stereo();
    const auto inOk = mainIn.isDisabled()
        || mainIn == juce::AudioChannelSet::mono()
        || mainIn == juce::AudioChannelSet::stereo();
    return outOk && inOk;
}

void SplicerrBridgeAudioProcessor::startLoaderThread()
{
    {
        std::lock_guard<std::mutex> lock(loaderMutex);
        if (loaderRunning)
            return;
        loaderRunning = true;
    }

    loaderThread = std::thread([this]
    {
        while (true)
        {
            PendingLoadRequest req;
            {
                std::unique_lock<std::mutex> lock(loaderMutex);
                loaderCv.wait(lock, [this] { return ! loaderRunning || hasPendingLoad; });
                if (! loaderRunning)
                    break;
                req = pendingLoad;
                hasPendingLoad = false;
            }

            const juce::File file(req.path);
            if (! file.existsAsFile())
                continue;

            const auto ext = file.getFileExtension().toLowerCase();
            if (ext != ".mp3" && ext != ".wav" && ext != ".aif"
                && ext != ".aiff" && ext != ".flac" && ext != ".ogg")
                continue;

            std::unique_ptr<juce::AudioFormatReader> reader(formatManager.createReaderFor(file));
            if (reader == nullptr || reader->lengthInSamples <= 0 || reader->sampleRate <= 0.0)
                continue;

            const auto srcChannels = juce::jlimit(1, 2, static_cast<int>(reader->numChannels));
            const auto srcFrames = static_cast<int>(juce::jmin<juce::int64>(
                reader->lengthInSamples,
                static_cast<juce::int64>(reader->sampleRate * 300.0))); // safety cap 5 min
            if (srcFrames <= 0)
                continue;

            juce::AudioBuffer<float> rawBuf(srcChannels, srcFrames);
            reader->read(&rawBuf, 0, srcFrames, 0, true, true);

            // Check if a newer load superseded this one before doing resampling
            {
                std::lock_guard<std::mutex> lock(loaderMutex);
                if (! loaderRunning || req.generation != loadGeneration)
                    continue;
            }

            const auto dstRate = (req.targetSampleRate >= 8000.0) ? req.targetSampleRate : 44100.0;
            const auto srcRate = reader->sampleRate;
            const auto ratio = srcRate / dstRate;

            auto sample = std::make_shared<LoadedSample>();
            sample->sampleRate = dstRate;
            sample->oneShot = req.oneShot;
            sample->uuid = req.uuid;
            sample->filePath = req.path;
            sample->sourceBpm = (std::isfinite(req.sourceBpm) && req.sourceBpm > 20.0 && req.sourceBpm < 300.0)
                ? req.sourceBpm
                : 0.0;

            if (std::abs(srcRate - dstRate) < 1.0)
            {
                sample->buffer.setSize(2, srcFrames);
                sample->buffer.copyFrom(0, 0, rawBuf, 0, 0, srcFrames);
                sample->buffer.copyFrom(1, 0, rawBuf, srcChannels > 1 ? 1 : 0, 0, srcFrames);
            }
            else
            {
                const auto dstFrames = juce::jmax(1, static_cast<int>(std::ceil(static_cast<double>(srcFrames) / ratio)));
                sample->buffer.setSize(2, dstFrames);
                juce::LagrangeInterpolator interpL;
                juce::LagrangeInterpolator interpR;
                interpL.reset();
                interpR.reset();
                interpL.process(ratio, rawBuf.getReadPointer(0), sample->buffer.getWritePointer(0), dstFrames);
                interpR.process(ratio, rawBuf.getReadPointer(srcChannels > 1 ? 1 : 0), sample->buffer.getWritePointer(1), dstFrames);
            }

            const auto finalFrames = sample->buffer.getNumSamples();
            sample->durationSeconds = static_cast<double>(finalFrames) / dstRate;

            if (sample->sourceBpm > 0.0)
            {
                const auto durSec = (req.durationMs > 50.0) ? (req.durationMs / 1000.0) : sample->durationSeconds;
                auto beats = durSec * sample->sourceBpm / 60.0;
                // Snap close-to-musical lengths cleanly to 1/4 beat grid so loops stay dead-locked
                const auto snapped = std::round(beats * 4.0) / 4.0;
                if (snapped >= 0.25 && std::abs(snapped - beats) <= 0.12)
                    beats = snapped;
                sample->lengthBeats = juce::jmax(0.25, beats);
            }
            else
            {
                sample->lengthBeats = 0.0;
            }

            {
                std::lock_guard<std::mutex> lock(loaderMutex);
                if (! loaderRunning || req.generation != loadGeneration)
                    continue;
            }

            {
                std::lock_guard<std::mutex> lock(sampleMutex);
                loadedSample = sample;
            }
            sampleRevision.fetch_add(1);
            sampleLoadedFlag.store(true);
            loadedDurationSec.store(sample->durationSeconds);
            samplePosSec.store(0.0);
            sendSnapshot(true);
        }
    });
}

void SplicerrBridgeAudioProcessor::stopLoaderThread()
{
    {
        std::lock_guard<std::mutex> lock(loaderMutex);
        loaderRunning = false;
        hasPendingLoad = false;
    }
    loaderCv.notify_all();
    if (loaderThread.joinable())
        loaderThread.join();
}

void SplicerrBridgeAudioProcessor::enqueueSampleLoad(const PendingLoadRequest& req)
{
    {
        std::lock_guard<std::mutex> lock(loaderMutex);
        pendingLoad = req;
        pendingLoad.generation = ++loadGeneration;
        hasPendingLoad = true;
    }
    loaderCv.notify_one();
}

void SplicerrBridgeAudioProcessor::startUdpReceiver()
{
    if (udpRunning.load())
        return;

    if (! recvSocket.bindToPort(0, "127.0.0.1"))
        return;

    controlUdpPort.store(recvSocket.getBoundPort());
    udpRunning.store(true);
    udpThread = std::thread([this]
    {
        std::vector<char> packet(65536);
        while (udpRunning.load())
        {
            if (recvSocket.waitUntilReady(true, 100) <= 0)
                continue;

            const auto bytesRead = recvSocket.read(packet.data(), static_cast<int>(packet.size()), false);
            if (bytesRead < 4)
                continue;

            if (std::memcmp(packet.data(), "SPSM", 4) == 0)
            {
                lastAppMessageMs.store(static_cast<int64_t>(juce::Time::getMillisecondCounter()));
                handleSamplePacket(packet.data() + 4, bytesRead - 4);
            }
            else if (std::memcmp(packet.data(), "SPCT", 4) == 0)
            {
                lastAppMessageMs.store(static_cast<int64_t>(juce::Time::getMillisecondCounter()));
                handleControlPacket(packet.data() + 4, bytesRead - 4);
            }
        }
    });
}

void SplicerrBridgeAudioProcessor::stopUdpReceiver()
{
    udpRunning.store(false);
    recvSocket.shutdown();
    if (udpThread.joinable())
        udpThread.join();
}

void SplicerrBridgeAudioProcessor::handleSamplePacket(const char* data, int bytes)
{
    const auto parsed = juce::JSON::parse(juce::String::fromUTF8(data, bytes));
    const auto* obj = parsed.getDynamicObject();
    if (obj == nullptr || obj->getProperty("source").toString() != "splicerr-app")
        return;

    const auto path = obj->getProperty("path").toString();
    const auto uuid = obj->getProperty("uuid").toString();
    const auto oneShot = static_cast<bool>(obj->getProperty("oneShot"));
    const auto durationMs = static_cast<double>(obj->getProperty("durationMs"));
    const auto sourceBpm = static_cast<double>(obj->getProperty("sourceBpm"));

    if (obj->hasProperty("tempoSyncEnabled"))
        tempoSyncEnabled.store(static_cast<bool>(obj->getProperty("tempoSyncEnabled")));
    if (obj->hasProperty("tempoMultiplier"))
    {
        const auto m = static_cast<double>(obj->getProperty("tempoMultiplier"));
        if (std::isfinite(m) && m >= 0.25 && m <= 4.0)
            tempoMultiplier.store(m);
    }
    if (obj->hasProperty("semitones"))
        pitchSemitones.store(juce::jlimit(-12, 12, static_cast<int>(obj->getProperty("semitones"))));
    if (obj->hasProperty("oneShotRepeatEnabled"))
        oneShotRepeatEnabled.store(static_cast<bool>(obj->getProperty("oneShotRepeatEnabled")));
    if (obj->hasProperty("oneShotRepeatBeats"))
    {
        const auto r = static_cast<double>(obj->getProperty("oneShotRepeatBeats"));
        if (std::isfinite(r) && r >= 0.25 && r <= 32.0)
            oneShotRepeatBeats.store(r);
    }
    if (obj->hasProperty("auditionPlaying"))
    {
        const auto play = static_cast<bool>(obj->getProperty("auditionPlaying"));
        if (play)
        {
            userPaused.store(false);
            if (! hostPlaying.load())
                freeRunPlaying.store(true);
            auditionStartSeq.fetch_add(1);
        }
        else
        {
            freeRunPlaying.store(false);
            if (obj->hasProperty("userPaused"))
                userPaused.store(static_cast<bool>(obj->getProperty("userPaused")));
            else
                userPaused.store(false);
        }
    }

    {
        std::lock_guard<std::mutex> lock(metaMutex);
        if (obj->hasProperty("title"))
            metaTitle = obj->getProperty("title").toString();
        if (obj->hasProperty("artist"))
            metaArtist = obj->getProperty("artist").toString();
        if (obj->hasProperty("pack"))
            metaPack = obj->getProperty("pack").toString();
        if (obj->hasProperty("keyLabel"))
            metaKeyLabel = obj->getProperty("keyLabel").toString();
        if (obj->hasProperty("transposeLabel"))
            metaTransposeLabel = obj->getProperty("transposeLabel").toString();
        metaSourceBpm = sourceBpm;
        metaOneShot = oneShot;
    }

    // Short-circuit if the exact same sample path+uuid is already loaded!
    bool sameAlreadyLoaded = false;
    {
        std::lock_guard<std::mutex> lock(sampleMutex);
        if (loadedSample != nullptr && loadedSample->uuid == uuid && loadedSample->filePath == path)
            sameAlreadyLoaded = true;
    }
    if (sameAlreadyLoaded)
    {
        sendSnapshot(true);
        return;
    }

    PendingLoadRequest req;
    req.path = path;
    req.uuid = uuid;
    req.oneShot = oneShot;
    req.durationMs = durationMs;
    req.sourceBpm = sourceBpm;
    req.targetSampleRate = currentSampleRate.load();
    enqueueSampleLoad(req);
}

void SplicerrBridgeAudioProcessor::handleControlPacket(const char* data, int bytes)
{
    const auto parsed = juce::JSON::parse(juce::String::fromUTF8(data, bytes));
    const auto* obj = parsed.getDynamicObject();
    if (obj == nullptr || obj->getProperty("source").toString() != "splicerr-app")
        return;

    if (obj->hasProperty("bridgeActive"))
    {
        const auto active = static_cast<bool>(obj->getProperty("bridgeActive"));
        bridgeActive.store(active);
        if (! active)
            freeRunPlaying.store(false);
    }

    if (obj->hasProperty("auditionPlaying"))
    {
        const auto nextPlay = static_cast<bool>(obj->getProperty("auditionPlaying"));
        if (nextPlay)
        {
            const auto wasPlaying = effectivePlayingFlag.load();
            userPaused.store(false);
            if (! hostPlaying.load())
                freeRunPlaying.store(true);
            if (! wasPlaying)
                auditionStartSeq.fetch_add(1);
        }
        else
        {
            freeRunPlaying.store(false);
            const auto explicitPause = ! obj->hasProperty("userPaused")
                || static_cast<bool>(obj->getProperty("userPaused"));
            if (explicitPause)
                userPaused.store(true);
        }
    }
    if (obj->hasProperty("retrigger") && static_cast<bool>(obj->getProperty("retrigger")))
    {
        userPaused.store(false);
        if (! hostPlaying.load())
            freeRunPlaying.store(true);
        auditionStartSeq.fetch_add(1);
    }

    if (obj->hasProperty("tempoSyncEnabled"))
        tempoSyncEnabled.store(static_cast<bool>(obj->getProperty("tempoSyncEnabled")));

    if (obj->hasProperty("tempoMultiplier"))
    {
        const auto m = static_cast<double>(obj->getProperty("tempoMultiplier"));
        if (std::isfinite(m) && m >= 0.25 && m <= 4.0)
            tempoMultiplier.store(m);
    }

    if (obj->hasProperty("semitones"))
        pitchSemitones.store(juce::jlimit(-12, 12, static_cast<int>(obj->getProperty("semitones"))));

    if (obj->hasProperty("oneShotRepeatEnabled"))
        oneShotRepeatEnabled.store(static_cast<bool>(obj->getProperty("oneShotRepeatEnabled")));

    if (obj->hasProperty("oneShotRepeatBeats"))
    {
        const auto r = static_cast<double>(obj->getProperty("oneShotRepeatBeats"));
        if (std::isfinite(r) && r >= 0.25 && r <= 32.0)
            oneShotRepeatBeats.store(r);
    }

    if (obj->hasProperty("seekRatio"))
    {
        const auto ratio = static_cast<double>(obj->getProperty("seekRatio"));
        if (std::isfinite(ratio))
        {
            userPaused.store(false);
            if (! hostPlaying.load())
                freeRunPlaying.store(true);
            seekRequestRatio.store(juce::jlimit(0.0, 0.999, ratio));
            seekRequestSeq.fetch_add(1);
        }
    }

    if (obj->hasProperty("transposeLabel"))
    {
        std::lock_guard<std::mutex> lock(metaMutex);
        metaTransposeLabel = obj->getProperty("transposeLabel").toString();
    }
}

void SplicerrBridgeAudioProcessor::updateTransportFromHost()
{
    if (auto* playHead = getPlayHead())
    {
        if (auto pos = playHead->getPosition())
        {
            const auto playing = pos->getIsPlaying();
            hostPlaying.store(playing);

            const auto bpm = optionalOrZero(pos->getBpm());
            if (std::isfinite(bpm) && bpm > 10.0 && bpm < 999.0)
                hostBpm.store(bpm);

            hostPpqPosition.store(optionalOrZero(pos->getPpqPosition()));
            hostTimeInSeconds.store(optionalOrZero(pos->getTimeInSeconds()));
            hostLooping.store(pos->getIsLooping());

            if (auto sig = pos->getTimeSignature())
            {
                if (sig->numerator > 0 && sig->denominator > 0)
                {
                    hostTimeSigNum.store(sig->numerator);
                    hostTimeSigDen.store(sig->denominator);
                }
            }
            if (auto lp = pos->getLoopPoints())
            {
                hostLoopStartPpq.store(lp->ppqStart);
                hostLoopEndPpq.store(lp->ppqEnd);
            }
        }
    }
}

void SplicerrBridgeAudioProcessor::fillLoopInput(const LoadedSample& sample,
                                                double startFrame,
                                                int count,
                                                float* inL,
                                                float* inR)
{
    const auto n = sample.buffer.getNumSamples();
    const auto* srcL = sample.buffer.getReadPointer(0);
    const auto* srcR = sample.buffer.getReadPointer(1);
    for (int i = 0; i < count; ++i)
    {
        const auto idx = static_cast<int>(positiveModulo(startFrame + static_cast<double>(i), static_cast<double>(n)));
        inL[i] = srcL[idx];
        inR[i] = srcR[idx];
    }
}

void SplicerrBridgeAudioProcessor::fillOneShotInput(const LoadedSample& sample,
                                                   double startFrame,
                                                   int count,
                                                   float* inL,
                                                   float* inR)
{
    const auto n = sample.buffer.getNumSamples();
    const auto* srcL = sample.buffer.getReadPointer(0);
    const auto* srcR = sample.buffer.getReadPointer(1);
    for (int i = 0; i < count; ++i)
    {
        const auto pos = startFrame + static_cast<double>(i);
        if (pos >= 0.0 && pos < static_cast<double>(n))
        {
            const auto idx = static_cast<int>(pos);
            inL[i] = srcL[idx];
            inR[i] = srcR[idx];
        }
        else
        {
            inL[i] = 0.0f;
            inR[i] = 0.0f;
        }
    }
}

void SplicerrBridgeAudioProcessor::seekStretcherToLoopFrame(const LoadedSample& sample,
                                                           double framePos,
                                                           double stretchRate)
{
    const auto preLen = juce::jmin(static_cast<int>(seekPreRollL.size()), stretcher.seekLength());
    const auto start = framePos - static_cast<double>(preLen);
    fillLoopInput(sample, start, preLen, seekPreRollL.data(), seekPreRollR.data());
    float* prePtrs[2] = { seekPreRollL.data(), seekPreRollR.data() };
    stretcher.seek(prePtrs, preLen, stretchRate);
    stretcherPrimed = true;
}

void SplicerrBridgeAudioProcessor::renderSampleStereo(float* outL, float* outR, int numFrames)
{
    std::fill_n(outL, numFrames, 0.0f);
    std::fill_n(outR, numFrames, 0.0f);

    if (! isPrimaryInstance())
        return;

    const auto dawPlaying = hostPlaying.load();

    // Detect DAW transport Start/Stop edges cleanly right inside C++ (0ms latency, ZERO JS round-trip!)
    if (dawPlaying && ! prevHostPlaying)
    {
        freeRunPlaying.store(false);
        transportPlaySeq.fetch_add(1);
        stretcherPrimed = false;
        lastOneShotStep = std::numeric_limits<int64_t>::min();
        lastOneShotTriggerPpq = -std::numeric_limits<double>::infinity();
        lastRenderedPpq = std::numeric_limits<double>::quiet_NaN();
        envGain = 0.0f;
    }
    else if (! dawPlaying && prevHostPlaying)
    {
        // Stopping DAW immediately stops audio, while keeping userPaused=false so
        // pressing Play in DAW again ALWAYS resumes instantaneously on sample 0!
        freeRunPlaying.store(false);
        oneShotPlaying = false;
        transportStopSeq.fetch_add(1);
    }
    prevHostPlaying = dawPlaying;

    std::shared_ptr<const LoadedSample> sample;
    uint64_t rev = 0;
    {
        std::unique_lock<std::mutex> lock(sampleMutex, std::try_to_lock);
        if (! lock.owns_lock() || loadedSample == nullptr)
        {
            effectivePlayingFlag.store(false);
            sampleActiveFlag.store(false);
            return;
        }
        sample = loadedSample;
        rev = sampleRevision.load();
    }

    const auto totalFrames = sample->buffer.getNumSamples();
    if (totalFrames <= 0)
    {
        effectivePlayingFlag.store(false);
        return;
    }

    const bool shouldPlay = bridgeActive.load()
        && ! userPaused.load()
        && (dawPlaying || freeRunPlaying.load());

    // Handle new sample arrival (reset beat offset & phase cleanly)
    if (renderedRevision != rev)
    {
        renderedRevision = rev;
        beatOffsetBeats = 0.0;
        loopReadFrame = 0.0;
        fractionalInputCarry = 0.0;
        oneShotReadFrame = 0.0;
        oneShotPlaying = sample->oneShot && shouldPlay;
        lastOneShotStep = std::numeric_limits<int64_t>::min();
        lastOneShotTriggerPpq = -std::numeric_limits<double>::infinity();
        lastRenderedPpq = std::numeric_limits<double>::quiet_NaN();
        stretcher.reset();
        stretcherPrimed = false;
        envGain = 0.0f; // smooth 5ms fade-in on new sample
    }

    // Handle explicit Play / Retrigger from Desktop (works both when DAW is stopped OR playing!)
    const auto curAudSeq = auditionStartSeq.load();
    if (curAudSeq != handledAuditionSeq)
    {
        handledAuditionSeq = curAudSeq;
        if (sample->oneShot)
        {
            oneShotPlaying = true;
            oneShotReadFrame = 0.0;
            stretcher.reset();
            stretcherPrimed = false;
        }
        else if (! dawPlaying)
        {
            loopReadFrame = 0.0;
            fractionalInputCarry = 0.0;
            stretcher.reset();
            stretcherPrimed = false;
        }
        envGain = 0.0f;
    }

    // Handle live waveform / progress bar seek (beat-locked when DAW plays, free-run when stopped!)
    const auto curSeekSeq = seekRequestSeq.load();
    if (curSeekSeq != handledSeekSeq)
    {
        handledSeekSeq = curSeekSeq;
        const auto ratio = juce::jlimit(0.0, 0.999, seekRequestRatio.load());
        if (! sample->oneShot)
        {
            if (dawPlaying && tempoSyncEnabled.load() && sample->lengthBeats > 0.0)
            {
                const auto desiredBeat = std::round(ratio * sample->lengthBeats);
                const auto curGrid = positiveModulo(hostPpqPosition.load(), sample->lengthBeats);
                auto nextOffset = desiredBeat - curGrid;
                while (nextOffset < -sample->lengthBeats)
                    nextOffset += sample->lengthBeats;
                while (nextOffset > sample->lengthBeats)
                    nextOffset -= sample->lengthBeats;
                beatOffsetBeats = nextOffset;
                stretcherPrimed = false;
                envGain = 0.0f;
            }
            else
            {
                loopReadFrame = ratio * static_cast<double>(totalFrames);
                fractionalInputCarry = 0.0;
                stretcherPrimed = false;
                envGain = 0.0f;
            }
        }
        else
        {
            oneShotReadFrame = ratio * static_cast<double>(totalFrames);
            oneShotPlaying = true;
            stretcher.reset();
            stretcherPrimed = false;
            envGain = 0.0f;
        }
    }

    if (! shouldPlay)
    {
        wasAudible = false;
        effectivePlayingFlag.store(false);
        sampleActiveFlag.store(false);
        envGain = 0.0f;
        return;
    }
    effectivePlayingFlag.store(true);

    // Live pitch update (< 1ms!)
    const auto semis = pitchSemitones.load();
    if (semis != lastConfiguredSemitones)
    {
        stretcher.setTransposeSemitones(static_cast<float>(semis));
        lastConfiguredSemitones = semis;
    }

    const auto hostRate = currentSampleRate.load();
    const auto dawBpm = hostBpm.load();
    const auto mult = juce::jlimit(0.25, 4.0, tempoMultiplier.load());
    const auto syncOn = tempoSyncEnabled.load();
    const auto ppqStart = hostPpqPosition.load();

    // Compute exact time-stretch rate (source samples consumed per 1 output sample)
    double stretchRate = 1.0;
    if (sample->oneShot)
    {
        stretchRate = 1.0;
    }
    else if (syncOn && sample->sourceBpm > 0.0 && dawBpm > 0.0)
    {
        stretchRate = juce::jlimit(0.25, 4.0, (dawBpm / sample->sourceBpm) * mult);
    }
    else
    {
        stretchRate = mult;
    }

    const bool needsDsp = (std::abs(stretchRate - 1.0) > 0.0005) || (semis != 0);

    if (sample->oneShot)
    {
        const auto repeatOn = oneShotRepeatEnabled.load();
        const auto repeatBeats = juce::jlimit(0.25, 32.0, oneShotRepeatBeats.load());

        // When DAW is playing AND Repeat is enabled: lock trigger grid to DAW beat grid!
        if (dawPlaying && repeatOn && dawBpm > 0.0)
        {
            const auto beatStep = (dawBpm / 60.0) / hostRate;
            const auto blockBeats = static_cast<double>(numFrames) * beatStep;

            if (std::isfinite(lastRenderedPpq) && ppqStart < lastRenderedPpq - beatStep * 2.0)
            {
                lastOneShotStep = std::numeric_limits<int64_t>::min();
                lastOneShotTriggerPpq = -std::numeric_limits<double>::infinity();
            }

            const auto stepStart = static_cast<int64_t>(std::floor(ppqStart / repeatBeats));
            const auto stepEnd = static_cast<int64_t>(std::floor((ppqStart + blockBeats) / repeatBeats));
            const auto posInStep = positiveModulo(ppqStart, repeatBeats);
            const auto nearGrid = (posInStep <= juce::jmax(beatStep * 2.5, 0.002)) || (stepEnd != stepStart);
            const auto targetStep = (stepEnd != stepStart) ? stepEnd : stepStart;

            if (nearGrid && targetStep != lastOneShotStep)
            {
                oneShotPlaying = true;
                oneShotReadFrame = 0.0;
                lastOneShotStep = targetStep;
                lastOneShotTriggerPpq = ppqStart;
                if (needsDsp)
                {
                    stretcher.reset();
                    stretcherPrimed = false;
                }
                envGain = 0.0f;
            }
            lastRenderedPpq = ppqStart + blockBeats;
        }

        if (! oneShotPlaying)
        {
            sampleActiveFlag.store(false);
            samplePosSec.store(0.0);
            return;
        }

        if (oneShotReadFrame >= static_cast<double>(totalFrames))
        {
            oneShotPlaying = false;
            oneShotReadFrame = 0.0;
            sampleActiveFlag.store(false);
            samplePosSec.store(0.0);
            if (! dawPlaying || ! repeatOn)
            {
                freeRunPlaying.store(false);
                effectivePlayingFlag.store(false);
            }
            return;
        }

        if (! needsDsp)
        {
            const auto* srcL = sample->buffer.getReadPointer(0);
            const auto* srcR = sample->buffer.getReadPointer(1);
            for (int i = 0; i < numFrames; ++i)
            {
                outL[i] = readLinear(srcL, totalFrames, oneShotReadFrame, false);
                outR[i] = readLinear(srcR, totalFrames, oneShotReadFrame, false);
                oneShotReadFrame += 1.0;
            }
        }
        else
        {
            const int inCount = juce::jlimit(1, maxStretchInFrames, numFrames);
            fillOneShotInput(*sample, oneShotReadFrame, inCount, scratchInL.data(), scratchInR.data());
            float* inPtrs[2] = { scratchInL.data(), scratchInR.data() };
            float* outPtrs[2] = { outL, outR };
            stretcher.process(inPtrs, inCount, outPtrs, numFrames);
            oneShotReadFrame += static_cast<double>(inCount);
        }

        samplePosSec.store(juce::jlimit(0.0, sample->durationSeconds, oneShotReadFrame / hostRate));
        sampleActiveFlag.store(true);
    }
    else
    {
        // LOOP / LONG SAMPLE PLAYBACK
        const auto effectiveLengthBeats = (syncOn && sample->lengthBeats > 0.0)
            ? (sample->lengthBeats / mult)
            : 0.0;

        double phaseAdjustedRate = stretchRate;

        if (dawPlaying && syncOn && effectiveLengthBeats > 0.0 && dawBpm > 0.0)
        {
            const auto framesPerBeat = static_cast<double>(totalFrames) / effectiveLengthBeats;
            const auto gridBeat = positiveModulo(ppqStart + beatOffsetBeats, effectiveLengthBeats);
            const auto latencyFrames = needsDsp
                ? (static_cast<double>(stretcher.inputLatency()) + static_cast<double>(stretcher.outputLatency()) * stretchRate)
                : 0.0;
            const auto targetFrame = positiveModulo(gridBeat * framesPerBeat + latencyFrames, static_cast<double>(totalFrames));

            const auto beatStep = (dawBpm / 60.0) / hostRate;
            const auto jumpedHost = ! std::isfinite(lastRenderedPpq)
                || std::abs(ppqStart - lastRenderedPpq) > juce::jmax(beatStep * 4.0, 0.05);
            const auto frameDrift = circularBeatDiff(targetFrame, loopReadFrame, static_cast<double>(totalFrames));
            const auto beatDrift = frameDrift / juce::jmax(1.0, framesPerBeat);

            if (! wasAudible || jumpedHost || ! stretcherPrimed || std::abs(beatDrift) > 0.18)
            {
                loopReadFrame = targetFrame;
                fractionalInputCarry = 0.0;
                if (needsDsp)
                    seekStretcherToLoopFrame(*sample, loopReadFrame, stretchRate);
                else
                    stretcherPrimed = true;
                if (jumpedHost || std::abs(beatDrift) > 0.18)
                    envGain = 0.0f;
            }
            else if (std::abs(beatDrift) > 0.002)
            {
                // Smooth gentle PLL pull so audio stays dead-locked to DAW beat grid with zero clicks!
                const auto corr = juce::jlimit(-0.004, 0.004, beatDrift * 0.04);
                phaseAdjustedRate = juce::jlimit(0.25, 4.0, stretchRate * (1.0 + corr));
            }
            lastRenderedPpq = ppqStart + static_cast<double>(numFrames) * beatStep;
        }
        else
        {
            // Free-run auditioning through DAW track FX when DAW is stopped OR sync is OFF!
            if (needsDsp && ! stretcherPrimed)
                seekStretcherToLoopFrame(*sample, loopReadFrame, stretchRate);
            lastRenderedPpq = std::numeric_limits<double>::quiet_NaN();
        }

        if (! needsDsp)
        {
            const auto* srcL = sample->buffer.getReadPointer(0);
            const auto* srcR = sample->buffer.getReadPointer(1);
            for (int i = 0; i < numFrames; ++i)
            {
                outL[i] = readLinear(srcL, totalFrames, loopReadFrame, true);
                outR[i] = readLinear(srcR, totalFrames, loopReadFrame, true);
                loopReadFrame = positiveModulo(loopReadFrame + phaseAdjustedRate, static_cast<double>(totalFrames));
            }
        }
        else
        {
            const auto exactIn = static_cast<double>(numFrames) * phaseAdjustedRate + fractionalInputCarry;
            const int inCount = juce::jlimit(1, maxStretchInFrames, static_cast<int>(std::floor(exactIn)));
            fractionalInputCarry = exactIn - static_cast<double>(inCount);

            fillLoopInput(*sample, loopReadFrame, inCount, scratchInL.data(), scratchInR.data());
            float* inPtrs[2] = { scratchInL.data(), scratchInR.data() };
            float* outPtrs[2] = { outL, outR };
            stretcher.process(inPtrs, inCount, outPtrs, numFrames);

            loopReadFrame = positiveModulo(loopReadFrame + static_cast<double>(inCount), static_cast<double>(totalFrames));
        }

        const auto displayLatency = needsDsp
            ? (static_cast<double>(stretcher.inputLatency()) + static_cast<double>(stretcher.outputLatency()) * stretchRate)
            : 0.0;
        const auto displayFrame = positiveModulo(loopReadFrame - displayLatency, static_cast<double>(totalFrames));
        samplePosSec.store(displayFrame / hostRate);
        sampleActiveFlag.store(true);
    }

    // 5ms click-free fade-in ramp whenever playback starts/seeks/switches
    const float rampStep = 1.0f / juce::jmax(1.0f, static_cast<float>(hostRate * 0.005));
    for (int i = 0; i < numFrames; ++i)
    {
        if (envGain < 1.0f)
            envGain = juce::jmin(1.0f, envGain + rampStep);
        outL[i] *= envGain;
        outR[i] *= envGain;
    }

    wasAudible = true;
}

void SplicerrBridgeAudioProcessor::updateOutputMeters(const float* outL, const float* outR, int numFrames)
{
    float pkL = 0.0f;
    float pkR = 0.0f;
    for (int i = 0; i < numFrames; ++i)
    {
        pkL = juce::jmax(pkL, std::abs(outL[i]));
        pkR = juce::jmax(pkR, std::abs(outR[i]));
    }
    const auto prevL = meterPeakL.load() * 0.86f;
    const auto prevR = meterPeakR.load() * 0.86f;
    meterPeakL.store(juce::jmin(1.25f, juce::jmax(pkL, prevL)));
    meterPeakR.store(juce::jmin(1.25f, juce::jmax(pkR, prevR)));
}

template <typename FloatType>
void SplicerrBridgeAudioProcessor::processInternal(juce::AudioBuffer<FloatType>& buffer)
{
    juce::ScopedNoDenormals noDenormals;
    updateTransportFromHost();

    const auto inCh = getTotalNumInputChannels();
    const auto outCh = getTotalNumOutputChannels();
    const auto numFrames = buffer.getNumSamples();

    if (inCh == 0)
        buffer.clear();
    else
        for (int ch = inCh; ch < outCh; ++ch)
            buffer.clear(ch, 0, numFrames);

    if (outCh <= 0 || numFrames <= 0)
        return;

    int processed = 0;
    while (processed < numFrames)
    {
        const int chunk = juce::jmin(numFrames - processed, static_cast<int>(scratchOutL.size()));
        renderSampleStereo(scratchOutL.data(), scratchOutR.data(), chunk);
        updateOutputMeters(scratchOutL.data(), scratchOutR.data(), chunk);

        auto* dst0 = buffer.getWritePointer(0) + processed;
        if (outCh == 1)
        {
            for (int i = 0; i < chunk; ++i)
                dst0[i] += static_cast<FloatType>((scratchOutL[static_cast<size_t>(i)] + scratchOutR[static_cast<size_t>(i)]) * 0.5f);
        }
        else
        {
            auto* dst1 = buffer.getWritePointer(1) + processed;
            for (int i = 0; i < chunk; ++i)
            {
                dst0[i] += static_cast<FloatType>(scratchOutL[static_cast<size_t>(i)]);
                dst1[i] += static_cast<FloatType>(scratchOutR[static_cast<size_t>(i)]);
            }
        }
        processed += chunk;
    }
}

void SplicerrBridgeAudioProcessor::processBlock(juce::AudioBuffer<float>& buffer, juce::MidiBuffer&)
{
    processInternal(buffer);
}

void SplicerrBridgeAudioProcessor::processBlock(juce::AudioBuffer<double>& buffer, juce::MidiBuffer&)
{
    processInternal(buffer);
}

juce::AudioProcessorEditor* SplicerrBridgeAudioProcessor::createEditor()
{
    return new SplicerrBridgeAudioProcessorEditor(*this);
}

bool SplicerrBridgeAudioProcessor::hasEditor() const { return true; }
const juce::String SplicerrBridgeAudioProcessor::getName() const { return JucePlugin_Name; }
bool SplicerrBridgeAudioProcessor::acceptsMidi() const { return true; }
bool SplicerrBridgeAudioProcessor::producesMidi() const { return false; }
bool SplicerrBridgeAudioProcessor::isMidiEffect() const { return false; }
double SplicerrBridgeAudioProcessor::getTailLengthSeconds() const { return 0.0; }
int SplicerrBridgeAudioProcessor::getNumPrograms() { return 1; }
int SplicerrBridgeAudioProcessor::getCurrentProgram() { return 0; }
void SplicerrBridgeAudioProcessor::setCurrentProgram(int) {}
const juce::String SplicerrBridgeAudioProcessor::getProgramName(int) { return {}; }
void SplicerrBridgeAudioProcessor::changeProgramName(int, const juce::String&) {}

void SplicerrBridgeAudioProcessor::getStateInformation(juce::MemoryBlock& destData)
{
    juce::XmlElement xml("SplicerrBridgeState");
    xml.setAttribute("bridgeActive", bridgeActive.load());
    copyXmlToBinary(xml, destData);
}

void SplicerrBridgeAudioProcessor::setStateInformation(const void* data, int sizeInBytes)
{
    if (auto xml = getXmlFromBinary(data, sizeInBytes))
    {
        if (xml->hasTagName("SplicerrBridgeState"))
            bridgeActive.store(xml->getBoolAttribute("bridgeActive", true));
    }
}

SplicerrBridgeAudioProcessor::UiSnapshot SplicerrBridgeAudioProcessor::getUiSnapshot() const
{
    UiSnapshot s;
    const auto lastApp = lastAppMessageMs.load();
    const auto now = static_cast<int64_t>(juce::Time::getMillisecondCounter());
    s.appConnected = lastApp > 0 && (now - lastApp) < 5000;
    s.bridgeActive = bridgeActive.load();
    s.isPrimary = isPrimaryInstance();
    s.hostPlaying = hostPlaying.load();
    s.auditionPlaying = effectivePlayingFlag.load();
    s.sampleLoaded = sampleLoadedFlag.load();
    s.tempoSyncEnabled = tempoSyncEnabled.load();
    s.oneShotRepeatEnabled = oneShotRepeatEnabled.load();
    s.hostBpm = hostBpm.load();
    s.tempoMultiplier = tempoMultiplier.load();
    s.oneShotRepeatBeats = oneShotRepeatBeats.load();
    s.semitones = pitchSemitones.load();
    s.timeSigNum = hostTimeSigNum.load();
    s.timeSigDen = hostTimeSigDen.load();
    s.meterLeft = meterPeakL.load();
    s.meterRight = meterPeakR.load();
    s.hostName = hostDescription;

    {
        std::lock_guard<std::mutex> lock(metaMutex);
        s.title = metaTitle;
        s.artist = metaArtist;
        s.pack = metaPack;
        s.keyLabel = metaKeyLabel;
        s.transposeLabel = metaTransposeLabel;
        s.sourceBpm = metaSourceBpm;
        s.oneShot = metaOneShot;
    }
    return s;
}

void SplicerrBridgeAudioProcessor::requestOpenMainApp()
{
    openAppSeq.fetch_add(1);
    sendSnapshot(true);
}

void SplicerrBridgeAudioProcessor::timerCallback()
{
    if (! effectivePlayingFlag.load())
    {
        meterPeakL.store(meterPeakL.load() * 0.78f);
        meterPeakR.store(meterPeakR.load() * 0.78f);
    }
    sendSnapshot(false);
}

void SplicerrBridgeAudioProcessor::sendSnapshot(bool force)
{
    if (! isPrimaryInstance())
        return;

    const auto playing = hostPlaying.load();
    const auto effPlaying = effectivePlayingFlag.load();
    const auto active = bridgeActive.load();
    const auto bpm = hostBpm.load();
    const auto ppq = hostPpqPosition.load();
    const auto num = hostTimeSigNum.load();
    const auto den = hostTimeSigDen.load();
    const auto posSec = samplePosSec.load();
    const auto sampActive = sampleActiveFlag.load();
    const auto pSeq = transportPlaySeq.load();
    const auto sSeq = transportStopSeq.load();
    const auto oSeq = openAppSeq.load();
    const auto now = static_cast<int64_t>(juce::Time::getMillisecondCounter());
    const auto wallMs = juce::Time::getCurrentTime().toMilliseconds();

    const bool changed = playing != lastSentPlaying
        || effPlaying != lastSentEffectivePlaying
        || active != lastSentBridgeActive
        || std::abs(bpm - lastSentBpm) > 0.001
        || std::abs(ppq - lastSentPpq) > 0.01
        || std::abs(posSec - lastSentPosSec) > 0.01
        || sampActive != lastSentActive
        || num != lastSentNum
        || den != lastSentDen
        || pSeq != lastSentPlaySeq
        || sSeq != lastSentStopSeq
        || oSeq != lastSentOpenAppSeq;

    const bool needsKeepAlive = (now - lastPacketSentMs.load()) >= keepAliveMs;
    if (! force && ! changed && ! needsKeepAlive)
        return;

    const juce::String payload = "{"
        "\"source\":\"splicerr-bridge\","
        "\"version\":3,"
        "\"instanceId\":" + juce::String(static_cast<juce::int64>(instanceId)) + ","
        "\"hostName\":\"" + jsonEscape(hostDescription) + "\","
        "\"audioPort\":" + juce::String(controlUdpPort.load()) + ","
        "\"bridgeActive\":" + jsonBool(active) + ","
        "\"playing\":" + jsonBool(playing) + ","
        "\"effectivePlaying\":" + jsonBool(effPlaying) + ","
        "\"userPaused\":" + jsonBool(userPaused.load()) + ","
        "\"bpm\":" + juce::String(bpm, 4) + ","
        "\"ppqPosition\":" + juce::String(ppq, 6) + ","
        "\"timeSignatureNumerator\":" + juce::String(num) + ","
        "\"timeSignatureDenominator\":" + juce::String(den) + ","
        "\"packetSentAtMs\":" + juce::String(wallMs) + ","
        "\"loadedSampleDurationSeconds\":" + juce::String(loadedDurationSec.load(), 6) + ","
        "\"samplePositionSeconds\":" + juce::String(posSec, 6) + ","
        "\"sampleActive\":" + jsonBool(sampActive) + ","
        "\"transportPlaySeq\":" + juce::String(static_cast<juce::int64>(pSeq)) + ","
        "\"transportStopSeq\":" + juce::String(static_cast<juce::int64>(sSeq)) + ","
        "\"openAppSeq\":" + juce::String(static_cast<juce::int64>(oSeq)) +
    "}";

    sendSocket.write("127.0.0.1", udpPort, payload.toRawUTF8(), static_cast<int>(payload.getNumBytesAsUTF8()));

    lastSentPlaying = playing;
    lastSentEffectivePlaying = effPlaying;
    lastSentBridgeActive = active;
    lastSentBpm = bpm;
    lastSentPpq = ppq;
    lastSentPosSec = posSec;
    lastSentActive = sampActive;
    lastSentNum = num;
    lastSentDen = den;
    lastSentPlaySeq = pSeq;
    lastSentStopSeq = sSeq;
    lastSentOpenAppSeq = oSeq;
    lastPacketSentMs.store(now);
}

juce::AudioProcessor* JUCE_CALLTYPE createPluginFilter()
{
    return new SplicerrBridgeAudioProcessor();
}
