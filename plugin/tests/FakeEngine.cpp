// The engine the spawn tests start: this test binary again, `StemistaTests --fake-engine <port>
// [--die-after-ms N] [args…]`, so the tests need no Python and run the same on macOS and Windows.
//
//   GET  /health          {"version":"stub"}
//   GET  /whoami          how it was started: its pid, the args after the port, STEMISTA_PORT, the
//                         Python variables of its environment (env), and on macOS its parent and
//                         session, on Windows whether it has a console window, whether its input is
//                         NUL and whether it is in any job
//   GET  /handle/<value>  Windows: the file the handle of that value names in this process, "" when
//                         none (a handle of the test's own must not reach the engine)
//   POST /quit            answers, then exits
//
// It says on stdout what it is ("stub engine serve on <port>"), as the engine's log would, and
// never outlives a test run by more than 30 s. --die-after-ms N: says why and exits 1 after N ms,
// listening to nothing.
//
// `StemistaTests --fake-host <port> <log>` is a host, as the plugin's is: it starts that engine
// through spawnDetached and quits at once (the Windows job tests put it in a job of their own).

#include "FakeEngine.h"
#include "FakeHttp.h"

#include "../src/engine/EngineClient.h"

#if JUCE_WINDOWS
 #ifndef NOMINMAX
  #define NOMINMAX
 #endif
 #ifndef WIN32_LEAN_AND_MEAN
  #define WIN32_LEAN_AND_MEAN
 #endif
 #include <windows.h>
 #include <shellapi.h>
#else
 #include <unistd.h>
#endif

#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <iterator>
#include <thread>

namespace
{
    void say (const juce::String& line)
    {
        std::fputs ((line + "\n").toRawUTF8(), stdout);
        std::fflush (stdout);
    }

    /** This process's arguments, as UTF-8 (on Windows from the UTF-16 command line: the narrow argv
        would carry the code page's letters). */
    juce::StringArray arguments (int argc, char** argv)
    {
        juce::StringArray out;
       #if JUCE_WINDOWS
        juce::ignoreUnused (argc, argv);
        int count = 0;
        if (auto** wide = CommandLineToArgvW (GetCommandLineW(), &count))
        {
            for (int i = 1; i < count; ++i)
                out.add (juce::String (wide[i]));
            LocalFree (wide);
        }
       #else
        for (int i = 1; i < argc; ++i)
            out.add (juce::String::fromUTF8 (argv[i]));
       #endif
        return out;
    }

    juce::var whoami (const juce::StringArray& rest)
    {
        auto* o = new juce::DynamicObject();
        juce::Array<juce::var> args;
        for (const auto& a : rest)
            args.add (a);
        o->setProperty ("args", args);
        o->setProperty ("envPort", juce::SystemStats::getEnvironmentVariable ("STEMISTA_PORT", {}));
        // The variables that decide which Python runs and what it imports, and one the tests set
        // to see the host's others still arrive: each value, or null when it is not set.
        auto* env = new juce::DynamicObject();
        for (const auto* name : { "PYTHONHOME", "PYTHONPATH", "PYTHONSTARTUP", "VIRTUAL_ENV", "__PYVENV_LAUNCHER__", "PYTHONEXECUTABLE",
                                  "PYTHONNOUSERSITE", "PYTHONUNBUFFERED", "STEMISTA_PORT", "STEMISTA_TEST_KEPT" })
        {
            const auto value = juce::SystemStats::getEnvironmentVariable (name, "\x01unset");
            env->setProperty (name, value == "\x01unset" ? juce::var() : juce::var (value));
        }
        o->setProperty ("env", juce::var (env));
       #if JUCE_WINDOWS
        o->setProperty ("pid", (juce::int64) GetCurrentProcessId());
        o->setProperty ("consoleWindow", GetConsoleWindow() != nullptr);
        o->setProperty ("stdinIsNul", GetFileType (GetStdHandle (STD_INPUT_HANDLE)) == FILE_TYPE_CHAR);
        BOOL inJob = FALSE;
        IsProcessInJob (GetCurrentProcess(), nullptr, &inJob);
        o->setProperty ("inJob", inJob != FALSE);
       #else
        o->setProperty ("pid", (juce::int64) ::getpid());
        o->setProperty ("ppid", (juce::int64) ::getppid());
        o->setProperty ("sid", (juce::int64) ::getsid (0));
       #endif
        return juce::var (o);
    }

