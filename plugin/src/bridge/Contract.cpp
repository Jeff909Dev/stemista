#include "Contract.h"

#include "../engine/Paths.h"

#include <cmath>
#include <set>

namespace st
{

const char* launchName (LaunchQuantize q)
{
    switch (q)
    {
        case LaunchQuantize::now:  return "now";
        case LaunchQuantize::beat: return "beat";
        case LaunchQuantize::bar:  return "bar";
    }
    return "bar";
}

std::optional<LaunchQuantize> launchFromName (const juce::String& name)
{
    if (name == "now")  return LaunchQuantize::now;
    if (name == "beat") return LaunchQuantize::beat;
    if (name == "bar")  return LaunchQuantize::bar;
    return std::nullopt;
}

} // namespace st

namespace st::bridge
{

namespace
{
    juce::var object (std::initializer_list<std::pair<const char*, juce::var>> fields)
    {
        auto* o = new juce::DynamicObject();
        for (const auto& [k, v] : fields)
            o->setProperty (k, v);
        return juce::var (o);
    }

    juce::var orNull (const std::optional<juce::String>& s) { return s ? juce::var (*s) : juce::var(); }

    /** The `stemista` version getStateInformation writes. */
    constexpr int kSessionVersion = 1;

    bool isNumber (const juce::var& v) { return v.isInt() || v.isInt64() || v.isDouble(); }

    /** A JSON object: juce::var calls an array an object too. */
    bool isObject (const juce::var& v) { return v.getDynamicObject() != nullptr; }

    bool has (const juce::var& v, const char* name)
    {
        const auto* o = v.getDynamicObject();
        return o != nullptr && o->hasProperty (name) && ! o->getProperty (name).isVoid();
    }

    /** Reads one command's fields; the first bad one names the error. */
    class Fields
    {
    public:
        Fields (const juce::var& v, const juce::String& t) : value (v), type (t) {}

        juce::String text (const char* name)
        {
            const auto& f = value[name];
            if (! f.isString() || f.toString().isEmpty())
                fail (name, "must be a non-empty string");
            return f.toString();
        }

        double number (const char* name, bool positive = false)
        {
            const auto& f = value[name];
            if (! isNumber (f) || ! std::isfinite ((double) f) || (positive && (double) f <= 0))
            {
                fail (name, positive ? "must be a number above 0" : "must be a number");
                return 0.0;
            }
            return (double) f;
        }

        std::optional<double> optionalNumber (const char* name)
        {
            if (! has (value, name))
                return std::nullopt;
            return number (name);
        }

        std::optional<bool> optionalFlag (const char* name)
        {
            if (! has (value, name))
                return std::nullopt;
            if (! value[name].isBool())
            {
                fail (name, "must be true or false");
                return std::nullopt;
            }
            return (bool) value[name];
        }

        juce::File file (const char* name)
        {
            const auto path = text (name);
            if (error.empty() && ! paths::isAbsoluteOrHome (path))
                fail (name, "must be an absolute path");
            return error.empty() ? paths::expandHome (path) : juce::File();
        }

        /** An absolute path, or juce::File() for null. A field left out fails: null is said. */
        juce::File fileOrNull (const char* name)
        {
            const auto* o = value.getDynamicObject();
            return o != nullptr && o->hasProperty (name) && value[name].isVoid() ? juce::File() : file (name);
        }

        std::optional<StemId> stem (const char* name)
        {
            const auto s = stemFromName (value[name].toString().toStdString());
            if (! value[name].isString() || ! s)
                fail (name, "must be one of vocals, drums, bass, piano, guitar, other");
            return s;
        }

        /** The array `name`, or a failure. */
        const juce::Array<juce::var>* array (const char* name, bool nonEmpty = false)
        {
            const auto* a = value[name].getArray();
            if (a == nullptr || (nonEmpty && a->isEmpty()))
            {
                fail (name, nonEmpty ? "must be a non-empty array" : "must be an array");
                return nullptr;
            }
            return a;
        }

        void fail (const char* name, const char* what)
        {
            if (error.empty())
                error = (type + (juce::String (name).isEmpty() ? "" : ": " + juce::String (name)) + " " + what).toStdString();
        }

        /** The first error of an item read with its own Fields. */
        void take (const Fields& item)
        {
            if (error.empty() && ! item.error.empty())
                error = item.error;
        }

        const juce::var& value;
        const juce::String type;
        std::string error;
    };

