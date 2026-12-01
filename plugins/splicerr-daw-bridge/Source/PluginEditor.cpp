#include "PluginEditor.h"
#include <cmath>

namespace
{
// Matte Dark palette aligned with Splicerr desktop UI
const juce::Colour kBg        { 0xff0a0a0a }; // --background (0 0% 4%)
const juce::Colour kCard      { 0xff111111 }; // --card       (0 0% 6.5%)
const juce::Colour kSecondary { 0xff1d1d1d }; // --secondary  (0 0% 11.5%)
const juce::Colour kAccent    { 0xff242424 }; // --accent
const juce::Colour kBorder    { 0xff252525 }; // --border     (0 0% 14.5%)
const juce::Colour kInputBdr  { 0xff303030 }; // --input
const juce::Colour kFg        { 0xfff5f5f5 }; // --foreground (0 0% 96%)
const juce::Colour kMutedFg   { 0xff949494 }; // --muted-fg   (0 0% 58%)
const juce::Colour kSubtleFg  { 0xff666666 };
const juce::Colour kLive      { 0xff34d399 }; // crisp emerald live sync & stereo meters
const juce::Colour kClipMeter { 0xfff59e0b }; // amber only above 0 dBFS

juce::String formatRepeatLabel(double beats)
{
    if (std::abs(beats - 0.25) < 0.02) return "1/16";
    if (std::abs(beats - 0.5) < 0.02)  return "1/8";
    if (std::abs(beats - 1.0) < 0.02)  return "1/4";
    if (std::abs(beats - 2.0) < 0.02)  return "1/2";
    if (std::abs(beats - 4.0) < 0.02)  return "1 Bar";
    if (std::abs(beats - 8.0) < 0.02)  return "2 Bars";
    if (std::abs(beats - 16.0) < 0.02) return "4 Bars";
    return juce::String(beats, 1) + "b";
}

juce::String formatMultLabel(double m)
{
    if (std::abs(m - 0.5) < 0.02) return "1/2x";
    if (std::abs(m - 2.0) < 0.02) return "2x";
    return "1x";
}

float peakToNormalizedMeter(float linearPeak)
{
    if (linearPeak <= 0.0005f)
        return 0.0f;
    const auto db = juce::Decibels::gainToDecibels(linearPeak, -60.0f);
    return juce::jlimit(0.0f, 1.0f, (db + 54.0f) / 54.0f);
}
} // namespace

void SplicerrBridgeAudioProcessorEditor::MatteButtonLookAndFeel::drawButtonBackground(
    juce::Graphics&,
    juce::Button&,
    const juce::Colour&,
    bool,
    bool)
{
}

juce::Font SplicerrBridgeAudioProcessorEditor::MatteButtonLookAndFeel::getTextButtonFont(
    juce::TextButton&,
    int)
{
    return juce::Font(juce::FontOptions(11.5f, juce::Font::plain));
}

SplicerrBridgeAudioProcessorEditor::SplicerrBridgeAudioProcessorEditor(SplicerrBridgeAudioProcessor& p)
    : AudioProcessorEditor(&p), bridgeProcessor(p)
{
    setSize(340, 188);
    setResizable(false, false);

    openAppButton.setLookAndFeel(&buttonLaf);
    openAppButton.setColour(juce::TextButton::buttonColourId, kCard);
    openAppButton.setColour(juce::TextButton::buttonOnColourId, kAccent);
    openAppButton.setColour(juce::TextButton::textColourOffId, kFg);
    openAppButton.setColour(juce::TextButton::textColourOnId, kFg);
    openAppButton.onClick = [this] { bridgeProcessor.requestOpenMainApp(); };
    addAndMakeVisible(openAppButton);

    ui = bridgeProcessor.getUiSnapshot();
    startTimerHz(30);
}

SplicerrBridgeAudioProcessorEditor::~SplicerrBridgeAudioProcessorEditor()
{
    stopTimer();
    openAppButton.setLookAndFeel(nullptr);
}

void SplicerrBridgeAudioProcessorEditor::resized()
{
    openAppButton.setBounds(getWidth() - 108, 12, 94, 24);
}

void SplicerrBridgeAudioProcessorEditor::timerCallback()
{
    ui = bridgeProcessor.getUiSnapshot();
    if (ui.auditionPlaying)
        animPhase += 0.22f;
    repaint();
}

