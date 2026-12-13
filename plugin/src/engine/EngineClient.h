#pragma once

// The plugin's way to stemista-engine (docs/design.md): the `engine` command's HTTP request, and
// the launcher that starts the engine when GET /health fails. Calls run on the caller's thread,
// never the message thread or the audio thread. One client serves every plugin instance in the
// process, so a Live set with three instances starts one engine.

#include "Http.h"

#include <juce_core/juce_core.h>

#include <atomic>
#include <mutex>
#include <optional>
#include <string>
#include <variant>

namespace st::engine
{

constexpr int kDefaultPort = 9882;

/** ~/Library/Application Support/Stemista/engine.json: how to start the engine, {python, args, port}, or why
    the installer could not set it up on this Mac, {error} (plugin/installer/scripts/install-engine.sh). */
struct Config
{
    juce::File python;
    juce::StringArray args;
    int port = kDefaultPort;
};

/** engine.json read, or why it cannot start an engine, as a sentence for the UI. */
std::variant<Config, std::string> readConfig (const juce::File& file);

class EngineClient
{
public:
    struct Options
    {
        /** engine.json is under Library/Application Support/Stemista of it, the log under Library/Logs/Stemista. */
        juce::File home = juce::File::getSpecialLocation (juce::File::userHomeDirectory);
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