    /** The file a handle value names in this process, or "". */
    juce::String handlePath (const juce::String& value)
    {
       #if JUCE_WINDOWS
        const auto handle = reinterpret_cast<HANDLE> ((uintptr_t) value.getLargeIntValue());
        DWORD flags = 0;
        if (handle == nullptr || GetHandleInformation (handle, &flags) == 0 || GetFileType (handle) != FILE_TYPE_DISK)
            return {};
        wchar_t path[2048] = {};
        const auto n = GetFinalPathNameByHandleW (handle, path, (DWORD) std::size (path), FILE_NAME_NORMALIZED);
        return n > 0 && n < std::size (path) ? juce::String (path) : juce::String();
       #else
        juce::ignoreUnused (value);
        return {};
       #endif
    }
}

/** TestMain's `--fake-engine`: argv[1] is --fake-engine, argv[2] the port. */
int runFakeEngine (int argc, char** argv)
{
    const auto args = arguments (argc, argv);
    const int port = args[1].getIntValue();
    int dieAfterMs = -1;
    juce::StringArray rest;
    for (int i = 2; i < args.size(); ++i)
    {
        if (args[i] == "--die-after-ms" && i + 1 < args.size())
            dieAfterMs = args[++i].getIntValue();
        else
            rest.add (args[i]);
    }

    say ("stub engine " + juce::String (dieAfterMs >= 0 ? "die" : "serve") + " on " + juce::String (port));
    if (dieAfterMs >= 0)
    {
        std::this_thread::sleep_for (std::chrono::milliseconds (dieAfterMs));
        say ("boom: no model");
        return 1;
    }

    std::atomic<bool> quit { false };
    enginetest::FakeHttp server ([&] (const enginetest::Request& r) -> std::optional<std::string>
    {
        const auto send = [] (const juce::var& body) { return enginetest::reply (200, juce::JSON::toString (body, true).toStdString()); };
        if (r.path == "/whoami")
            return send (whoami (rest));
        if (r.path.rfind ("/handle/", 0) == 0)
        {
            auto* o = new juce::DynamicObject();
            o->setProperty ("path", handlePath (juce::String (r.path.substr (8))));
            return send (juce::var (o));
        }
        if (r.method == "POST")
        {
            if (r.path == "/quit")
                quit = true;
            return send (juce::JSON::parse (R"({"ok":true})"));
        }
        return send (juce::JSON::parse (R"({"version":"stub"})"));
    }, port);
    if (server.port != port)
    {
        say ("stub engine: port " + juce::String (port) + " is taken");
        return 1;
    }

    const auto until = std::chrono::steady_clock::now() + std::chrono::seconds (30);
    while (! quit && std::chrono::steady_clock::now() < until)
        std::this_thread::sleep_for (std::chrono::milliseconds (20));
    // The reply to /quit goes out first; then out at once, as os._exit does, threads and all.
    std::this_thread::sleep_for (std::chrono::milliseconds (50));
    std::fflush (stdout);
    std::_Exit (0);
}

/** TestMain's `--fake-host <port> <log>`. */
int runFakeHost (int argc, char** argv)
{
    const auto args = arguments (argc, argv);
    st::engine::Config config;
    config.python = juce::File::getSpecialLocation (juce::File::currentExecutableFile);
    config.args = { "--fake-engine", args[1] };
    config.port = args[1].getIntValue();
    const auto spawned = st::engine::spawnDetached (config, juce::File (args[2]));
    if (const auto* why = std::get_if<std::string> (&spawned))
    {
        say ("fake host: " + juce::String (*why));
        return 1;
    }
    return 0;
}
