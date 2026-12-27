#pragma once

#include <BinaryData.h>
#include <juce_gui_basics/juce_gui_basics.h>

#include <algorithm>
#include <functional>
#include <optional>
#include <string>
#include <vector>

/** The native drag-to-DAW strip under the WebView: one chip per item of drag.set, in its order. An
    item whose WAV is missing shows a disabled chip; one whose WAV is still to be made (a loop is cut as
    the mouse comes: onEnter) looks ready, and a press on it drags once drag.set brings the file. It is a JUCE component because
    performExternalDragDropOfFiles needs the OS mouse event of a real mouseDrag, which a WebView
    message does not reliably carry (the family's DragStrip.h, same lesson; the
    page's own grips go through drag.start and PlatformSupport.h's startFileDrag). The WAVs are the
    engine's renders, which it keeps: hosts such as Live keep the path of a dropped file.
    prepareFiles finds them on mouseDown.

    Styled as the family's dirección 3: --stp-panel-grad behind, chips like --stp-btn-grad buttons,
    Geist Sans on the chips and Geist Mono on the label. */
class DragStrip final : public juce::Component
{
public:
    static constexpr int kHeight = 34;

    struct Chip
    {
        std::string id;
        juce::String label;
        bool ready = false;    // its file is on disk
        bool toMake = false;   // its file comes with a later setChips
    };

    /** The files a drag of these items carries; empty with `error` set when one is missing. */
    std::function<juce::Array<juce::File> (const std::vector<std::string>& ids, juce::String& error)> prepareFiles;
    std::function<void (const juce::String&)> log;
    /** The mouse came over the strip. */
    std::function<void()> onEnter;

    void setChips (std::vector<Chip> chips)
    {
        if (dragging)
            return;   // never relayout under the user's hand
        // The chip under a press keeps it only while it is the same one.
        const auto pressedLabel = pressed >= 0 ? buttons[(size_t) pressed].label : juce::String();
        current = std::move (chips);
        layout();
        if (pressed >= 0 && ((size_t) pressed >= buttons.size() || buttons[(size_t) pressed].label != pressedLabel))
        {
            pressed = -1;
            files.clear();
        }
        if (hover >= (int) buttons.size())
            hover = -1;
        repaint();
    }

    void resized() override { layout(); }

    void paint (juce::Graphics& g) override
    {
        const auto bounds = getLocalBounds();
        g.setGradientFill (juce::ColourGradient::vertical (juce::Colour (0xff171719), juce::Colour (0xff141416), bounds));
        g.fillRect (bounds);
        g.setColour (juce::Colour (0xff26262b));
        g.drawRect (bounds);
        g.setColour (juce::Colours::white.withAlpha (0.07f));
        g.fillRect (1, 1, getWidth() - 2, 1);

        g.setColour (kMuted);
        g.setFont (labelFont());
        g.drawText ("DRAG TO LIVE", labelArea, juce::Justification::centredLeft, false);

        for (size_t i = 0; i < buttons.size(); ++i)
            paintChip (g, buttons[i], (int) i == hover || (int) i == pressed);

        const auto hint = status.isNotEmpty() ? status
                        : anyToDrag() ? juce::String()
                        : juce::String ("The stems of the song that plays show here, to drag into Live");
        g.setColour (kMuted);
        g.setFont (sansFont());
        g.drawText (hint, statusArea, juce::Justification::centredRight, true);
    }

    void mouseEnter (const juce::MouseEvent&) override
    {
        if (onEnter)
            onEnter();
    }

    void mouseMove (const juce::MouseEvent& e) override { setHover (enabledChipAt (e.getPosition())); }
    void mouseExit (const juce::MouseEvent&) override   { setHover (-1); }

    void mouseDown (const juce::MouseEvent& e) override
    {
        pressed = enabledChipAt (e.getPosition());
        files.clear();
        arm();
        repaint();
    }

    void mouseDrag (const juce::MouseEvent& e) override
    {
        if (pressed < 0 || dragging)
            return;
        if (files.isEmpty())
            arm();   // pressed before its file was made
        if (files.isEmpty() || e.getDistanceFromDragStart() < 4)
            return;
        dragging = true;
        juce::Component::SafePointer<DragStrip> safe (this);
        const bool started = juce::DragAndDropContainer::performExternalDragDropOfFiles (files, false, this, [safe]
        {
            if (auto* self = safe.getComponent())
                self->dragEnded();
        });
        if (log)
            log ("drag: " + juce::String (started ? "started" : "NOT started") + " from strip, " + files.joinIntoString (" | "));
        if (! started)
        {
            dragging = false;
            setStatus ("The system refused to start the drag");
        }
        else
        {
            setStatus ("Dragging " + juce::String (files.size()) + (files.size() == 1 ? " file" : " files"));
        }
    }

    void mouseUp (const juce::MouseEvent&) override
    {
        if (! dragging)
        {
            pressed = -1;
            repaint();
        }
    }

    /** For tests: the centre of the chip labelled `label`, and how many files the last press armed. */
    std::optional<juce::Point<int>> chipCentre (const juce::String& label) const
    {
        for (const auto& c : buttons)
            if (c.label == label)
                return c.bounds.getCentre();
        return std::nullopt;
    }

