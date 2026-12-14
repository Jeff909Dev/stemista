// The `engine` command's client and launcher: the engine's reply reaches the UI as it is, a silent
// engine times out, and an engine that is not running is started from engine.json, once, detached
// from the host. Every engine here is a fake on an ephemeral port: no test touches 9882. The engine
// the launcher starts is this test binary again (FakeEngine.cpp), so the same tests run on macOS
// and Windows.

#include "Test.h"

#include "FakeHttp.h"

#include "../src/engine/EngineClient.h"

#include <cstdint>

#if JUCE_WINDOWS
 #ifndef NOMINMAX
  #define NOMINMAX
 #endif
 #ifndef WIN32_LEAN_AND_MEAN
  #define WIN32_LEAN_AND_MEAN
 #endif
 #include <windows.h>
#else
 #include <unistd.h>
#endif

using namespace st::engine;
using namespace enginetest;

namespace
{
    double nowMs() { return juce::Time::getMillisecondCounterHiRes(); }

   #if JUCE_WINDOWS
    // Windows tries a refused connection to 127.0.0.1 again for about a second before it gives up,
    // where macOS answers at once: each /health check of an empty port costs that.
    constexpr double kAtOnceMs = 3000, kDiesWithinMs = 10000;
    const char* const kOnline = "this PC online";
   #else
    constexpr double kAtOnceMs = 1000, kDiesWithinMs = 5000;
    const char* const kOnline = "this Mac online";
   #endif

    std::string show (const juce::var& v) { return juce::JSON::toString (v, true).toStdString(); }

    std::string errorOf (const EngineClient::Result& r)
    {
        const auto* e = std::get_if<std::string> (&r);
        return e != nullptr ? *e : "<a reply, status " + std::to_string (std::get<EngineClient::Reply> (r).status) + ">";
    }

    EngineClient::Reply replyOf (const EngineClient::Result& r)
    {
        if (const auto* reply = std::get_if<EngineClient::Reply> (&r))
            return *reply;
        sttest::fail (__FILE__, __LINE__, "no reply: " + errorOf (r));
        return {};
    }

    /** A home of the test's own, under the scratch home TestMain set. */
    juce::File freshHome()
    {
        auto home = st::paths::home().getChildFile ("engine-" + juce::Uuid().toString().substring (0, 8));
        st::paths::support (home).createDirectory();
        return home;
    }

    juce::File configOf (const juce::File& home) { return st::paths::support (home).getChildFile ("engine.json"); }
    juce::File logOf (const juce::File& home) { return st::paths::logs (home).getChildFile ("engine.log"); }

    /** This test binary: the fake engine (FakeEngine.cpp). */
    juce::File self() { return juce::File::getSpecialLocation (juce::File::currentExecutableFile); }

    /** engine.json in `home` that starts the fake engine on `port`, or one that dies as it starts. */
    void writeStubConfig (const juce::File& home, int port, bool dies = false)
    {
        auto* o = new juce::DynamicObject();
        o->setProperty ("python", self().getFullPathName());
        juce::Array<juce::var> args { juce::var ("--fake-engine"), juce::var (juce::String (port)) };
        if (dies)
            args.addArray (juce::Array<juce::var> { juce::var ("--die-after-ms"), juce::var ("0") });
        o->setProperty ("args", args);
        o->setProperty ("port", port);
        configOf (home).replaceWithText (juce::JSON::toString (juce::var (o)));
    }

    EngineClient::Options options (const juce::File& home, int port)
    {
        EngineClient::Options o;
        o.home = home;
        o.port = port;
        o.startTimeoutMs = 20000;
        o.requestTimeoutMs = 5000;
        return o;
    }

    /** GET or POST `path` of the engine on `port`, its JSON; void when nothing answers. */
    juce::var ask (int port, const std::string& method, const std::string& path)
    {
        const auto r = st::http::request (port, method, path, {}, 3000, {});
        const auto* response = std::get_if<st::http::Response> (&r);
        return response != nullptr ? juce::JSON::parse (juce::String::fromUTF8 (response->body.data(), (int) response->body.size())) : juce::var();
    }