    using Parser = Command (*) (Fields&);

    Command parseLoad (Fields& f)
    {
        cmd::StemsLoad c;
        c.songId = f.text ("songId").toStdString();
        c.renderId = f.text ("renderId").toStdString();
        c.bpm = f.number ("bpm", true);
        c.firstBeat = f.number ("firstBeat");
        if (const auto* files = f.array ("files", true))
        {
            std::set<StemId> seen;
            for (const auto& item : *files)
            {
                Fields one (item, f.type + " file");
                if (! isObject (item))
                    one.fail ("", "must be an object");
                const auto stem = one.stem ("stem");
                const auto file = one.file ("file");
                if (one.error.empty() && ! seen.insert (*stem).second)
                    one.fail ("stem", "must name each stem once");
                f.take (one);
                if (! f.error.empty())
                    break;
                c.files.push_back ({ *stem, file });
            }
        }
        return c;
    }

    Command parseMix (Fields& f)
    {
        cmd::StemsMix c;
        if (const auto s = f.stem ("stem"))
            c.stem = *s;
        c.mute = f.optionalFlag ("mute");
        c.solo = f.optionalFlag ("solo");
        c.gainDb = f.optionalNumber ("gainDb");
        return c;
    }

    Command parseLoop (Fields& f)
    {
        cmd::StemsLoop c;
        const auto* o = f.value.getDynamicObject();
        if (o == nullptr || ! o->hasProperty ("loop"))
        {
            f.fail ("loop", "must be an object or null");
            return c;
        }
        const auto& loop = f.value["loop"];
        if (loop.isVoid())
            return c;
        if (! isObject (loop))
        {
            f.fail ("loop", "must be an object or null");
            return c;
        }
        Fields region (loop, f.type + " loop");
        const double start = region.number ("startBeat");
        const double end = region.number ("endBeat");
        if (region.error.empty() && ! (end > start))
            region.fail ("endBeat", "must be after startBeat");
        f.take (region);
        c.loop = LoopRegion { start, end };
        return c;
    }

    Command parseFollow (Fields& f)
    {
        cmd::StemsFollow c;
        const auto* o = f.value.getDynamicObject();
        if (o == nullptr || ! o->hasProperty ("follow"))
        {
            f.fail ("follow", "must be an object or null");
            return c;
        }
        const auto& follow = f.value["follow"];
        if (follow.isVoid())
            return c;
        if (! isObject (follow))
        {
            f.fail ("follow", "must be an object or null");
            return c;
        }
        Fields from (follow, f.type + " follow");
        c.follow = Follow { from.number ("fromBeat") };
        f.take (from);
        return c;
    }

    Command parseDragSet (Fields& f)
    {
        cmd::DragSet c;
        if (const auto* items = f.array ("items"))
            for (const auto& item : *items)
            {
                Fields one (item, f.type + " item");
                if (! isObject (item))
                    one.fail ("", "must be an object");
                DragItem d { one.text ("id").toStdString(), one.fileOrNull ("file"), one.text ("label") };
                f.take (one);
                if (! f.error.empty())
                    break;
                c.items.push_back (std::move (d));
            }
        return c;
    }

    Command parseDragStart (Fields& f)
    {
        cmd::DragStart c;
        if (const auto* files = f.array ("files", true))
            for (const auto& path : *files)
            {
                if (! path.isString() || ! paths::isAbsoluteOrHome (path.toString()))
                {
                    f.fail ("files", "must hold absolute paths");
                    break;
                }
                c.files.push_back (paths::expandHome (path.toString()));
            }
        return c;
    }

