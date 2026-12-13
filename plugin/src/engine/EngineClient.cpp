#include "EngineClient.h"

#include <crt_externs.h>
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <sys/wait.h>
#include <unistd.h>

#include <thread>
#include <vector>

namespace st::engine
{

namespace
{
    constexpr int kPollMs = 250;
    const char* const kReinstall = " Run the " STEMISTA_NAME " installer again, with this Mac online.";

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

    bool alive (pid_t pid) { return pid > 0 && (::kill (pid, 0) == 0 || errno == EPERM); }

    /** Starts `config`'s engine so it outlives the host: /bin/sh starts it in the background, in a
        session of its own, and exits at once, so launchd adopts it. Its output goes to `log`, and no
        descriptor of the host's goes with it. Returns the engine's pid, or why it could not start. */
    std::variant<pid_t, std::string> spawnDetached (const Config& config, const juce::File& log)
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

        // The host's environment, with Python's output unbuffered so the log keeps up, and the
        // port engine.json names, which is the one this client then asks.
        std::vector<std::string> env;
        for (char** e = *_NSGetEnviron(); e != nullptr && *e != nullptr; ++e)
            if (std::strncmp (*e, "PYTHONUNBUFFERED=", 17) != 0 && std::strncmp (*e, "STEMISTA_PORT=", 14) != 0)
                env.emplace_back (*e);
        env.emplace_back ("PYTHONUNBUFFERED=1");
        env.emplace_back ("STEMISTA_PORT=" + std::to_string (config.port));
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
}

std::variant<Config, std::string> readConfig (const juce::File& file)
{
    const auto path = file.getFullPathName().toStdString();
    if (! file.existsAsFile())
        return std::string (STEMISTA_NAME "'s engine is not set up: ") + path + " is missing." + kReinstall;
    juce::var parsed;
    if (juce::JSON::parse (file.loadFileAsString(), parsed).failed() || parsed.getDynamicObject() == nullptr)
        return path + " is not valid JSON." + kReinstall;
    // The installer could not set the engine up on this Mac, and says why.
    if (const auto& error = parsed["error"]; error.isString() && error.toString().trim().isNotEmpty())
        return error.toString().trim().toStdString();

    Config config;
    const auto python = parsed["python"].toString();
    if (! parsed["python"].isString() || ! juce::File::isAbsolutePath (python) || ! juce::File (python).existsAsFile()
        || ::access (python.toRawUTF8(), X_OK) != 0)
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
    return opts.home.getChildFile ("Library/Application Support/Stemista/engine.json");
}

juce::File EngineClient::logFile() const
{
    return opts.home.getChildFile ("Library/Logs/Stemista/engine.log");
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
    logPath.appendText ("\n=== " + juce::Time::getCurrentTime().toISO8601 (true) + " " STEMISTA_NAME " starts the engine on port "
                    + juce::String (config.port) + ": " + command + "\n");
    note ("nothing answers on 127.0.0.1:" + juce::String (config.port) + ", starting " + command);

    const auto spawned = spawnDetached (config, logPath);
    if (const auto* problem = std::get_if<std::string> (&spawned))
    {
        note (*problem);
        return *problem;
    }
    const auto pid = std::get<pid_t> (spawned);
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