    /** /health answers within `ms`. */
    bool upWithin (int port, double ms)
    {
        for (const auto until = nowMs() + ms; nowMs() < until; std::this_thread::sleep_for (std::chrono::milliseconds (100)))
            if (ask (port, "GET", "/health")["version"] == juce::var ("stub"))
                return true;
        return false;
    }

    /** The engine on `port` quits. */
    void quit (int port)
    {
        st::http::request (port, "POST", "/quit", {}, 2000, {});
    }

    /** `pid` is gone within `ms`. */
    bool goneWithin (ProcessId pid, double ms)
    {
        for (const auto until = nowMs() + ms; nowMs() < until; std::this_thread::sleep_for (std::chrono::milliseconds (50)))
            if (! alive (pid))
                return true;
        return ! alive (pid);
    }
}

TEST_CASE ("engine: the engine's reply reaches the UI as it is, status and JSON, after one /health check")
{
    FakeHttp engine ([] (const Request& r) -> std::optional<std::string>
    {
        if (r.path == "/health")
            return reply (200, R"({"version":"0.1.0"})");
        if (r.path == "/jobs")
            return reply (422, R"({"error":"No YouTube link in the text","fix":"Paste a watch, youtu.be or shorts link"})");
        if (r.path == "/songs")   // chunked, as uvicorn may send it
            return std::string ("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n6\r\n{\"song\r\n7\r\ns\":[]}\r\n0\r\n\r\n");
        return std::string ("HTTP/1.1 204 No Content\r\n\r\n");
    });
    EngineClient client (options (freshHome(), engine.port));

    const auto job = replyOf (client.call ("POST", "/jobs", juce::JSON::parse (R"({"text":"hello","layout":4,"quality":"fast"})"), {}));
    CHECK_EQ (job.status, 422);
    CHECK_EQ (show (job.json), show (juce::JSON::parse (R"({"error":"No YouTube link in the text","fix":"Paste a watch, youtu.be or shorts link"})")));

    const auto songs = replyOf (client.call ("GET", "/songs", {}, {}));
    CHECK_EQ (songs.status, 200);
    CHECK_EQ (show (songs.json), show (juce::JSON::parse (R"({"songs":[]})")));

    const auto removed = replyOf (client.call ("DELETE", "/jobs/j1", {}, {}));
    CHECK_EQ (removed.status, 204);
    CHECK (removed.json.isVoid());

    const auto got = engine.received();
    CHECK_EQ (got.size(), (size_t) 4);
    if (got.size() == 4)
    {
        CHECK_EQ (got[0].path, std::string ("/health"));
        CHECK_EQ (got[1].method + " " + got[1].path, std::string ("POST /jobs"));
        CHECK_EQ (show (juce::JSON::parse (got[1].body)), show (juce::JSON::parse (R"({"text":"hello","layout":4,"quality":"fast"})")));
        CHECK_EQ (got[3].method + " " + got[3].path, std::string ("DELETE /jobs/j1"));
    }
    CHECK_EQ (client.launches(), 0);
}

TEST_CASE ("engine: a request the engine never answers fails at the timeout, and starts no engine")
{
    FakeHttp engine ([] (const Request& r) -> std::optional<std::string>
    {
        if (r.path == "/health")
            return reply (200, "{}");
        return std::nullopt;
    });
    auto o = options (freshHome(), engine.port);
    o.requestTimeoutMs = 400;
    EngineClient client (o);

    const auto start = nowMs();
    CHECK_EQ (errorOf (client.call ("GET", "/jobs", {}, {})), std::string ("The engine did not answer GET /jobs within 0.4 s."));
    const auto took = nowMs() - start;
    CHECK (took >= 380 && took < 2000);
    CHECK_EQ (client.launches(), 0);

    // A request in flight stops when its caller goes (the plugin closing).
    o.requestTimeoutMs = 60000;
    EngineClient patient (o);
    const auto cancelAt = nowMs() + 200;
    const auto cancelledStart = nowMs();
    CHECK_EQ (errorOf (patient.call ("GET", "/jobs", {}, [&] { return nowMs() > cancelAt; })), std::string ("Cancelled"));
    CHECK (nowMs() - cancelledStart < 1500);
}

