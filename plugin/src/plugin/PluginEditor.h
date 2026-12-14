#pragma once

#include "DragStrip.h"
#include "HoverRelay.h"
#include "PluginProcessor.h"

#include <juce_gui_extra/juce_gui_extra.h>

class WebHoverWatch;

/** The WebView host and the native contract (shared/contract.ts, bridge/Contract.h): one native
    function, st_command, and two events at the 30 Hz timer, st_state (when it changed) and
    st_transport (every tick). Its own word to the page is st_hover, where the mouse is while the
    window is not key (HoverRelay.h). The WebView is the canvas' 1280 × 840, fixed; the native drag
    strip sits under it. The editor never takes the keyboard or brings a window forward: the page
    gets the keyboard when the user clicks into it. Closing it leaves the stems playing. */
class StemistaEditor final : public juce::AudioProcessorEditor,
                             private juce::Timer
{
public:
    static constexpr int kWebWidth = 1280, kWebHeight = 840;

    explicit StemistaEditor (StemistaProcessor&);
    ~StemistaEditor() override;

    void paint (juce::Graphics&) override;
    void resized() override;
    void parentHierarchyChanged() override;

    /** For tests: what a command answers, as the page would hear it. */
    using Completion = juce::WebBrowserComponent::NativeFunctionCompletion;
    void handleCommand (const juce::var& command, Completion done);
    const DragStrip& dragStrip() const { return strip; }

private:
    void timerCallback() override;
    /** A command's answer that comes later, from the processor: dropped once this editor is gone. */
    StemistaProcessor::Reply later (Completion done);
    /** st_state, when it differs from the last one sent, or always. */
    void sendState (bool always = false);
    /** The processor's drag items as the strip's chips. */
    void showDragItems();
    void relayHover();
    void maybeRunSteps();
    void handleTest (const juce::var& request, Completion done);
    /** The window as the WebView paints it, with the native strip under it, written as a PNG. */
    void writeSnapshot (const juce::File& file, std::function<void (bool)> done);

    StemistaProcessor& owner;
    juce::File webRoot;
    std::unique_ptr<juce::WebBrowserComponent> web;
    DragStrip strip;

    // STEMISTA_STEPS=<steps.js> (Standalone verification hook): the window never shows
    // (PlatformSupport.h hideTestWindow), and once the UI is ready the file runs in the page and drives it
    // through the native function st_test, which exists only then. Its pictures and report land next
    // to the file (ui/scripts/e2e-plugin.mjs).
    juce::File stepsFile;
    bool stepsStarted = false;

    bool uiReady = false;
    st::PluginState sentState;

    HoverRelay hover;
    std::unique_ptr<WebHoverWatch> hoverWatch;   // after `web`: its tracking area goes first

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (StemistaEditor)
};