    const std::vector<std::pair<const char*, Parser>>& parsers()
    {
        static const std::vector<std::pair<const char*, Parser>> all {
            { "ui.ready", [] (Fields&) -> Command { return cmd::UiReady {}; } },
            { "engine", [] (Fields& f) -> Command
            {
                cmd::Engine c { f.text ("method").toUpperCase(), f.text ("path"), f.value["body"] };
                static const juce::StringArray methods { "GET", "POST", "PUT", "PATCH", "DELETE" };
                if (! methods.contains (c.method))
                    f.fail ("method", "must be GET, POST, PUT, PATCH or DELETE");
                // It goes into the request line as is: one path, nothing that could end the line.
                if (! c.path.startsWithChar ('/') || c.path.containsAnyOf (" \t\r\n"))
                    f.fail ("path", "must start with / and hold no spaces or line breaks");
                return c;
            } },
            { "stems.load", parseLoad },
            { "stems.unload", [] (Fields&) -> Command { return cmd::StemsUnload {}; } },
            { "stems.play", [] (Fields& f) -> Command
            {
                cmd::StemsPlay c;
                c.fromBeat = f.number ("fromBeat");
                const auto launch = launchFromName (f.value["launch"].toString());
                if (! f.value["launch"].isString() || ! launch)
                    f.fail ("launch", "must be \"now\", \"beat\" or \"bar\"");
                c.launch = launch.value_or (LaunchQuantize::bar);
                return c;
            } },
            { "stems.stop", [] (Fields&) -> Command { return cmd::StemsStop {}; } },
            { "stems.mix", parseMix },
            { "stems.loop", parseLoop },
            { "stems.follow", parseFollow },
            { "drag.set", parseDragSet },
            { "drag.start", parseDragStart },
            { "state.save", [] (Fields& f) -> Command
            {
                if (! isObject (f.value["ui"]))
                    f.fail ("ui", "must be an object");
                return cmd::StateSave { f.value["ui"] };
            } },
            { "reveal", [] (Fields& f) -> Command { return cmd::Reveal { f.file ("file") }; } },
        };
        return all;
    }

    const char* statusName (PlayerStatus s)
    {
        switch (s)
        {
            case PlayerStatus::stopped: return "stopped";
            case PlayerStatus::armed:   return "armed";
            case PlayerStatus::playing: return "playing";
        }
        return "stopped";
    }

    juce::var parseOrNull (const juce::String& json)
    {
        return json.isEmpty() ? juce::var() : juce::JSON::parse (json);
    }

    juce::var loopVar (const std::optional<LoopRegion>& loop)
    {
        return loop ? object ({ { "startBeat", loop->startBeat }, { "endBeat", loop->endBeat } }) : juce::var();
    }

    juce::var followVar (const std::optional<Follow>& follow)
    {
        return follow ? object ({ { "fromBeat", follow->fromBeat } }) : juce::var();
    }

    juce::var mixVar (const std::array<std::optional<StemMix>, kStemCount>& mix)
    {
        auto* o = new juce::DynamicObject();
        for (int s = 0; s < kStemCount; ++s)
            if (const auto& m = mix[(size_t) s])
                o->setProperty (juce::String (std::string (stemName ((StemId) s))),
                                object ({ { "mute", m->mute }, { "solo", m->solo }, { "gainDb", m->gainDb } }));
        return juce::var (o);
    }

    juce::var stemFilesVar (const std::vector<StemFile>& files)
    {
        juce::Array<juce::var> out;
        for (const auto& f : files)
            out.add (object ({ { "stem", juce::String (std::string (stemName (f.stem))) }, { "file", f.file.getFullPathName() } }));
        return out;
    }