TEST_CASE ("engine: with nothing on the port and no engine.json, it fails at once and says how to fix it")
{
    const auto home = freshHome();
    EngineClient client (options (home, deadPort()));
    const auto start = nowMs();
    const auto error = errorOf (client.call ("GET", "/health", {}, {}));
    CHECK_EQ (error, "Stemista's engine is not set up: " + configOf (home).getFullPathName().toStdString()
                         + " is missing. Run the Stemista installer again, with " + kOnline + ".");
    CHECK (nowMs() - start < kAtOnceMs);
    CHECK_EQ (client.launches(), 0);
    CHECK (! client.starting());
}

TEST_CASE ("engine: nothing on the port starts the engine of engine.json once for every waiting request, detached from the host, and again when it stops")
{
    const auto home = freshHome();
    const int port = deadPort();
    writeStubConfig (home, port);
    EngineClient client (options (home, deadPort()));   // engine.json's port wins

    std::atomic<bool> done { false }, sawStarting { false };
    std::thread watch ([&] {
        while (! done)
        {
            sawStarting = sawStarting || client.starting();
            std::this_thread::sleep_for (std::chrono::milliseconds (5));
        }
    });
    std::vector<EngineClient::Result> results (3);
    std::vector<std::thread> callers;
    for (auto& r : results)
        callers.emplace_back ([&client, &r] { r = client.call ("GET", "/health", {}, {}); });
    for (auto& t : callers)
        t.join();
    done = true;
    watch.join();

    for (const auto& r : results)
    {
        CHECK_EQ (replyOf (r).status, 200);
        CHECK_EQ (replyOf (r).json["version"].toString(), juce::String ("stub"));
    }
    CHECK_EQ (client.launches(), 1);
    CHECK (sawStarting.load());
    CHECK (! client.starting());

    const auto me = replyOf (client.call ("GET", "/whoami", {}, {})).json;
   #if JUCE_WINDOWS
    // Detached: no console window, nothing to read from (NUL).
    CHECK (! (bool) me["consoleWindow"]);
    CHECK ((bool) me["stdinIsNul"]);
   #else
    // Detached: launchd's child, not the host's, in a session of its own.
    CHECK_EQ ((int) me["ppid"], 1);
    CHECK ((int) me["sid"] != (int) ::getsid (0));
   #endif
    // The engine is told the port engine.json names, the one this client asks.
    CHECK_EQ (me["envPort"].toString(), juce::String (port));
    const auto log = logOf (home).loadFileAsString();
    CHECK (log.contains ("Stemista starts the engine on port " + juce::String (port)));
    CHECK (log.contains ("stub engine serve on " + juce::String (port)));

    // It stops; the next request starts it again.
    CHECK_EQ (replyOf (client.call ("POST", "/quit", {}, {})).status, 200);
    std::this_thread::sleep_for (std::chrono::milliseconds (300));
    CHECK_EQ (replyOf (client.call ("GET", "/health", {}, {})).status, 200);
    CHECK_EQ (client.launches(), 2);
    client.call ("POST", "/quit", {}, {});
}

TEST_CASE ("engine: an engine that dies as it starts fails the request at once with its last words")
{
    const auto home = freshHome();
    writeStubConfig (home, deadPort(), true);
    EngineClient client (options (home, deadPort()));
    const auto start = nowMs();
    const auto error = errorOf (client.call ("GET", "/health", {}, {}));
    CHECK_EQ (error, "The engine stopped while it started: boom: no model. Its log: " + logOf (home).getFullPathName().toStdString());
    CHECK (nowMs() - start < kDiesWithinMs);
    CHECK_EQ (client.launches(), 1);
    CHECK (! client.starting());
}

