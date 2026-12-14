#pragma once

// The plugin's way to stemista-engine (docs/design.md): the `engine` command's HTTP request, and
// the launcher that starts the engine when GET /health fails. Calls run on the caller's thread,
// never the message thread or the audio thread. One client serves every plugin instance in the
// process, so a Live set with three instances starts one engine.

#include "Http.h"
#include "Paths.h"

#include <juce_core/juce_core.h>

#include <atomic>
#include <mutex>
#include <optional>
#include <string>
#include <variant>

namespace st::engine
{

constexpr int kDefaultPort = 9882;

/** engine.json in the support folder (Paths.h): how to start the engine, {python, args, port}, or why the
    installer could not set it up on this computer, {error} (plugin/installer/scripts/install-engine.sh). */
struct Config
{
    juce::File python;
    juce::StringArray args;
    int port = kDefaultPort;
};

/** engine.json read, or why it cannot start an engine, as a sentence for the UI. */
std::variant<Config, std::string> readConfig (const juce::File& file);

/** A process id: a pid_t on macOS, a process id on Windows. */
using ProcessId = juce::int64;

/** Starts `config`'s engine so it outlives the host, with its output appended to `log` and none of the
    host's open files, sockets or handles. macOS: /bin/sh starts it in the background, in a session of its
    own, and exits at once, so launchd adopts it. Windows: CreateProcessW with no console window, out of
    the host's job when the job allows it. Returns the engine's process id, or why it could not start. */
std::variant<ProcessId, std::string> spawnDetached (const Config& config, const juce::File& log);

/** The process is still running. */
bool alive (ProcessId pid);

/** The engine starts with the host's environment except these: Python's own settings, which would
    point the engine's Python at another Python's library, packages or startup file (PYTHONHOME,
    PYTHONPATH, PYTHONSTARTUP, VIRTUAL_ENV, __PYVENV_LAUNCHER__, PYTHONEXECUTABLE), and the ones
    engineVariables sets. Names compare as the OS compares them: regardless of case on Windows. */
bool engineDropsVariable (const juce::String& name);

/** What the engine's environment adds, as NAME=value: Python's output unbuffered, so the log keeps
    up; no user site-packages, which could shadow the venv's; the port engine.json names, the one
    this client then asks. */
juce::StringArray engineVariables (int port);

/** `argument` as one argument of a Windows command line, quoted so the C runtime (and so Python)
    reads it back as it is: as it is when it holds no space, tab, newline or quote, else in quotes,
    with each quote escaped and the backslashes before a quote, and before the closing quote,
    doubled. */
juce::String windowsArgument (const juce::String& argument);

class EngineClient
{
public:
    struct Options
    {
        /** engine.json is in its support folder, the engine's log in its logs folder (Paths.h). */
        juce::File home = paths::home();
        /** Where the engine listens when engine.json names no port. */
        int port = kDefaultPort;
        /** GET /health before the first request; a slow answer still counts as an engine there. */
        int healthTimeoutMs = 2000;
        /** From the launch to /health answering. */
        int startTimeoutMs = 60000;
        /** One request; POST /songs/{id}/render and /send render stems before they answer. */
        int requestTimeoutMs = 600000;
    };

    /** The engine's reply: its HTTP status and its body parsed (void when it is not JSON). */
    struct Reply
    {
        int status = 0;
        juce::var json;
    };
    /** A reply, or a sentence that says why there is none. */
    using Result = std::variant<Reply, std::string>;

    explicit EngineClient (Options);

    /** `method path` with `body` as JSON (none when void). Before the first request, and whenever the
        engine stops answering, it checks GET /health and starts the engine when nothing answers. */
    Result call (const juce::String& method, const juce::String& path, const juce::var& body, const http::Cancelled& cancelled);

    /** A launch is under way: started, and /health has not answered yet. */
    bool starting() const { return startingCalls.load() > 0; }
    /** How many engines this client started. */
    int launches() const { return launchCount.load(); }

    juce::File configFile() const;
    juce::File logFile() const;

    /** Lines for the plugin's own log. Set before the first call; called from the calling thread. */
    std::function<void (const juce::String&)> log;

private:
    /** Nothing: an engine answers, or one this call started does. Else the sentence of why not. */
    std::optional<std::string> ensureRunning (const http::Cancelled& cancelled);
    std::optional<std::string> launchAndWait (const Config& config, const http::Cancelled& cancelled);
    void note (const juce::String& line) const;

    const Options opts;
    std::atomic<int> port;
    /** A request got an answer since the last refused one: no /health check before the next. */
    std::atomic<bool> answered { false };
    std::atomic<int> startingCalls { 0 }, launchCount { 0 };
    /** One launcher at a time: a call that finds a launch under way waits for it. */
    std::timed_mutex launching;
};

} // namespace st::engine
