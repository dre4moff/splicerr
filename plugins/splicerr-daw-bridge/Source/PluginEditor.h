#pragma once

#include "PluginProcessor.h"

class SplicerrBridgeAudioProcessorEditor : public juce::AudioProcessorEditor,
                                          private juce::Timer
{
public:
    explicit SplicerrBridgeAudioProcessorEditor(SplicerrBridgeAudioProcessor&);
    ~SplicerrBridgeAudioProcessorEditor() override;

    void paint(juce::Graphics&) override;
    void resized() override;

private:
    class MatteButtonLookAndFeel : public juce::LookAndFeel_V4
    {
    public:
        void drawButtonBackground(juce::Graphics&, juce::Button&, const juce::Colour&,
                                  bool shouldDrawButtonAsHighlighted,
                                  bool shouldDrawButtonAsDown) override;
        juce::Font getTextButtonFont(juce::TextButton&, int buttonHeight) override;
    };

    void timerCallback() override;

    SplicerrBridgeAudioProcessor& bridgeProcessor;
    MatteButtonLookAndFeel buttonLaf;
    juce::TextButton openAppButton { "Open Splicerr" };
    SplicerrBridgeAudioProcessor::UiSnapshot ui;
    float animPhase = 0.0f;

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR(SplicerrBridgeAudioProcessorEditor)
};
