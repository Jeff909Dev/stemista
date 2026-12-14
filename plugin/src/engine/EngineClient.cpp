#include "EngineClient.h"

#if JUCE_WINDOWS
 #ifndef NOMINMAX
  #define NOMINMAX
 #endif
 #ifndef WIN32_LEAN_AND_MEAN
  #define WIN32_LEAN_AND_MEAN
 #endif
 #include <windows.h>
#else
 #include <crt_externs.h>
 #include <fcntl.h>
 #include <signal.h>
 #include <spawn.h>
 #include <sys/wait.h>
 #include <unistd.h>
#endif

#include <algorithm>
#include <cerrno>
#include <cstddef>
#include <cstring>
#include <cwchar>
#include <thread>
#include <vector>

namespace st::engine
{

namespace
{
    constexpr int kPollMs = 250;
   #if JUCE_WINDOWS
    const char* const kReinstall = " Run the " STEMISTA_NAME " installer again, with this PC online.";
   #else
    const char* const kReinstall = " Run the " STEMISTA_NAME " installer again, with this Mac online.";
   #endif

    double nowMs() { return juce::Time::getMillisecondCounterHiRes(); }

    juce::String seconds (int ms) { return juce::String (ms / 1000.0, ms % 1000 == 0 ? 0 : 1) + " s"; }

    /** The last line the engine wrote to its log, for an error that has to say why it stopped. */
    juce::String lastLine (const juce::File& log)
    {
        juce::StringArray lines;
        lines.addLines (log.loadFileAsString());
        lines.removeEmptyStrings();
        return lines.isEmpty() ? juce::String ("(nothing)") : lines[lines.size() - 1].trim().substring (0, 300);
    }

   #if JUCE_WINDOWS
    /** A handle closed when it goes. */
    struct Handle
    {
        HANDLE h = INVALID_HANDLE_VALUE;
        ~Handle()
        {
            if (valid())
                CloseHandle (h);
        }
        bool valid() const { return h != nullptr && h != INVALID_HANDLE_VALUE; }
    };

    /** Windows' own words for an error code, and the code. */
    std::string windowsError (DWORD code)
    {
        wchar_t* text = nullptr;
        FormatMessageW (FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS, nullptr, code,
                        MAKELANGID (LANG_NEUTRAL, SUBLANG_DEFAULT), reinterpret_cast<LPWSTR> (&text), 0, nullptr);
        const auto words = text != nullptr ? juce::String (text).trim().trimCharactersAtEnd (".") : juce::String ("unknown error");
        if (text != nullptr)
            LocalFree (text);
        return words.toStdString() + " (error " + std::to_string (code) + ")";
    }