    int armedFiles() const { return files.size(); }
    /** For tests: a drag this strip started has not ended yet. */
    bool dragInProgress() const { return dragging; }
    size_t chipCount() const { return buttons.size(); }

private:
    struct Button
    {
        std::string id;
        juce::String label;
        bool enabled = false;
        bool toMake = false;
        juce::Rectangle<int> bounds;
    };

    static constexpr int kPad = 8, kChipGap = 4, kChipHeight = 22;
    inline static const juce::Colour kForeground { 0xffe6e6ea }, kMuted { 0xff8b8b93 }, kDisabled { 0xff71717a };

    static juce::Font sansFont()
    {
        static const auto face = juce::Typeface::createSystemTypefaceFor (BinaryData::GeistSemiBold_ttf, (size_t) BinaryData::GeistSemiBold_ttfSize);
        return juce::Font (juce::FontOptions (face).withPointHeight (11.0f));
    }

    static juce::Font labelFont()
    {
        static const auto face = juce::Typeface::createSystemTypefaceFor (BinaryData::GeistMonoMedium_ttf, (size_t) BinaryData::GeistMonoMedium_ttfSize);
        return juce::Font (juce::FontOptions (face).withPointHeight (11.0f).withKerningFactor (0.14f));
    }

    static int textWidth (const juce::Font& font, const juce::String& text)
    {
        return juce::GlyphArrangement::getStringWidthInt (font, text);
    }

    void paintChip (juce::Graphics& g, const Button& c, bool hot) const
    {
        const auto r = c.bounds.toFloat();
        if (c.enabled && hot)
            g.setColour (juce::Colour (0xff1f1f23));
        else
            g.setGradientFill (juce::ColourGradient::vertical (juce::Colour (0xff232327), juce::Colour (0xff1a1a1d), r));
        g.fillRoundedRectangle (r, 2.0f);
        // --stp-relief-up: a 1 px dark ring and a lit top edge.
        g.setColour (juce::Colour (0xff0a0a0c));
        g.drawRoundedRectangle (r.reduced (0.5f), 2.0f, 1.0f);
        g.setColour (juce::Colours::white.withAlpha (0.09f));
        g.fillRect (r.getX() + 2.0f, r.getY() + 1.0f, r.getWidth() - 4.0f, 1.0f);

        const auto content = c.bounds.reduced (kPad, 0);
        g.setColour (c.enabled ? kForeground : kDisabled);
        g.setFont (sansFont());
        g.drawFittedText (c.label, content, juce::Justification::centred, 1, 0.7f);
    }

    bool anyToDrag() const
    {
        return std::any_of (current.begin(), current.end(), [] (const Chip& c) { return c.ready || c.toMake; });
    }

    /** The pressed chip's file, looked up on every gesture: never a stale "ready" flag. */
    void arm()
    {
        if (pressed < 0 || prepareFiles == nullptr || buttons[(size_t) pressed].toMake)
            return;
        juce::String error;
        for (const auto& f : prepareFiles ({ buttons[(size_t) pressed].id }, error))
            files.add (f.getFullPathName());
        if (files.isEmpty())
            setStatus ("Couldn't find the file: " + error);
    }

    void dragEnded()
    {
        dragging = false;
        pressed = -1;
        if (log)
            log ("drag: ended");
        setStatus ({});
    }

    void setStatus (const juce::String& s)
    {
        status = s;
        repaint();
    }

    void setHover (int i)
    {
        if (i != hover)
        {
            hover = i;
            setMouseCursor (i >= 0 ? juce::MouseCursor::DraggingHandCursor : juce::MouseCursor::NormalCursor);
            repaint();
        }
    }

    /** The chip a press at `p` drags, -1 for none: the one gate of hover, press and drag. */
    int enabledChipAt (juce::Point<int> p) const
    {
        for (size_t i = 0; i < buttons.size(); ++i)
            if (buttons[i].enabled && buttons[i].bounds.contains (p))
                return (int) i;
        return -1;
    }

    void layout()
    {
        buttons.clear();
        auto area = getLocalBounds().reduced (12, 0);
        labelArea = area.removeFromLeft (textWidth (labelFont(), "DRAG TO LIVE") + 4);
        area.removeFromLeft (12);

        for (const auto& c : current)
            buttons.push_back ({ c.id, c.label, c.ready || c.toMake, c.toMake, {} });

        // Each chip as wide as its label; all shrink together when they overflow the window.
        std::vector<int> widths;
        int total = 0;
        for (const auto& c : buttons)
        {
            widths.push_back (2 * kPad + textWidth (sansFont(), c.label));
            total += widths.back() + kChipGap;
        }
        const double scale = total > area.getWidth() ? (double) area.getWidth() / total : 1.0;
        for (size_t i = 0; i < buttons.size(); ++i)
        {
            buttons[i].bounds = area.removeFromLeft ((int) (widths[i] * scale)).withSizeKeepingCentre ((int) (widths[i] * scale), kChipHeight);
            area.removeFromLeft ((int) (kChipGap * scale));
        }
        statusArea = area.withTrimmedLeft (8);
    }

    std::vector<Chip> current;
    std::vector<Button> buttons;
    juce::Rectangle<int> labelArea, statusArea;
    juce::StringArray files;
    juce::String status;
    int hover = -1, pressed = -1;
    bool dragging = false;
};