    std::optional<SavedPlayer> savedPlayerFrom (const juce::var& v)
    {
        if (! isObject (v))
            return std::nullopt;
        auto load = v["load"];
        if (auto* o = load.getDynamicObject())
                o->setProperty ("type", "stems.load");
        const auto parsed = parseCommand (load);
        const auto* command = std::get_if<Command> (&parsed);
        const auto* l = command != nullptr ? std::get_if<cmd::StemsLoad> (command) : nullptr;
        if (l == nullptr)
            return std::nullopt;
        SavedPlayer p;
        p.load = *l;
        p.launch = launchFromName (v["launch"].toString()).value_or (LaunchQuantize::bar);
        if (const auto& loop = v["loop"]; isObject (loop) && isNumber (loop["startBeat"]) && isNumber (loop["endBeat"])
                                          && (double) loop["endBeat"] > (double) loop["startBeat"])
            p.loop = LoopRegion { (double) loop["startBeat"], (double) loop["endBeat"] };
        // A set saved before FOLLOW LIVE has none: off, as it played then.
        if (const auto& follow = v["follow"]; isObject (follow) && isNumber (follow["fromBeat"]) && std::isfinite ((double) follow["fromBeat"]))
            p.follow = Follow { (double) follow["fromBeat"] };
        if (const auto* mix = v["mix"].getDynamicObject())
            for (const auto& prop : mix->getProperties())
                if (const auto s = stemFromName (prop.name.toString().toStdString()); s && isObject (prop.value))
                    p.mix[(size_t) *s] = StemMix { (bool) prop.value["mute"], (bool) prop.value["solo"],
                                                   isNumber (prop.value["gainDb"]) ? (double) prop.value["gainDb"] : 0.0 };
        return p;
    }
}

ParsedCommand parseCommand (const juce::var& value)
{
    if (! isObject (value))
        return std::string ("A command must be an object");
    const auto type = value["type"].toString();
    if (type.isEmpty())
        return std::string ("A command needs a type");
    for (const auto& [name, parse] : parsers())
        if (type == name)
        {
            Fields fields (value, type);
            auto command = parse (fields);
            if (! fields.error.empty())
                return fields.error;
            return command;
        }
    return "Unknown command " + type.toStdString();
}

juce::var toVar (const PluginState& state)
{
    juce::var player;
    if (const auto& p = state.player)
    {
        juce::Array<juce::var> stems;
        for (const auto s : p->stems)
            stems.add (juce::String (std::string (stemName (s))));
        player = object ({ { "songId", juce::String (p->songId) },
                           { "renderId", juce::String (p->renderId) },
                           { "bpm", p->bpm },
                           { "firstBeat", p->firstBeat },
                           { "stems", stems },
                           { "loading", p->loading },
                           { "status", statusName (p->status) },
                           { "launch", launchName (p->launch) },
                           { "loop", loopVar (p->loop) },
                           { "follow", followVar (p->follow) },
                           { "mix", mixVar (p->mix) },
                           { "speed", p->speed },
                           { "error", orNull (p->error) } });
    }
    return object ({ { "engineStarting", state.engineStarting },
                     { "player", player },
                     { "savedUi", parseOrNull (state.savedUi) },
                     { "build", state.build } });
}

juce::var toVar (const TransportTick& tick)
{
    juce::Array<juce::var> sig { tick.sigNumerator, tick.sigDenominator };
    auto* levels = new juce::DynamicObject();
    for (int s = 0; s < kStemCount; ++s)
        if (const auto& l = tick.levels[(size_t) s])
            levels->setProperty (juce::String (std::string (stemName ((StemId) s))), object ({ { "peak", l->peak }, { "rms", l->rms } }));
    return object ({ { "bpm", tick.bpm },
                     { "sig", sig },
                     { "ppq", tick.ppq },
                     { "barStartPpq", tick.barStartPpq },
                     { "playing", tick.playing },
                     { "sampleRate", tick.sampleRate },
                     { "source", tick.fromHost ? "host" : "internal" },
                     { "songBeat", tick.songBeat ? juce::var (*tick.songBeat) : juce::var() },
                     { "levels", juce::var (levels) } });
}

juce::var ok()
{
    return object ({ { "ok", true } });
}

juce::var ok (const juce::var& fields)
{
    auto result = ok();
    if (const auto* o = fields.getDynamicObject())
        for (const auto& p : o->getProperties())
            result.getDynamicObject()->setProperty (p.name, p.value);
    result.getDynamicObject()->setProperty ("ok", true);
    return result;
}

juce::var failure (const std::string& error)
{
    return object ({ { "ok", false }, { "error", juce::String::fromUTF8 (error.c_str()) } });
}

juce::String sessionToJson (const Session& session)
{
    juce::var player;
    if (const auto& p = session.player)
        player = object ({ { "load", object ({ { "songId", juce::String (p->load.songId) },
                                                { "renderId", juce::String (p->load.renderId) },
                                                { "bpm", p->load.bpm },
                                                { "firstBeat", p->load.firstBeat },
                                                { "files", stemFilesVar (p->load.files) } }) },
                           { "launch", launchName (p->launch) },
                           { "loop", loopVar (p->loop) },
                           { "follow", followVar (p->follow) },
                           { "mix", mixVar (p->mix) } });
    return juce::JSON::toString (object ({ { "stemista", kSessionVersion }, { "ui", parseOrNull (session.ui) }, { "player", player } }), true);
}

std::optional<Session> sessionFromJson (const juce::String& json)
{
    juce::var parsed;
    if (juce::JSON::parse (json, parsed).failed() || ! isObject (parsed))
        return std::nullopt;
    const auto& version = parsed["stemista"];
    if (! (version.isInt() || version.isInt64()) || (int) version != kSessionVersion)
        return std::nullopt;
    Session session;
    if (const auto& ui = parsed["ui"]; isObject (ui))
        session.ui = juce::JSON::toString (ui, true);
    session.player = savedPlayerFrom (parsed["player"]);
    return session;
}

} // namespace st::bridge
