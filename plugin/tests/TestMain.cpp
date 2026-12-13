// StemistaTests: the unit tests.
//   StemistaTests [filter]    run every test whose name contains filter

#include "Test.h"

#include "../src/plugin/MacSupport.h"

#include <juce_gui_basics/juce_gui_basics.h>

int main (int argc, char** argv)
{
    juce::StringArray args;
    for (int i = 1; i < argc; ++i)
        args.add (juce::String::fromUTF8 (argv[i]));

    // The tests run in a home of their own: every "~" path (logs, engine.json, test files) goes
    // there, never into the user's Library or Music.
    const auto tmp = juce::SystemStats::getEnvironmentVariable ("TMPDIR", "/tmp");
    const auto scratchHome = juce::File (tmp).getChildFile ("StemistaTests-home-" + juce::Uuid().toString().substring (0, 8));
    scratchHome.createDirectory();
    ::setenv ("CFFIXED_USER_HOME", scratchHome.getFullPathName().toRawUTF8(), 1);
    if (juce::File::getSpecialLocation (juce::File::userHomeDirectory) != scratchHome)
    {
        std::fputs ("StemistaTests: the scratch home did not take; not running in the real one\n", stderr);
        return 1;
    }
    // WebKit, for the editors' web views, keeps a folder of the binary's name in the temp folder.
    const struct RemoveHome
    {
        juce::File dir, webKitTemp;
        ~RemoveHome()
        {
            dir.deleteRecursively();
            webKitTemp.deleteRecursively();
        }
    } removeHome { scratchHome, juce::File (tmp).getChildFile ("StemistaTests") };

    // The processor tests run a processor and its editor: this thread is their message thread.
    const juce::ScopedJuceInitialiser_GUI gui;
    // An editor holds a WKWebView: the run never takes the foreground, nor a Dock icon.
    keepProcessInBackground();

    const auto filter = args[0];
    int run = 0;
    for (const auto& c : sttest::cases())
    {
        if (filter.isNotEmpty() && ! juce::String (c.name).contains (filter))
            continue;
        const int before = sttest::failures();
        c.fn();
        ++run;
        std::cout << (sttest::failures() == before ? "ok   " : "FAIL ") << c.name << "\n";
    }

    std::cout << "\n" << run << " tests, " << sttest::failures() << " failed checks\n";
    return sttest::failures() == 0 && run > 0 ? 0 : 1;
}