TEST_CASE ("engine: an engine.json the installer left with an error says it at once, as it is, and starts nothing")
{
    const auto home = freshHome();
    const auto why = std::string ("Stemista's engine needs a Mac with Apple silicon and macOS 15 or later.");
    configOf (home).replaceWithText (R"({"error": ")" + juce::String (why) + R"("})");
    EngineClient client (options (home, deadPort()));
    const auto start = nowMs();
    CHECK_EQ (errorOf (client.call ("GET", "/health", {}, {})), why);
    CHECK (nowMs() - start < kAtOnceMs);
    CHECK_EQ (client.launches(), 0);
    CHECK (! client.starting());

    // engine.json whose Python is gone (a venv removed by hand): the same, with the way out.
    auto* o = new juce::DynamicObject();
    o->setProperty ("python", st::paths::support (home).getChildFile ("engine-venv/bin/python").getFullPathName());
    o->setProperty ("args", juce::Array<juce::var> { "-m", "stemista_engine" });
    configOf (home).replaceWithText (juce::JSON::toString (juce::var (o)));
    CHECK (errorOf (client.call ("GET", "/health", {}, {})).find ("The engine's Python is missing") == 0);
}

TEST_CASE ("engine: engine.json with a byte order mark and a Python under a home with a space and non-ASCII letters reads as it is")
{
    const auto home = freshHome().getChildFile (juce::String::fromUTF8 ("Jos\xc3\xa9 \xc3\x91"));
    const auto python = st::paths::support (home).getChildFile ("engine-venv/bin/python");
    python.getParentDirectory().createDirectory();
    python.replaceWithText ("#!/bin/sh\n");
    python.setExecutePermission (true);
    // As PowerShell 5.1 writes it: UTF-8 with a byte order mark, the letters as they are.
    const std::string bytes = "\xef\xbb\xbf{\"python\": \"" + python.getFullPathName().replace ("\\", "\\\\").toStdString()
                            + "\", \"args\": [\"-m\", \"stemista_engine\"], \"port\": 9890}";
    configOf (home).replaceWithData (bytes.data(), bytes.size());
    const auto read = readConfig (configOf (home));
    const auto* config = std::get_if<Config> (&read);
    CHECK (config != nullptr);
    if (config == nullptr)
        return sttest::fail (__FILE__, __LINE__, std::get<std::string> (read));
    CHECK_EQ (config->python.getFullPathName(), python.getFullPathName());
    CHECK (config->python.getFullPathName().contains (juce::String::fromUTF8 ("Jos\xc3\xa9 \xc3\x91")));
    CHECK_EQ (config->args.joinIntoString (" "), juce::String ("-m stemista_engine"));
    CHECK_EQ (config->port, 9890);
}

namespace
{
    /** Sets (or, with no value, removes) a variable of this process's environment. */
    void setVariable (const char* name, const char* value)
    {
       #if JUCE_WINDOWS
        _wputenv_s (juce::String (name).toWideCharPointer(), value != nullptr ? juce::String::fromUTF8 (value).toWideCharPointer() : L"");
       #else
        if (value != nullptr)
            ::setenv (name, value, 1);
        else
            ::unsetenv (name);
       #endif
    }
}

TEST_CASE ("engine: the engine gets none of the host's Python settings, no user site-packages, and the rest of the host's environment")
{
    // A host started from a shell with another Python's settings, or a PC with PYTHONHOME set for
    // an old Python: the engine's Python must not read them, or it fails as it starts.
    const auto home = freshHome();
    const auto log = logOf (home);
    log.getParentDirectory().createDirectory();
    const std::vector<std::pair<const char*, const char*>> host {
        { "PYTHONHOME", "/opt/python27" }, { "PYTHONPATH", "/opt/site" }, { "PYTHONSTARTUP", "/opt/startup.py" },
        { "VIRTUAL_ENV", "/opt/venv" }, { "__PYVENV_LAUNCHER__", "/opt/venv/bin/python" }, { "PYTHONEXECUTABLE", "/opt/python" },
        { "PYTHONNOUSERSITE", "0" }, { "PYTHONUNBUFFERED", "0" }, { "STEMISTA_PORT", "1" }, { "STEMISTA_TEST_KEPT", "kept" } };
    for (const auto& [name, value] : host)
        setVariable (name, value);
    const int port = deadPort();
    Config config;
    config.python = self();
    config.args = { "--fake-engine", juce::String (port) };
    config.port = port;
    const auto spawned = spawnDetached (config, log);
    for (const auto& [name, value] : host)
        setVariable (name, nullptr);
    const auto* pid = std::get_if<ProcessId> (&spawned);
    CHECK (pid != nullptr);
    if (pid == nullptr)
        return sttest::fail (__FILE__, __LINE__, std::get<std::string> (spawned));
    CHECK (upWithin (port, 20000));
    const auto env = ask (port, "GET", "/whoami")["env"];
    for (const auto* gone : { "PYTHONHOME", "PYTHONPATH", "PYTHONSTARTUP", "VIRTUAL_ENV", "__PYVENV_LAUNCHER__", "PYTHONEXECUTABLE" })
        if (! env[gone].isVoid())
            sttest::fail (__FILE__, __LINE__, std::string (gone) + " reached the engine: " + env[gone].toString().toStdString());
    CHECK_EQ (env["PYTHONNOUSERSITE"].toString(), juce::String ("1"));
    CHECK_EQ (env["PYTHONUNBUFFERED"].toString(), juce::String ("1"));
    CHECK_EQ (env["STEMISTA_PORT"].toString(), juce::String (port));
    CHECK_EQ (env["STEMISTA_TEST_KEPT"].toString(), juce::String ("kept"));
    quit (port);
    CHECK (goneWithin (*pid, 5000));
}

