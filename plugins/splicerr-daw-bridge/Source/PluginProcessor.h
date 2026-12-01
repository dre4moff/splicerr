#pragma once

#include <juce_audio_formats/juce_audio_formats.h>
#include <juce_audio_processors/juce_audio_processors.h>
#include <juce_gui_basics/juce_gui_basics.h>

#include "signalsmith-stretch/signalsmith-stretch.h"

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

class SplicerrBridgeAudioProcessor : public juce::AudioProcessor,
                                    private juce::Timer
{
public:
    SplicerrBridgeAudioProcessor();
    ~SplicerrBridgeAudioProcessor() override;

    void prepareToPlay(double sampleRate, int samplesPerBlock) override;
    void releaseResources() override;
    bool isBusesLayoutSupported(const BusesLayout& layouts) const override;

    void processBlock(juce::AudioBuffer<float>&, juce::MidiBuffer&) override;
    void processBlock(juce::AudioBuffer<double>&, juce::MidiBuffer&) override;

    juce::AudioProcessorEditor* createEditor() override;
    bool hasEditor() const override;

    const juce::String getName() const override;
    bool acceptsMidi() const override;
    bool producesMidi() const override;
    bool isMidiEffect() const override;
    double getTailLengthSeconds() const override;

    int getNumPrograms() override;
    int getCurrentProgram() override;
    void setCurrentProgram(int index) override;
    const juce::String getProgramName(int index) override;
    void changeProgramName(int index, const juce::String& newName) override;

    void getStateInformation(juce::MemoryBlock& destData) override;
    void setStateInformation(const void* data, int sizeInBytes) override;

    struct UiSnapshot
    {
        bool appConnected = false;
        bool bridgeActive = true;
        bool isPrimary = true;
        bool hostPlaying = false;
        bool auditionPlaying = false;
        bool sampleLoaded = false;
        bool oneShot = false;
        bool tempoSyncEnabled = true;
        bool oneShotRepeatEnabled = true;
        double hostBpm = 0.0;
        double sourceBpm = 0.0;
        double tempoMultiplier = 1.0;
        double oneShotRepeatBeats = 4.0;
        int semitones = 0;
        int timeSigNum = 4;
        int timeSigDen = 4;
        float meterLeft = 0.0f;
        float meterRight = 0.0f;
        juce::String hostName;
        juce::String title;
        juce::String artist;
        juce::String pack;
        juce::String keyLabel;
        juce::String transposeLabel;
    };

    UiSnapshot getUiSnapshot() const;
    void requestOpenMainApp();

private:
    struct LoadedSample
    {
        juce::AudioBuffer<float> buffer; // Always stereo (2 ch), resampled to hostSampleRate
        double sampleRate = 44100.0;
        double durationSeconds = 0.0;
        double sourceBpm = 0.0;
        double lengthBeats = 0.0;
        bool oneShot = false;
        juce::String uuid;
        juce::String filePath;
    };

    struct PendingLoadRequest
    {
        uint64_t generation = 0;
        juce::String path;
        juce::String uuid;
        bool oneShot = false;
        double durationMs = 0.0;
        double sourceBpm = 0.0;
        double targetSampleRate = 44100.0;
    };

    template <typename FloatType>
    void processInternal(juce::AudioBuffer<FloatType>& buffer);

    void updateTransportFromHost();
    void renderSampleStereo(float* outL, float* outR, int numFrames);
    void fillLoopInput(const LoadedSample& sample, double startFrame, int count, float* inL, float* inR);
    void fillOneShotInput(const LoadedSample& sample, double startFrame, int count, float* inL, float* inR);
    void seekStretcherToLoopFrame(const LoadedSample& sample, double framePos, double stretchRate);
    void updateOutputMeters(const float* outL, const float* outR, int numFrames);

    void startUdpReceiver();
    void stopUdpReceiver();
    void startLoaderThread();
    void stopLoaderThread();
    void enqueueSampleLoad(const PendingLoadRequest& req);
    void handleSamplePacket(const char* data, int bytes);
    void handleControlPacket(const char* data, int bytes);
    void timerCallback() override;
    void sendSnapshot(bool force);
    bool isPrimaryInstance() const noexcept;

    static constexpr int udpPort = 37651;
    static constexpr int timerHz = 60;
    static constexpr int keepAliveMs = 200;
    static constexpr int maxBlockFrames = 8192;
    static constexpr int maxStretchInFrames = 32768;

    static std::atomic<uint64_t> nextInstanceId;
    static std::atomic<uint64_t> primaryInstanceId;
    const uint64_t instanceId;
    juce::String hostDescription;

    juce::DatagramSocket sendSocket;
    juce::DatagramSocket recvSocket;
    juce::AudioFormatManager formatManager;

    std::atomic<int> controlUdpPort { 0 };
    std::atomic<bool> udpRunning { false };
    std::thread udpThread;

    std::mutex loaderMutex;
    std::condition_variable loaderCv;
    bool loaderRunning = false;
    bool hasPendingLoad = false;
    PendingLoadRequest pendingLoad;
    uint64_t loadGeneration = 0;
    std::thread loaderThread;

    // Host transport state (written on audio thread, read on timer/UI)
    std::atomic<double> currentSampleRate { 44100.0 };
    std::atomic<bool> hostPlaying { false };
    std::atomic<double> hostBpm { 0.0 };
    std::atomic<double> hostPpqPosition { 0.0 };
    std::atomic<double> hostTimeInSeconds { 0.0 };
    std::atomic<int> hostTimeSigNum { 4 };
    std::atomic<int> hostTimeSigDen { 4 };
    std::atomic<bool> hostLooping { false };
    std::atomic<double> hostLoopStartPpq { 0.0 };
    std::atomic<double> hostLoopEndPpq { 0.0 };

    // App-driven parameters (lock-free atomics for zero-latency <5ms response!)
    std::atomic<bool> bridgeActive { true };
    std::atomic<bool> userPaused { false };
    std::atomic<bool> freeRunPlaying { false };
    std::atomic<bool> effectivePlayingFlag { false };
    std::atomic<bool> tempoSyncEnabled { true };
    std::atomic<double> tempoMultiplier { 1.0 };
    std::atomic<int> pitchSemitones { 0 };
    std::atomic<bool> oneShotRepeatEnabled { true };
    std::atomic<double> oneShotRepeatBeats { 4.0 };
    std::atomic<uint64_t> auditionStartSeq { 0 };
    std::atomic<uint64_t> seekRequestSeq { 0 };
    std::atomic<double> seekRequestRatio { 0.0 };

    // Plugin -> App events
    std::atomic<uint64_t> transportPlaySeq { 0 };
    std::atomic<uint64_t> transportStopSeq { 0 };
    std::atomic<uint64_t> openAppSeq { 0 };

    // Loaded sample & metadata
    mutable std::mutex sampleMutex;
    std::shared_ptr<const LoadedSample> loadedSample;
    std::atomic<uint64_t> sampleRevision { 0 };
    std::atomic<bool> sampleLoadedFlag { false };
    std::atomic<double> loadedDurationSec { 0.0 };
    std::atomic<double> samplePosSec { 0.0 };
    std::atomic<bool> sampleActiveFlag { false };

    mutable std::mutex metaMutex;
    juce::String metaTitle;
    juce::String metaArtist;
    juce::String metaPack;
    juce::String metaKeyLabel;
    juce::String metaTransposeLabel;
    double metaSourceBpm = 0.0;
    bool metaOneShot = false;

    // Live stereo meters (audio thread -> UI)
    std::atomic<float> meterPeakL { 0.0f };
    std::atomic<float> meterPeakR { 0.0f };
    std::atomic<int64_t> lastAppMessageMs { 0 };
    std::atomic<int64_t> lastPacketSentMs { 0 };

    // Audio-thread-only DSP state (pre-allocated in prepareToPlay - zero heap allocs in processBlock)
    signalsmith::stretch::SignalsmithStretch<float> stretcher;
    double stretcherConfiguredRate = 0.0;
    int lastConfiguredSemitones = 0;
    std::vector<float> scratchInL;
    std::vector<float> scratchInR;
    std::vector<float> scratchOutL;
    std::vector<float> scratchOutR;
    std::vector<float> seekPreRollL;
    std::vector<float> seekPreRollR;

    uint64_t renderedRevision = 0;
    uint64_t handledAuditionSeq = 0;
    uint64_t handledSeekSeq = 0;
    bool prevHostPlaying = false;
    bool wasAudible = false;
    double beatOffsetBeats = 0.0;
    double loopReadFrame = 0.0;
    double fractionalInputCarry = 0.0;
    bool stretcherPrimed = false;
    bool oneShotPlaying = false;
    double oneShotReadFrame = 0.0;
    int64_t lastOneShotStep = std::numeric_limits<int64_t>::min();
    double lastOneShotTriggerPpq = -std::numeric_limits<double>::infinity();
    double lastRenderedPpq = std::numeric_limits<double>::quiet_NaN();
    float envGain = 0.0f;

    // Snapshot dedupe on timer thread
    bool lastSentPlaying = false;
    bool lastSentEffectivePlaying = false;
    bool lastSentBridgeActive = true;
    double lastSentBpm = 0.0;
    double lastSentPpq = -1.0;
    double lastSentPosSec = -1.0;
    bool lastSentActive = false;
    int lastSentNum = 4;
    int lastSentDen = 4;
    uint64_t lastSentPlaySeq = 0;
    uint64_t lastSentStopSeq = 0;
    uint64_t lastSentOpenAppSeq = 0;

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR(SplicerrBridgeAudioProcessor)
};