    /** `log` opened to append, shared with every other writer (an engine still running keeps it open:
        JUCE's own FileOutputStream would refuse). FILE_APPEND_DATA alone puts each write at the end,
        as O_APPEND does. */
    HANDLE openToAppend (const juce::File& log, SECURITY_ATTRIBUTES* security)
    {
        return CreateFileW (log.getFullPathName().toWideCharPointer(), FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                            security, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    }

    /** The engine's environment (engineDropsVariable, engineVariables) as CreateProcessW takes it:
        NAME=value strings sorted by name regardless of case, as Windows keeps them, each ended by a
        NUL, then one more NUL. */
    std::wstring environmentBlock (int port)
    {
        // Names start after a leading '=' (the hidden per-drive folders, "=C:=C:\...").
        const auto nameOf = [] (const std::wstring& v) { return v.substr (0, v.find (L'=', 1)); };
        std::vector<std::wstring> vars;
        if (auto* block = GetEnvironmentStringsW())
        {
            for (const wchar_t* e = block; *e != 0; e += std::wcslen (e) + 1)
                if (std::wstring entry (e); ! engineDropsVariable (juce::String (nameOf (entry).c_str())))
                    vars.push_back (std::move (entry));
            FreeEnvironmentStringsW (block);
        }
        for (const auto& v : engineVariables (port))
            vars.push_back (v.toWideCharPointer());
        std::stable_sort (vars.begin(), vars.end(), [&nameOf] (const std::wstring& a, const std::wstring& b)
        {
            const auto na = nameOf (a), nb = nameOf (b);
            return CompareStringOrdinal (na.c_str(), (int) na.size(), nb.c_str(), (int) nb.size(), TRUE) == CSTR_LESS_THAN;
        });
        std::wstring out;
        for (const auto& v : vars)
        {
            out += v;
            out.push_back (L'\0');
        }
        out.push_back (L'\0');
        return out;
    }

    void appendToLog (const juce::File& log, const juce::String& text)
    {
        const Handle out { openToAppend (log, nullptr) };
        if (! out.valid())
            return;
        const auto bytes = text.replace ("\n", "\r\n").toStdString();
        DWORD written = 0;
        WriteFile (out.h, bytes.data(), (DWORD) bytes.size(), &written, nullptr);
    }
   #else
    void appendToLog (const juce::File& log, const juce::String& text)
    {
        log.appendText (text);
    }
   #endif
}

bool engineDropsVariable (const juce::String& name)
{
    static const char* const dropped[] { "PYTHONHOME", "PYTHONPATH", "PYTHONSTARTUP", "VIRTUAL_ENV", "__PYVENV_LAUNCHER__", "PYTHONEXECUTABLE",
                                         "PYTHONUNBUFFERED", "PYTHONNOUSERSITE", "STEMISTA_PORT" };
    for (const auto* d : dropped)
       #if JUCE_WINDOWS
        if (name.equalsIgnoreCase (d))
       #else
        if (name == d)
       #endif
            return true;
    return false;
}

juce::StringArray engineVariables (int port)
{
    return { "PYTHONUNBUFFERED=1", "PYTHONNOUSERSITE=1", "STEMISTA_PORT=" + juce::String (port) };
}

juce::String windowsArgument (const juce::String& argument)
{
    const auto arg = argument.toStdString();
    if (! arg.empty() && arg.find_first_of (" \t\n\v\"") == std::string::npos)
        return argument;
    std::string out (1, '"');
    size_t backslashes = 0;
    for (const char c : arg)
    {
        if (c == '\\')
        {
            ++backslashes;
            continue;
        }
        // Backslashes are themselves unless a quote follows them: then each is doubled, and the
        // quote escaped with one more.
        out.append (c == '"' ? backslashes * 2 + 1 : backslashes, '\\');
        out.push_back (c);
        backslashes = 0;
    }
    // Before the closing quote too.
    out.append (backslashes * 2, '\\');
    out.push_back ('"');
    return juce::String::fromUTF8 (out.c_str());
}

#if JUCE_WINDOWS

bool alive (ProcessId pid)
{
    if (pid <= 0)
        return false;
    const Handle process { OpenProcess (PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, (DWORD) pid) };
    if (! process.valid())
        return GetLastError() == ERROR_ACCESS_DENIED;   // there, but not ours to open
    return WaitForSingleObject (process.h, 0) == WAIT_TIMEOUT;
}

std::variant<ProcessId, std::string> spawnDetached (const Config& config, const juce::File& log)
{
    const auto failed = [] (const std::string& what, DWORD code) { return "Could not start the engine: " + what + ": " + windowsError (code); };

    // The only handles the engine gets: NUL for its input, the log for its output and errors.
    SECURITY_ATTRIBUTES inheritable { sizeof (SECURITY_ATTRIBUTES), nullptr, TRUE };
    const Handle nul { CreateFileW (L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &inheritable, OPEN_EXISTING, 0, nullptr) };
    if (! nul.valid())
        return failed ("no NUL", GetLastError());
    const Handle out { openToAppend (log, &inheritable) };
    if (! out.valid())
    {
        const auto code = GetLastError();
        return failed ("cannot write " + log.getFullPathName().toStdString(), code);
    }

    SIZE_T size = 0;
    InitializeProcThreadAttributeList (nullptr, 1, 0, &size);
    std::vector<std::byte> storage (size);
    auto* attributes = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST> (storage.data());
    if (! InitializeProcThreadAttributeList (attributes, 1, 0, &size))
        return failed ("no attribute list", GetLastError());
    const struct DeleteList
    {
        LPPROC_THREAD_ATTRIBUTE_LIST list;
        ~DeleteList() { DeleteProcThreadAttributeList (list); }
    } deleteList { attributes };
    HANDLE inherited[] { nul.h, out.h };
    if (! UpdateProcThreadAttribute (attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited, sizeof (inherited), nullptr, nullptr))
        return failed ("no handle list", GetLastError());

    STARTUPINFOEXW startup {};
    startup.StartupInfo.cb = sizeof (startup);
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = nul.h;
    startup.StartupInfo.hStdOutput = out.h;
    startup.StartupInfo.hStdError = out.h;
    startup.lpAttributeList = attributes;

    // UTF-16 throughout: a home such as C:\Users\José Ñ reaches the engine as it is.
    const std::wstring python = config.python.getFullPathName().toWideCharPointer();
    juce::String commandLine = windowsArgument (config.python.getFullPathName());
    for (const auto& a : config.args)
        commandLine << " " << windowsArgument (a);
    auto environment = environmentBlock (config.port);
    // The log's folder, not the host's: a process keeps its working folder from being removed.
    const std::wstring workingFolder = log.getParentDirectory().getFullPathName().toWideCharPointer();

    PROCESS_INFORMATION process {};
    // No console window, ever; out of the host's Ctrl+C; the environment above.
    const DWORD flags = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT;
    const auto start = [&] (DWORD extra) -> DWORD
    {
        std::wstring line = commandLine.toWideCharPointer();   // CreateProcessW may write into it
        if (CreateProcessW (python.c_str(), line.data(), nullptr, nullptr, TRUE, flags | extra, environment.data(), workingFolder.c_str(),
                            &startup.StartupInfo, &process) != 0)
            return ERROR_SUCCESS;
        return GetLastError();
    };
    // Out of the host's job, so a host that kills its job's processes as it quits leaves the engine
    // running; a job that allows no breakaway keeps it, and the engine then goes with the host.
    auto error = start (CREATE_BREAKAWAY_FROM_JOB);
    if (error == ERROR_ACCESS_DENIED)
        error = start (0);
    if (error != ERROR_SUCCESS)
        return failed ("CreateProcess " + config.python.getFullPathName().toStdString(), error);
    CloseHandle (process.hThread);
    CloseHandle (process.hProcess);
    return (ProcessId) process.dwProcessId;
}

#else

bool alive (ProcessId pid) { return pid > 0 && (::kill ((pid_t) pid, 0) == 0 || errno == EPERM); }

std::variant<ProcessId, std::string> spawnDetached (const Config& config, const juce::File& log)
{
    int pipeFds[2];
    if (::pipe (pipeFds) != 0)
        return std::string ("Could not start the engine: no pipe (") + std::strerror (errno) + ")";
    // Another child the host starts meanwhile must not hold the pipe open.
    ::fcntl (pipeFds[0], F_SETFD, FD_CLOEXEC);
    ::fcntl (pipeFds[1], F_SETFD, FD_CLOEXEC);

    // $0 is a name for ps; "$@" the engine. Its pid comes back on descriptor 3, which it does not keep.
    std::vector<std::string> argv { "/bin/sh", "-c", "\"$@\" 3>&- & echo $! >&3", "stemista-engine", config.python.getFullPathName().toStdString() };
    for (const auto& a : config.args)
        argv.push_back (a.toStdString());
    std::vector<char*> argvPtrs;
    for (auto& a : argv)
        argvPtrs.push_back (a.data());
    argvPtrs.push_back (nullptr);

    // The host's environment but Python's settings (engineDropsVariable), with engineVariables.
    std::vector<std::string> env;
    for (char** e = *_NSGetEnviron(); e != nullptr && *e != nullptr; ++e)
    {
        const char* equals = std::strchr (*e, '=');
        if (! engineDropsVariable (juce::String::fromUTF8 (*e, equals != nullptr ? (int) (equals - *e) : (int) std::strlen (*e))))
            env.emplace_back (*e);
    }
    for (const auto& v : engineVariables (config.port))
        env.push_back (v.toStdString());
    std::vector<char*> envPtrs;
    for (auto& e : env)
        envPtrs.push_back (e.data());
    envPtrs.push_back (nullptr);

    posix_spawn_file_actions_t files;
    posix_spawn_file_actions_init (&files);
    posix_spawn_file_actions_addopen (&files, 0, "/dev/null", O_RDONLY, 0);
    posix_spawn_file_actions_addopen (&files, 1, log.getFullPathName().toRawUTF8(), O_WRONLY | O_CREAT | O_APPEND, 0644);
    posix_spawn_file_actions_adddup2 (&files, 1, 2);
    posix_spawn_file_actions_adddup2 (&files, pipeFds[1], 3);

    posix_spawnattr_t attr;
    posix_spawnattr_init (&attr);
    sigset_t none, all;
    sigemptyset (&none);
    sigfillset (&all);
    posix_spawnattr_setsigmask (&attr, &none);
    posix_spawnattr_setsigdefault (&attr, &all);
    // A session of its own (no signal of the host's process group reaches it), and only the
    // descriptors above: none of the host's open files or sockets.
    posix_spawnattr_setflags (&attr, POSIX_SPAWN_SETSID | POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF);

    pid_t shell = 0;
    const int spawned = ::posix_spawn (&shell, "/bin/sh", &files, &attr, argvPtrs.data(), envPtrs.data());
    posix_spawn_file_actions_destroy (&files);
    posix_spawnattr_destroy (&attr);
    ::close (pipeFds[1]);
    if (spawned != 0)
    {
        ::close (pipeFds[0]);
        return std::string ("Could not start the engine: ") + std::strerror (spawned);
    }

    std::string pidText;
    char buffer[32];
    for (ssize_t n; (n = ::read (pipeFds[0], buffer, sizeof (buffer))) != 0;)
        if (n > 0)
            pidText.append (buffer, (size_t) n);
        else if (errno != EINTR)
            break;
    ::close (pipeFds[0]);
    int status = 0;
    while (::waitpid (shell, &status, 0) < 0 && errno == EINTR) {}

    const auto pid = (pid_t) std::atoi (pidText.c_str());
    if (pid <= 0)
        return std::string ("Could not start the engine: /bin/sh gave no pid");
    return pid;
}

#endif

std::variant<Config, std::string> readConfig (const juce::File& file)
{
    const auto path = file.getFullPathName().toStdString();
    if (! file.existsAsFile())
        return std::string (STEMISTA_NAME "'s engine is not set up: ") + path + " is missing." + kReinstall;
    juce::var parsed;
    if (juce::JSON::parse (file.loadFileAsString(), parsed).failed() || parsed.getDynamicObject() == nullptr)
        return path + " is not valid JSON." + kReinstall;
    // The installer could not set the engine up on this computer, and says why.
    if (const auto& error = parsed["error"]; error.isString() && error.toString().trim().isNotEmpty())
        return error.toString().trim().toStdString();

    Config config;
    const auto python = parsed["python"].toString();
    if (! parsed["python"].isString() || ! juce::File::isAbsolutePath (python) || ! juce::File (python).existsAsFile()
       #if ! JUCE_WINDOWS
        || ::access (python.toRawUTF8(), X_OK) != 0
       #endif
        )
        return "The engine's Python is missing: " + (python.isEmpty() ? std::string ("engine.json names none") : python.toStdString()) + "." + kReinstall;
    config.python = juce::File (python);

    if (const auto* args = parsed["args"].getArray())
        for (const auto& a : *args)
            config.args.add (a.toString());
    if (const auto& port = parsed["port"]; ! port.isVoid())
    {
        if (! (port.isInt() || port.isInt64()) || (int) port <= 0 || (int) port > 65535)
            return path + " names no valid port." + kReinstall;
        config.port = (int) port;
    }
    return config;
}

EngineClient::EngineClient (Options o) : opts (std::move (o)), port (opts.port) {}

juce::File EngineClient::configFile() const
{
    return paths::support (opts.home).getChildFile ("engine.json");
}

juce::File EngineClient::logFile() const
{
    return paths::logs (opts.home).getChildFile ("engine.log");
}

void EngineClient::note (const juce::String& line) const
{
    if (log)
        log ("engine: " + line);
}

EngineClient::Result EngineClient::call (const juce::String& method, const juce::String& path, const juce::var& body, const http::Cancelled& cancelled)
{
    const auto m = method.toStdString(), p = path.toStdString();
    const auto text = body.isVoid() ? std::string() : juce::JSON::toString (body, true).toStdString();

    if (! answered)
        if (auto problem = ensureRunning (cancelled))
            return *problem;
    auto result = http::request (port, m, p, text, opts.requestTimeoutMs, cancelled);
    if (const auto* e = std::get_if<http::Error> (&result); e != nullptr && e->kind == http::Failure::refused)
    {
        // It answered before and stopped: start it again, then ask once more.
        answered = false;
        if (auto problem = ensureRunning (cancelled))
            return *problem;
        result = http::request (port, m, p, text, opts.requestTimeoutMs, cancelled);
    }

    if (const auto* e = std::get_if<http::Error> (&result))
    {
        switch (e->kind)
        {
            case http::Failure::refused:
                answered = false;
                return "The engine does not answer on 127.0.0.1:" + std::to_string (port) + ".";
            case http::Failure::timeout:
                return "The engine did not answer " + m + " " + p + " within " + seconds (opts.requestTimeoutMs).toStdString() + ".";
            case http::Failure::cancelled:
                return std::string ("Cancelled");
            case http::Failure::protocol:
                return "The engine's reply to " + m + " " + p + " is not HTTP: " + e->detail;
        }
    }

    answered = true;
    const auto& response = std::get<http::Response> (result);
    juce::var json;
    if (juce::JSON::parse (juce::String::fromUTF8 (response.body.data(), (int) response.body.size()), json).failed())
        json = juce::var();
    return Reply { response.status, json };
}

std::optional<std::string> EngineClient::ensureRunning (const http::Cancelled& cancelled)
{
    // A call that finds a launch under way waits for it, then finds the engine it started.
    while (! launching.try_lock_for (std::chrono::milliseconds (100)))
        if (cancelled && cancelled())
            return std::string ("Cancelled");
    const std::lock_guard<std::timed_mutex> held (launching, std::adopt_lock);

    auto config = readConfig (configFile());
    if (const auto* c = std::get_if<Config> (&config))
        port = c->port;

    const auto health = http::request (port, "GET", "/health", {}, opts.healthTimeoutMs, cancelled);
    const auto* error = std::get_if<http::Error> (&health);
    if (error == nullptr || error->kind == http::Failure::timeout || error->kind == http::Failure::protocol)
        return std::nullopt;   // something listens: the request itself says what it is
    if (error->kind == http::Failure::cancelled)
        return std::string ("Cancelled");

    if (const auto* problem = std::get_if<std::string> (&config))
    {
        note (*problem);
        return *problem;
    }
    return launchAndWait (std::get<Config> (config), cancelled);
}

std::optional<std::string> EngineClient::launchAndWait (const Config& config, const http::Cancelled& cancelled)
{
    ++startingCalls;
    const struct Done
    {
        std::atomic<int>& calls;
        ~Done() { --calls; }
    } done { startingCalls };

    const auto logPath = logFile();
    logPath.getParentDirectory().createDirectory();
    const auto command = config.python.getFullPathName() + " " + config.args.joinIntoString (" ");
    appendToLog (logPath, "\n=== " + juce::Time::getCurrentTime().toISO8601 (true) + " " STEMISTA_NAME " starts the engine on port "
                    + juce::String (config.port) + ": " + command + "\n");
    note ("nothing answers on 127.0.0.1:" + juce::String (config.port) + ", starting " + command);

    const auto spawned = spawnDetached (config, logPath);
    if (const auto* problem = std::get_if<std::string> (&spawned))
    {
        note (*problem);
        return *problem;
    }
    const auto pid = std::get<ProcessId> (spawned);
    ++launchCount;

    const auto start = nowMs();
    const auto up = [&] (int timeoutMs)
    {
        const auto health = http::request (config.port, "GET", "/health", {}, timeoutMs, cancelled);
        const auto* e = std::get_if<http::Error> (&health);
        return e == nullptr || e->kind == http::Failure::timeout || e->kind == http::Failure::protocol;
    };
    for (;;)
    {
        if (cancelled && cancelled())
            return std::string ("Cancelled");
        if (up (opts.healthTimeoutMs))
        {
            note ("up after " + juce::String ((nowMs() - start) / 1000.0, 1) + " s (pid " + juce::String (pid) + ")");
            return std::nullopt;
        }
        // Gone: it failed, or another engine took the port first (then /health answers now).
        if (! alive (pid))
        {
            if (up (opts.healthTimeoutMs))
                return std::nullopt;
            const auto why = "The engine stopped while it started: " + lastLine (logPath).toStdString() + ". Its log: " + logPath.getFullPathName().toStdString();
            note (why);
            return why;
        }
        if (nowMs() - start > opts.startTimeoutMs)
        {
            const auto why = "The engine did not answer on 127.0.0.1:" + std::to_string (config.port) + " within "
                           + seconds (opts.startTimeoutMs).toStdString() + ". Its log: " + logPath.getFullPathName().toStdString();
            note (why);
            return why;
        }
        std::this_thread::sleep_for (std::chrono::milliseconds (kPollMs));
    }
}

} // namespace st::engine
