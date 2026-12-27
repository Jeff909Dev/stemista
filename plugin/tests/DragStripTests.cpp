#include "Test.h"

#include "../src/plugin/DragStrip.h"

namespace
{
    /** A strip as wide as the window, whose files are always where the chips say. */
    struct Fixture
    {
        DragStrip strip;
        int entered = 0;

        Fixture()
        {
            strip.setBounds (0, 0, 1280, DragStrip::kHeight);
            strip.onEnter = [this] { ++entered; };
            strip.prepareFiles = [] (const std::vector<std::string>& ids, juce::String&)
            {
                juce::Array<juce::File> files;
                for (const auto& id : ids)
                    files.add (juce::File (sttest::onDisk ("/clips/" + id + ".wav")));
                return files;
            };
        }

        /** The mouse at `at`, its press at `down`; under 4 px apart, so no native drag ever starts here. */
        juce::MouseEvent mouse (juce::Point<int> at, juce::Point<int> down)
        {
            const auto now = juce::Time::getCurrentTime();
            return { juce::Desktop::getInstance().getMainMouseSource(), at.toFloat(), juce::ModifierKeys::leftButtonModifier,
                     0, 0, 0, 0, 0, &strip, &strip, now, down.toFloat(), now, 1, false };
        }
    };

    std::vector<DragStrip::Chip> chips (const juce::String& bars, bool made)
    {
        return { { "vocals", "VOCALS" + bars, made, ! made }, { "bass", "BASS" + bars, made, ! made } };
    }
}

TEST_CASE ("dragStrip: a chip pressed before its loop is cut drags it once the file is there")
{
    Fixture f;
    f.strip.mouseEnter (f.mouse ({ 5, 5 }, { 5, 5 }));
    CHECK_EQ (f.entered, 1);

    f.strip.setChips (chips (" 33-40", false));
    const auto at = f.strip.chipCentre ("BASS 33-40");
    CHECK (at.has_value());
    if (! at)
        return;
    f.strip.mouseDown (f.mouse (*at, *at));
    f.strip.mouseDrag (f.mouse (at->translated (1, 0), *at));
    CHECK_EQ (f.strip.armedFiles(), 0);
    f.strip.setChips (chips (" 33-40", true));
    f.strip.mouseDrag (f.mouse (at->translated (2, 0), *at));
    CHECK_EQ (f.strip.armedFiles(), 1);
    CHECK (! f.strip.dragInProgress());
}

TEST_CASE ("dragStrip: a press on a chip that then names another loop, or goes, drags nothing")
{
    for (const auto& next : { chips (" 41-48", true), std::vector<DragStrip::Chip>() })
    {
        Fixture f;
        f.strip.setChips (chips (" 33-40", true));
        const auto at = f.strip.chipCentre ("BASS 33-40");
        CHECK (at.has_value());
        if (! at)
            return;
        f.strip.mouseDown (f.mouse (*at, *at));
        CHECK_EQ (f.strip.armedFiles(), 1);
        f.strip.setChips (next);
        f.strip.mouseDrag (f.mouse (at->translated (1, 0), *at));
        CHECK_EQ (f.strip.armedFiles(), 0);
    }
}
