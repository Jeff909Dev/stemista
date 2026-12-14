// StemistaTests: the unit tests.
//   StemistaTests [filter]    run every test whose name contains filter
//   StemistaTests --fake-engine <port> [--die-after-ms N] [args…]
//                             the engine the spawn tests start (FakeEngine.cpp)
//   StemistaTests --fake-host <port> <log>
//                             a host that starts that engine and quits (FakeEngine.cpp)

#include "FakeEngine.h"
#include "Test.h"

#include "../src/engine/Paths.h"
#include "../src/plugin/PlatformSupport.h"

#include <juce_gui_basics/juce_gui_basics.h>

#include <cstdlib>
#include <cstring>

#if JUCE_WINDOWS
 #ifndef NOMINMAX
  #define NOMINMAX
 #endif
 #ifndef WIN32_LEAN_AND_MEAN
  #define WIN32_LEAN_AND_MEAN
 #endif
 #include <windows.h>
#endif

int main (int argc, char** argv)
{
   #if JUCE_WINDOWS
    // A crash ends the run with its code: no dialog waits for a click that never comes.
    SetErrorMode (SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);
   #endif
    // Before any of JUCE's GUI: the fake engine is a plain process, as the engine is.
    if (argc >= 3 && std::strcmp (argv[1], "--fake-engine") == 0)
        return runFakeEngine (argc, argv);
    if (argc >= 4 && std::strcmp (argv[1], "--fake-host") == 0)
        return runFakeHost (argc, argv);

    juce::StringArray args;
    for (int i = 1; i < argc; ++i)
        args.add (juce::String::fromUTF8 (argv[i]));

    // The tests run in a home of their own: every "~" path (logs, engine.json, test files) goes
    // there, never into the user's own folders. On Windows its name has a space and an é, as a
    // home such as C:\Users\José Ñ has, so every test runs with one.
   #if JUCE_WINDOWS
    const auto tmp = juce::File::getSpecialLocation (juce::File::tempDirectory).getFullPathName();
    const auto scratchHome = juce::File (tmp).getChildFile (juce::String::fromUTF8 ("StemistaTests home \xc3\xa9-") + juce::Uuid().toString().substring (0, 8));
    scratchHome.createDirectory();
    _wputenv_s (L"STEMISTA_HOME", scratchHome.getFullPathName().toWideCharPointer());
   #else
    const auto tmp = juce::SystemStats::getEnvironmentVariable ("TMPDIR", "/tmp");
    const auto scratchHome = juce::File (tmp).getChildFile ("StemistaTests-home-" + juce::Uuid().toString().substring (0, 8));
    scratchHome.createDirectory();
    ::setenv ("CFFIXED_USER_HOME", scratchHome.getFullPathName().toRawUTF8(), 1);
   #endif
    if (st::paths::home() != scratchHome)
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