TEST_CASE ("engine: the variables the engine never gets from the host are Python's own and the ones it sets itself, by name as the OS compares names")
{
    for (const auto* dropped : { "PYTHONHOME", "PYTHONPATH", "PYTHONSTARTUP", "VIRTUAL_ENV", "__PYVENV_LAUNCHER__", "PYTHONEXECUTABLE",
                                 "PYTHONUNBUFFERED", "PYTHONNOUSERSITE", "STEMISTA_PORT" })
        CHECK (engineDropsVariable (dropped));
    for (const auto* kept : { "PATH", "HOME", "STEMISTA_HOME", "PYTHONIOENCODING", "PYTHONHOMEX", "TMPDIR", "" })
        CHECK (! engineDropsVariable (kept));
    // Windows compares names regardless of case; Python on macOS does not.
   #if JUCE_WINDOWS
    CHECK (engineDropsVariable ("PythonPath"));
   #else
    CHECK (! engineDropsVariable ("PythonPath"));
   #endif
    CHECK_EQ (engineVariables (9890).joinIntoString (" "), juce::String ("PYTHONUNBUFFERED=1 PYTHONNOUSERSITE=1 STEMISTA_PORT=9890"));
}

TEST_CASE ("paths: STEMISTA_HOME stands in for the home when it starts with ~ or is absolute as the engine's Python reads it; anything else leaves the real home")
{
    const juce::File real (sttest::onDisk ("/home/ana"));
    const auto from = [&real] (const char* value) { return st::paths::homeFrom (juce::String::fromUTF8 (value), real).getFullPathName(); };
    const auto in = [&real] (const char* relative) { return real.getChildFile (relative).getFullPathName(); };
    const auto as = [] (const char* path) { return juce::File (juce::String::fromUTF8 (path)).getFullPathName(); };
    CHECK_EQ (from (""), real.getFullPathName());
    CHECK_EQ (from ("~"), real.getFullPathName());
    CHECK_EQ (from ("~/scratch/h"), in ("scratch/h"));
    CHECK_EQ (from ("~\\scratch\\h"), in ("scratch/h"));
    CHECK_EQ (from ("~//scratch//h/"), in ("scratch/h"));
    CHECK_EQ (from ("scratch/h"), real.getFullPathName());
    CHECK_EQ (from ("~bea/h"), real.getFullPathName());   // another user's home: not read
   #if JUCE_WINDOWS
    CHECK_EQ (from ("C:\\tmp\\scratch home"), as ("C:\\tmp\\scratch home"));
    CHECK_EQ (from ("d:/tmp/scratch"), as ("d:/tmp/scratch"));
    CHECK_EQ (from ("\\\\server\\share\\h"), as ("\\\\server\\share\\h"));
    // Rooted but with no drive, a drive with no root, a server with no share: not absolute to Python.
    CHECK_EQ (from ("\\home\\me"), real.getFullPathName());
    CHECK_EQ (from ("/home/me"), real.getFullPathName());
    CHECK_EQ (from ("C:home"), real.getFullPathName());
    CHECK_EQ (from ("\\\\server"), real.getFullPathName());
   #else
    CHECK_EQ (from ("/tmp/scratch home"), as ("/tmp/scratch home"));
    CHECK_EQ (from ("C:\\tmp"), real.getFullPathName());
   #endif
}