void SplicerrBridgeAudioProcessorEditor::paint(juce::Graphics& g)
{
    const auto bounds = getLocalBounds();
    g.fillAll(kBg);

    // Subtle 1px outer border
    g.setColour(kBorder);
    g.drawRect(bounds, 1);

    // 1. Header Strip (y: 0..48)
    auto header = bounds.withHeight(48);
    g.setColour(kCard);
    g.fillRect(header.reduced(1, 1));
    g.setColour(kBorder);
    g.fillRect(1, 47, getWidth() - 2, 1);

    // Bold italic S emblem
    const juce::Rectangle<float> logoRect(14.0f, 12.0f, 24.0f, 24.0f);
    g.setColour(kFg);
    g.fillRoundedRectangle(logoRect, 5.5f);
    g.setColour(kBg);
    g.setFont(juce::Font(juce::FontOptions(14.5f, juce::Font::bold | juce::Font::italic)));
    g.drawText("S", logoRect.toNearestInt(), juce::Justification::centred, false);

    g.setColour(kFg);
    g.setFont(juce::Font(juce::FontOptions(13.0f, juce::Font::bold)));
    g.drawText("Splicerr Bridge", 46, 11, 130, 16, juce::Justification::centredLeft, false);

    g.setColour(kSubtleFg);
    g.setFont(juce::Font(juce::FontOptions(10.0f, juce::Font::plain)));
    g.drawText(juce::String::fromUTF8("DAW SYNC \xc2\xb7 AU / VST3"), 46, 26, 150, 12, juce::Justification::centredLeft, false);

    // Open Splicerr button frame
    auto btnBounds = openAppButton.getBounds().toFloat();
    g.setColour(openAppButton.isMouseOver() ? kAccent : kSecondary);
    g.fillRoundedRectangle(btnBounds, 6.0f);
    g.setColour(openAppButton.isMouseOver() ? kMutedFg.withAlpha(0.55f) : kInputBdr);
    g.drawRoundedRectangle(btnBounds.reduced(0.5f), 6.0f, 1.0f);

    // 2. Center Monitor Card (y: 58..146)
    const juce::Rectangle<float> card(14.0f, 58.0f, static_cast<float>(getWidth() - 28), 88.0f);
    g.setColour(kCard);
    g.fillRoundedRectangle(card, 9.0f);
    g.setColour(kBorder);
    g.drawRoundedRectangle(card.reduced(0.5f), 9.0f, 1.0f);

    if (! ui.isPrimary)
    {
        g.setColour(kFg);
        g.setFont(juce::Font(juce::FontOptions(12.5f, juce::Font::bold)));
        g.drawText("Secondary Bridge Instance", card.toNearestInt().reduced(14, 18).withHeight(18),
                   juce::Justification::centredLeft, true);
        g.setColour(kMutedFg);
        g.setFont(juce::Font(juce::FontOptions(11.0f, juce::Font::plain)));
        g.drawText("Another Splicerr Bridge instance is already active in this DAW.",
                   card.toNearestInt().reduced(14, 42), juce::Justification::topLeft, true);
    }
    else if (! ui.appConnected)
    {
        g.setColour(kFg);
        g.setFont(juce::Font(juce::FontOptions(12.5f, juce::Font::bold)));
        g.drawText("Waiting for Splicerr...", card.toNearestInt().reduced(14, 18).withHeight(18),
                   juce::Justification::centredLeft, true);
        g.setColour(kMutedFg);
        g.setFont(juce::Font(juce::FontOptions(11.0f, juce::Font::plain)));
        g.drawText("Open Splicerr and click any sample to audition in sync.",
                   card.toNearestInt().reduced(14, 42), juce::Justification::topLeft, true);
    }
    else if (! ui.bridgeActive)
    {
        g.setColour(kFg);
        g.setFont(juce::Font(juce::FontOptions(12.5f, juce::Font::bold)));
        g.drawText("Bridge Paused", card.toNearestInt().reduced(14, 18).withHeight(18),
                   juce::Justification::centredLeft, true);
        g.setColour(kMutedFg);
        g.setFont(juce::Font(juce::FontOptions(11.0f, juce::Font::plain)));
        g.drawText("Auditioning locally. Turn DAW Bridge back on in Splicerr to re-sync.",
                   card.toNearestInt().reduced(14, 42), juce::Justification::topLeft, true);
    }
    else
    {
        auto inner = card.toNearestInt().reduced(12, 11);

        // Top row inside card: 36x36 live icon badge + Title / Meta
        auto topRow = inner.removeFromTop(38);
        const auto badgeRect = topRow.removeFromLeft(36).toFloat().withHeight(36.0f);
        g.setColour(ui.auditionPlaying ? kLive.withAlpha(0.14f) : kSecondary);
        g.fillRoundedRectangle(badgeRect, 7.0f);
        g.setColour(ui.auditionPlaying ? kLive.withAlpha(0.4f) : kBorder);
        g.drawRoundedRectangle(badgeRect.reduced(0.5f), 7.0f, 1.0f);

        // 3-bar equalizer graphic (animated emerald when playing, crisp static icon when idle)
        const float barW = 3.0f;
        const float gap = 3.0f;
        const float startX = badgeRect.getCentreX() - (barW * 3.0f + gap * 2.0f) * 0.5f;
        const float bottomY = badgeRect.getBottom() - 9.0f;
        const float maxH = 17.0f;
        for (int i = 0; i < 3; ++i)
        {
            float frac = (i == 1) ? 0.72f : (i == 0 ? 0.45f : 0.58f);
            if (ui.auditionPlaying)
                frac = 0.25f + 0.72f * (0.5f + 0.5f * std::sin(animPhase + static_cast<float>(i) * 1.45f));
            const float h = maxH * frac;
            g.setColour(ui.auditionPlaying ? kLive : kMutedFg);
            g.fillRoundedRectangle(startX + static_cast<float>(i) * (barW + gap), bottomY - h, barW, h, 1.5f);
        }

        topRow.removeFromLeft(10);

        const auto titleText = ui.title.isNotEmpty() ? ui.title : juce::String::fromUTF8("Ready \xe2\x80\x94 pick a sample in Splicerr");
        g.setColour(ui.title.isNotEmpty() ? kFg : kMutedFg);
        g.setFont(juce::Font(juce::FontOptions(12.5f, ui.title.isNotEmpty() ? juce::Font::bold : juce::Font::plain)));
        g.drawText(titleText, topRow.removeFromTop(18), juce::Justification::centredLeft, true);

        juce::StringArray subParts;
        if (ui.artist.isNotEmpty())
            subParts.add(ui.artist);
        if (ui.oneShot)
        {
            subParts.add(ui.oneShotRepeatEnabled ? ("Repeat " + formatRepeatLabel(ui.oneShotRepeatBeats)) : "One-Shot");
        }
        else if (ui.tempoSyncEnabled && ui.hostBpm > 0.0)
        {
            const auto effBpm = ui.hostBpm * ui.tempoMultiplier;
            subParts.add(juce::String(effBpm, 0) + " BPM (" + formatMultLabel(ui.tempoMultiplier) + ")");
        }
        else if (ui.sourceBpm > 0.0)
        {
            subParts.add(juce::String(ui.sourceBpm, 0) + " BPM");
        }
        if (ui.semitones != 0)
            subParts.add(ui.transposeLabel.isNotEmpty()
                             ? ui.transposeLabel
                             : ((ui.semitones > 0 ? "+" : "") + juce::String(ui.semitones) + " st"));
        else if (ui.keyLabel.isNotEmpty())
            subParts.add(ui.keyLabel);

        g.setColour(kMutedFg);
        g.setFont(juce::Font(juce::FontOptions(11.0f, juce::Font::plain)));
        g.drawText(subParts.joinIntoString(juce::String::fromUTF8(" \xc2\xb7 ")), topRow.removeFromTop(16), juce::Justification::centredLeft, true);

        inner.removeFromTop(7);

        // Crisp Emerald Stereo L/R Level Meters
        auto drawMeter = [&](const char* chLabel, float peak, juce::Rectangle<int> row)
        {
            g.setColour(kSubtleFg);
            g.setFont(juce::Font(juce::FontOptions(9.5f, juce::Font::bold)));
            g.drawText(chLabel, row.removeFromLeft(13), juce::Justification::centredLeft, false);

            auto track = row.reduced(0, 2).toFloat();
            g.setColour(kSecondary);
            g.fillRoundedRectangle(track, 2.5f);

            const auto norm = peakToNormalizedMeter(peak);
            if (norm > 0.005f)
            {
                auto fill = track.withWidth(track.getWidth() * norm);
                g.setColour(peak > 0.99f ? kClipMeter : kLive);
                g.fillRoundedRectangle(fill, 2.5f);
            }
        };

        drawMeter("L", ui.meterLeft, inner.removeFromTop(9));
        inner.removeFromTop(3);
        drawMeter("R", ui.meterRight, inner.removeFromTop(9));
    }

    // 3. Footer Connection Bar (y: 154..188) - generic DAW status (never hard-coded to one DAW)
    auto footer = bounds.withTop(154).reduced(14, 0);
    const bool linked = ui.isPrimary && ui.appConnected && ui.bridgeActive;

    const juce::Rectangle<float> dot(static_cast<float>(footer.getX()),
                                     static_cast<float>(footer.getCentreY() - 3),
                                     6.0f, 6.0f);
    g.setColour(linked ? kLive : kSubtleFg);
    g.fillEllipse(dot);

    juce::String statusText;
    if (! ui.isPrimary)
        statusText = "Standby";
    else if (! ui.appConnected)
        statusText = "Waiting for Splicerr";
    else if (! ui.bridgeActive)
        statusText = "Paused";
    else if (ui.auditionPlaying)
        statusText = ui.hostPlaying
            ? juce::String::fromUTF8("Synced \xc2\xb7 Playing")
            : juce::String::fromUTF8("Connected \xc2\xb7 Auditioning");
    else
        statusText = juce::String::fromUTF8("Connected \xc2\xb7 Ready");

    g.setColour(linked ? kFg : kMutedFg);
    g.setFont(juce::Font(juce::FontOptions(11.0f, juce::Font::plain)));
    g.drawText(statusText, footer.withTrimmedLeft(13).withTrimmedRight(96), juce::Justification::centredLeft, true);

    juce::String rightMeta;
    if (ui.hostBpm > 0.0)
        rightMeta = juce::String(ui.hostBpm, 1) + juce::String::fromUTF8(" BPM \xc2\xb7 ")
                  + juce::String(ui.timeSigNum) + "/" + juce::String(ui.timeSigDen);
    else
        rightMeta = "v1.0";

    g.setColour(kMutedFg);
    g.setFont(juce::Font(juce::FontOptions(11.0f, juce::Font::plain)));
    g.drawText(rightMeta, footer.removeFromRight(96), juce::Justification::centredRight, true);
}
