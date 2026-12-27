#pragma once

// The C++ mirror of the plugin's native contract, shared/contract.ts (docs/design.md). Every
// juce::var that crosses the WebView boundary, and the JSON the host saves with the Live set, is
// parsed or built here and nowhere else. A change to shared/contract.ts is a change here, in the
// same commit.

#include "../audio/Launch.h"
#include "../audio/Stems.h"

#include <juce_core/juce_core.h>

#include <array>
#include <optional>
#include <string>
#include <variant>
#include <vector>

namespace st
{

constexpr const char* kNativeCommand = "st_command";
constexpr const char* kEventState = "st_state";
constexpr const char* kEventTransport = "st_transport";
constexpr const char* kEventHover = "st_hover";
constexpr const char* kEventStrip = "st_strip";
constexpr int kEnginePort = 9882;

/** One chip of the native drag strip: dragging it drops `file` into Live. */
struct DragItem
{
    std::string id;
    juce::File file;   // juce::File() while it is still to be made (null in the command)
    juce::String label;
    bool toMake() const { return file == juce::File(); }
    friend bool operator== (const DragItem&, const DragItem&) = default;
};

struct StemFile
{
    StemId stem = StemId::vocals;
    juce::File file;
    friend bool operator== (const StemFile&, const StemFile&) = default;
};

/** Per-stem mix for playback. */
struct StemMix
{
    bool mute = false, solo = false;
    double gainDb = 0;
    friend bool operator== (const StemMix&, const StemMix&) = default;
};

/** stems.follow's { fromBeat }: FOLLOW LIVE, the song beat the host's play starts the stems from. */
struct Follow
{
    double fromBeat = 0;
    friend bool operator== (const Follow&, const Follow&) = default;
};

/** st_command's commands, one struct per type. Fields are checked here: past parseCommand they hold.
    A file is an absolute path; one that starts with "~/" is in the user's home, as juce::File reads it. */
namespace cmd
{
    struct UiReady {};
    /** An HTTP request to the engine. method is upper case, path starts with "/". */
    struct Engine
    {
        juce::String method, path;
        /** Sent as JSON when it is not void. */
        juce::var body;
    };
    struct StemsLoad
    {
        std::string songId, renderId;
        double bpm = 120, firstBeat = 0;
        /** At least one, each stem once. */
        std::vector<StemFile> files;
        friend bool operator== (const StemsLoad&, const StemsLoad&) = default;
    };
    struct StemsUnload {};
    struct StemsPlay
    {
        double fromBeat = 0;
        LaunchQuantize launch = LaunchQuantize::bar;
    };
    struct StemsStop {};
    /** Fields left out keep their value. */
    struct StemsMix
    {
        StemId stem = StemId::vocals;
        std::optional<bool> mute, solo;
        std::optional<double> gainDb;
    };
    struct StemsLoop { std::optional<LoopRegion> loop; };
    /** nullopt: FOLLOW LIVE off. */
    struct StemsFollow { std::optional<Follow> follow; };
    struct DragSet { std::vector<DragItem> items; };
    /** At least one file. */
    struct DragStart { std::vector<juce::File> files; };
    /** The page's own state, kept with the host's project. */
    struct StateSave { juce::var ui; };
    struct Reveal { juce::File file; };
}

using Command = std::variant<cmd::UiReady, cmd::Engine, cmd::StemsLoad, cmd::StemsUnload, cmd::StemsPlay, cmd::StemsStop,
                             cmd::StemsMix, cmd::StemsLoop, cmd::StemsFollow, cmd::DragSet, cmd::DragStart, cmd::StateSave, cmd::Reveal>;

enum class PlayerStatus { stopped, armed, playing };

/** PluginState.player. */
struct PlayerState
{
    std::string songId, renderId;
    double bpm = 120, firstBeat = 0;
    std::vector<StemId> stems;
    bool loading = false;
    PlayerStatus status = PlayerStatus::stopped;
    LaunchQuantize launch = LaunchQuantize::bar;
    std::optional<LoopRegion> loop;
    /** The latest stems.follow. */
    std::optional<Follow> follow;
    /** Every stem of the render, and any other the UI mixed. */
    std::array<std::optional<StemMix>, kStemCount> mix {};
    double speed = 1;
    std::optional<juce::String> error;
    friend bool operator== (const PlayerState&, const PlayerState&) = default;
};

/** The st_state event. */
struct PluginState
{
    bool engineStarting = false;
    std::optional<PlayerState> player;
    /** The last state.save's ui, as JSON text; empty: none saved. */
    juce::String savedUi;
    juce::String build;
    friend bool operator== (const PluginState&, const PluginState&) = default;
};

/** dBFS. */
struct Level
{
    double peak = 0, rms = 0;
};

/** The st_transport event. */
struct TransportTick
{
    double bpm = 0;
    int sigNumerator = 4, sigDenominator = 4;
    double ppq = 0, barStartPpq = 0;
    bool playing = false;
    double sampleRate = 0;
    /** The host's playhead, or the plugin's own clock. */
    bool fromHost = false;
    std::optional<double> songBeat;
    /** nullopt: the stem was silent since the last tick. */
    std::array<std::optional<Level>, kStemCount> levels {};
};

/** The render, the mix, the loop, the launch and FOLLOW LIVE the player had, saved with the Live set. */
struct SavedPlayer
{
    cmd::StemsLoad load;
    LaunchQuantize launch = LaunchQuantize::bar;
    std::optional<LoopRegion> loop;
    std::optional<Follow> follow;
    std::array<std::optional<StemMix>, kStemCount> mix {};
    friend bool operator== (const SavedPlayer&, const SavedPlayer&) = default;
};

/** What getStateInformation saves in the host's project. */
struct Session
{
    /** state.save's ui as JSON text; empty: none. */
    juce::String ui;
    std::optional<SavedPlayer> player;
    friend bool operator== (const Session&, const Session&) = default;
};

const char* launchName (LaunchQuantize q);
std::optional<LaunchQuantize> launchFromName (const juce::String& name);

} // namespace st

namespace st::bridge
{

/** A command, or the reason it was refused. */
using ParsedCommand = std::variant<Command, std::string>;
ParsedCommand parseCommand (const juce::var& value);

juce::var toVar (const PluginState& state);
juce::var toVar (const TransportTick& tick);

/** st_command's results: {ok:true}, {ok:true, ...fields} or {ok:false, error}. */
juce::var ok();
juce::var ok (const juce::var& fields);
juce::var failure (const std::string& error);

/** getStateInformation's JSON, and back: nullopt for anything that is not a Stemista session. */
juce::String sessionToJson (const Session& session);
std::optional<Session> sessionFromJson (const juce::String& json);

} // namespace st::bridge