TEST_CASE ("engine: an argument of a Windows command line is quoted only when it must be, its quotes and the backslashes before them escaped")
{
    const auto quoted = [] (const char* utf8) { return windowsArgument (juce::String::fromUTF8 (utf8)).toStdString(); };
    CHECK_EQ (quoted ("-m"), std::string ("-m"));
    CHECK_EQ (quoted (""), std::string (R"("")"));
    CHECK_EQ (quoted (R"(C:\Users\Ana\engine-venv\Scripts\python.exe)"), std::string (R"(C:\Users\Ana\engine-venv\Scripts\python.exe)"));
    CHECK_EQ (quoted ("C:\\Users\\Jos\xc3\xa9 \xc3\x91\\python.exe"), std::string ("\"C:\\Users\\Jos\xc3\xa9 \xc3\x91\\python.exe\""));
    CHECK_EQ (quoted (R"(say "hi")"), std::string (R"("say \"hi\"")"));
    CHECK_EQ (quoted (R"(a\"b)"), std::string (R"("a\\\"b")"));
    CHECK_EQ (quoted (R"(C:\a dir\)"), std::string (R"("C:\a dir\\")"));
    CHECK_EQ (quoted (R"(C:\no-space\)"), std::string (R"(C:\no-space\)"));
    CHECK_EQ (quoted ("tab\there"), std::string ("\"tab\there\""));
}

#if JUCE_WINDOWS

namespace
{
    /** `pid` is in `job`. */
    bool inJob (ProcessId pid, HANDLE job)
    {
        const auto process = OpenProcess (PROCESS_QUERY_LIMITED_INFORMATION, FALSE, (DWORD) pid);
        BOOL in = FALSE;
        if (process != nullptr)
        {
            IsProcessInJob (process, job, &in);
            CloseHandle (process);
        }
        return in != FALSE;
    }
}

TEST_CASE ("engine (Windows): spawnDetached starts the engine from a folder with a space and an accent, hidden, its words in a log under such a folder, its arguments as they were, and none of the host's handles")
{
    const auto home = freshHome();
    const auto exe = home.getChildFile (juce::String::fromUTF8 ("Engine \xc3\xa9 \xc3\x91/python.exe"));
    exe.getParentDirectory().createDirectory();
    CHECK (self().copyFileTo (exe));
    const auto log = home.getChildFile (juce::String::fromUTF8 ("Logs \xc3\xa9/engine.log"));
    log.getParentDirectory().createDirectory();

    // A handle of the host's own, inheritable as many hosts leave theirs: it must not reach the engine.
    const auto hostFile = home.getChildFile ("host-file.txt");
    SECURITY_ATTRIBUTES inheritable { sizeof (SECURITY_ATTRIBUTES), nullptr, TRUE };
    const HANDLE hostHandle = CreateFileW (hostFile.getFullPathName().toWideCharPointer(), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                           &inheritable, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    CHECK (hostHandle != INVALID_HANDLE_VALUE);

    const int port = deadPort();
    juce::StringArray words;
    for (const auto* word : { "two words", R"(say "hi")", R"(C:\a dir\ends\)", "Jos\xc3\xa9 \xc3\x91", "" })
        words.add (juce::String::fromUTF8 (word));
    Config config;
    config.python = exe;
    config.args = { "--fake-engine", juce::String (port) };
    config.args.addArray (words);
    config.port = port;
    const auto spawned = spawnDetached (config, log);
    const auto* pid = std::get_if<ProcessId> (&spawned);
    CHECK (pid != nullptr);
    if (pid == nullptr)
    {
        CloseHandle (hostHandle);
        return sttest::fail (__FILE__, __LINE__, std::get<std::string> (spawned));
    }
    CHECK (alive (*pid));
    CHECK (upWithin (port, 20000));

    const auto me = ask (port, "GET", "/whoami");
    CHECK_EQ ((juce::int64) me["pid"], *pid);
    juce::StringArray got;
    if (const auto* a = me["args"].getArray())
        for (const auto& w : *a)
            got.add (w.toString());
    CHECK_EQ (got.joinIntoString ("|"), words.joinIntoString ("|"));
    CHECK_EQ (got.size(), words.size());
    CHECK (! (bool) me["consoleWindow"]);
    CHECK ((bool) me["stdinIsNul"]);
    CHECK_EQ (me["envPort"].toString(), juce::String (port));
    const auto leaked = ask (port, "GET", "/handle/" + std::to_string ((std::uintptr_t) hostHandle))["path"].toString();
    CHECK (! leaked.containsIgnoreCase ("host-file.txt"));
    CHECK (log.loadFileAsString().contains ("stub engine serve on " + juce::String (port)));

    quit (port);
    CHECK (goneWithin (*pid, 5000));
    CloseHandle (hostHandle);
}

TEST_CASE ("engine (Windows): a host whose job kills its processes as it quits leaves the engine running; a job that allows no breakaway keeps the engine, which then goes with the host")
{
    // The job this test runs in, if the runner made one: a breakaway needs every job above to allow it.
    BOOL already = FALSE;
    IsProcessInJob (GetCurrentProcess(), nullptr, &already);
    bool outerAllows = true;
    if (already)
    {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION outer {};
        QueryInformationJobObject (nullptr, JobObjectExtendedLimitInformation, &outer, sizeof (outer), nullptr);
        outerAllows = (outer.BasicLimitInformation.LimitFlags & (JOB_OBJECT_LIMIT_BREAKAWAY_OK | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK)) != 0;
        std::cout << "  this run is in a job already, which " << (outerAllows ? "allows" : "allows no") << " breakaway\n";
    }

    for (const bool breakawayOk : { true, false })
    {
        // The host's job: its processes go when its last handle closes, as the host quits.
        const HANDLE job = CreateJobObjectW (nullptr, nullptr);
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits {};
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | (breakawayOk ? JOB_OBJECT_LIMIT_BREAKAWAY_OK : 0);
        CHECK (SetInformationJobObject (job, JobObjectExtendedLimitInformation, &limits, sizeof (limits)));

        // The host: this binary, put in the job before it runs, starts the engine and quits.
        const auto home = freshHome();
        const auto log = logOf (home);
        log.getParentDirectory().createDirectory();
        const int port = deadPort();
        auto line = (windowsArgument (self().getFullPathName()) + " --fake-host " + juce::String (port) + " " + windowsArgument (log.getFullPathName())).toStdString();
        std::wstring commandLine = juce::String::fromUTF8 (line.c_str()).toWideCharPointer();
        STARTUPINFOW startup { sizeof (STARTUPINFOW) };
        PROCESS_INFORMATION host {};
        const bool created = CreateProcessW (self().getFullPathName().toWideCharPointer(), commandLine.data(), nullptr, nullptr, FALSE,
                                             CREATE_SUSPENDED | CREATE_NO_WINDOW, nullptr, nullptr, &startup, &host) != 0;
        CHECK (created);
        if (! created)
        {
            CloseHandle (job);
            continue;
        }
        CHECK (AssignProcessToJobObject (job, host.hProcess));
        ResumeThread (host.hThread);
        CHECK (WaitForSingleObject (host.hProcess, 20000) == WAIT_OBJECT_0);
        DWORD hostExit = 1;
        GetExitCodeProcess (host.hProcess, &hostExit);
        CHECK_EQ ((int) hostExit, 0);
        CloseHandle (host.hThread);
        CloseHandle (host.hProcess);

        CHECK (upWithin (port, 20000));
        const auto pid = (ProcessId) (juce::int64) ask (port, "GET", "/whoami")["pid"];
        const bool escapes = breakawayOk && outerAllows;
        CHECK_EQ (inJob (pid, job), ! escapes);

        // The host has quit; its job goes.
        CloseHandle (job);
        if (escapes)
        {
            std::this_thread::sleep_for (std::chrono::milliseconds (300));
            CHECK (alive (pid));
            CHECK (upWithin (port, 2000));
            quit (port);
        }
        CHECK (goneWithin (pid, 5000));
        CHECK (log.loadFileAsString().contains ("stub engine serve on " + juce::String (port)));
    }
}

#endif
