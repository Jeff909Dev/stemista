// The C++ side of the native contract (shared/contract.ts): every Command shape parses, a malformed
// one is refused with a reason (the page then hears ok:false), and what the editor sends has the
// documented shapes.

#include "Test.h"

#include "../src/bridge/Contract.h"
#include "../src/engine/Paths.h"

using namespace st;

namespace
{
    /** The text parsed, its "{root}" paths made absolute on this OS (Test.h rooted). */
    juce::var json (const char* text) { return juce::JSON::parse (juce::String::fromUTF8 (sttest::rooted (text).c_str())); }
    std::string shape (const juce::var& v) { return juce::JSON::toString (v, true).toStdString(); }

    std::string errorOf (const bridge::ParsedCommand& parsed)
    {
        const auto* error = std::get_if<std::string> (&parsed);
        return error != nullptr ? *error : std::string ("<a command>");
    }

    std::string errorOf (const char* text) { return errorOf (bridge::parseCommand (json (text))); }

    /** The command `text` parses to, as type C; a failed check and C{} when it does not. */
    template <typename C>
    C parsed (const char* text)
    {
        const auto result = bridge::parseCommand (json (text));
        if (const auto* command = std::get_if<Command> (&result))
            if (const auto* c = std::get_if<C> (command))
                return *c;
        sttest::fail (__FILE__, __LINE__, std::string (text) + " did not parse: " + errorOf (result));
        return {};
    }
}

TEST_CASE ("contract: a command must be an object with a known type")
{
    CHECK_EQ (errorOf (R"({"type":"preview.play"})"), std::string ("Unknown command preview.play"));
    CHECK_EQ (errorOf (R"({"kind":"ui.ready"})"), std::string ("A command needs a type"));
    CHECK_EQ (errorOf (bridge::parseCommand (juce::var ("ui.ready"))), std::string ("A command must be an object"));
    CHECK_EQ (errorOf (bridge::parseCommand (juce::var())), std::string ("A command must be an object"));
    CHECK_EQ (errorOf ("[1,2]"), std::string ("A command must be an object"));
}

TEST_CASE ("contract: the commands without fields parse")
{
    parsed<cmd::UiReady> (R"({"type":"ui.ready"})");
    parsed<cmd::StemsUnload> (R"({"type":"stems.unload"})");
    parsed<cmd::StemsStop> (R"({"type":"stems.stop"})");
}

TEST_CASE ("contract: engine carries the method, the path and the body; a bad method or path is refused")
{
    const auto get = parsed<cmd::Engine> (R"({"type":"engine","method":"get","path":"/songs/abc/peaks?stem=vocals&points=2048"})");
    CHECK_EQ (get.method, juce::String ("GET"));
    CHECK_EQ (get.path, juce::String ("/songs/abc/peaks?stem=vocals&points=2048"));
    CHECK (get.body.isVoid());

    const auto post = parsed<cmd::Engine> (R"({"type":"engine","method":"POST","path":"/jobs","body":{"text":"https://youtu.be/x","layout":4,"quality":"best"}})");
    CHECK_EQ (shape (post.body), shape (json (R"({"text":"https://youtu.be/x","layout":4,"quality":"best"})")));
    for (const auto* method : { "PUT", "PATCH", "DELETE" })
        CHECK_EQ (parsed<cmd::Engine> (("{\"type\":\"engine\",\"method\":\"" + std::string (method) + "\",\"path\":\"/settings\"}").c_str()).method,
                  juce::String (method));

    CHECK_EQ (errorOf (R"({"type":"engine","method":"TRACE","path":"/health"})"), std::string ("engine: method must be GET, POST, PUT, PATCH or DELETE"));
    CHECK_EQ (errorOf (R"({"type":"engine","method":"GET","path":"health"})"), std::string ("engine: path must start with / and hold no spaces or line breaks"));
    CHECK_EQ (errorOf (R"({"type":"engine","method":"GET","path":"/health HTTP/1.1\r\nX: y"})"),
              std::string ("engine: path must start with / and hold no spaces or line breaks"));
    CHECK_EQ (errorOf (R"({"type":"engine","path":"/health"})"), std::string ("engine: method must be a non-empty string"));
}

TEST_CASE ("contract: stems.load needs a song, a render, a bpm above 0, a first beat and each stem's absolute file once")
{
    const auto load = parsed<cmd::StemsLoad> (R"({"type":"stems.load","songId":"s1","renderId":"r1","bpm":124,"firstBeat":-8,)"
                                              R"("files":[{"stem":"vocals","file":"{root}/m/v.wav"},{"stem":"drums","file":"{root}/m/d.wav"}]})");
    CHECK_EQ (load.songId, std::string ("s1"));
    CHECK_EQ (load.renderId, std::string ("r1"));
    CHECK_EQ (load.bpm, 124.0);
    CHECK_EQ (load.firstBeat, -8.0);
    CHECK_EQ (load.files.size(), (size_t) 2);
    if (load.files.size() == 2)
    {
        CHECK (load.files[0] == (StemFile { StemId::vocals, juce::File (sttest::onDisk ("/m/v.wav")) }));
        CHECK (load.files[1] == (StemFile { StemId::drums, juce::File (sttest::onDisk ("/m/d.wav")) }));
    }
    // All six stems.
    CHECK_EQ (parsed<cmd::StemsLoad> (R"({"type":"stems.load","songId":"s","renderId":"r","bpm":123.62,"firstBeat":0,"files":[)"
                                      R"({"stem":"vocals","file":"{root}/a"},{"stem":"drums","file":"{root}/b"},{"stem":"bass","file":"{root}/c"},)"
                                      R"({"stem":"piano","file":"{root}/d"},{"stem":"guitar","file":"{root}/e"},{"stem":"other","file":"{root}/f"}]})").files.size(),
              (size_t) 6);

    CHECK_EQ (errorOf (R"({"type":"stems.load","renderId":"r","bpm":124,"firstBeat":0,"files":[{"stem":"vocals","file":"{root}/a"}]})"),
              std::string ("stems.load: songId must be a non-empty string"));
    CHECK_EQ (errorOf (R"({"type":"stems.load","songId":"s","renderId":"","bpm":124,"firstBeat":0,"files":[{"stem":"vocals","file":"{root}/a"}]})"),
              std::string ("stems.load: renderId must be a non-empty string"));
    CHECK_EQ (errorOf (R"({"type":"stems.load","songId":"s","renderId":"r","bpm":0,"firstBeat":0,"files":[{"stem":"vocals","file":"{root}/a"}]})"),
              std::string ("stems.load: bpm must be a number above 0"));
    CHECK_EQ (errorOf (R"({"type":"stems.load","songId":"s","renderId":"r","bpm":124,"firstBeat":"0","files":[{"stem":"vocals","file":"{root}/a"}]})"),
              std::string ("stems.load: firstBeat must be a number"));
    CHECK_EQ (errorOf (R"({"type":"stems.load","songId":"s","renderId":"r","bpm":124,"firstBeat":0,"files":[]})"),
              std::string ("stems.load: files must be a non-empty array"));
    CHECK_EQ (errorOf (R"({"type":"stems.load","songId":"s","renderId":"r","bpm":124,"firstBeat":0,"files":[{"stem":"voice","file":"{root}/a"}]})"),
              std::string ("stems.load file: stem must be one of vocals, drums, bass, piano, guitar, other"));
    CHECK_EQ (errorOf (R"({"type":"stems.load","songId":"s","renderId":"r","bpm":124,"firstBeat":0,"files":[{"stem":"vocals","file":"a.wav"}]})"),
              std::string ("stems.load file: file must be an absolute path"));
    CHECK_EQ (errorOf (R"({"type":"stems.load","songId":"s","renderId":"r","bpm":124,"firstBeat":0,"files":[{"stem":"bass","file":"{root}/a"},{"stem":"bass","file":"{root}/b"}]})"),
              std::string ("stems.load file: stem must name each stem once"));
    CHECK_EQ (errorOf (R"({"type":"stems.load","songId":"s","renderId":"r","bpm":124,"firstBeat":0,"files":["{root}/a"]})"),
              std::string ("stems.load file must be an object"));
}

TEST_CASE ("contract: stems.play needs a from beat and a launch of now, beat or bar")
{
    const auto play = parsed<cmd::StemsPlay> (R"({"type":"stems.play","fromBeat":128,"launch":"bar"})");
    CHECK_EQ (play.fromBeat, 128.0);
    CHECK (play.launch == LaunchQuantize::bar);
    CHECK (parsed<cmd::StemsPlay> (R"({"type":"stems.play","fromBeat":-4.5,"launch":"now"})").launch == LaunchQuantize::now);
    CHECK (parsed<cmd::StemsPlay> (R"({"type":"stems.play","fromBeat":0,"launch":"beat"})").launch == LaunchQuantize::beat);
    CHECK_EQ (errorOf (R"({"type":"stems.play","fromBeat":0,"launch":"phrase"})"), std::string ("stems.play: launch must be \"now\", \"beat\" or \"bar\""));
    CHECK_EQ (errorOf (R"({"type":"stems.play","launch":"bar"})"), std::string ("stems.play: fromBeat must be a number"));
}

TEST_CASE ("contract: stems.mix names a stem; the fields it leaves out keep their value, the ones it sends must be the right type")
{
    const auto all = parsed<cmd::StemsMix> (R"({"type":"stems.mix","stem":"bass","mute":true,"solo":false,"gainDb":-3.5})");
    CHECK (all.stem == StemId::bass);
    CHECK (all.mute == std::optional<bool> (true));
    CHECK (all.solo == std::optional<bool> (false));
    CHECK (all.gainDb == std::optional<double> (-3.5));
    const auto one = parsed<cmd::StemsMix> (R"({"type":"stems.mix","stem":"other","solo":true})");
    CHECK (! one.mute.has_value() && one.solo == std::optional<bool> (true) && ! one.gainDb.has_value());

    CHECK_EQ (errorOf (R"({"type":"stems.mix","mute":true})"), std::string ("stems.mix: stem must be one of vocals, drums, bass, piano, guitar, other"));
    CHECK_EQ (errorOf (R"({"type":"stems.mix","stem":"bass","mute":1})"), std::string ("stems.mix: mute must be true or false"));
    CHECK_EQ (errorOf (R"({"type":"stems.mix","stem":"bass","solo":"yes"})"), std::string ("stems.mix: solo must be true or false"));
    CHECK_EQ (errorOf (R"({"type":"stems.mix","stem":"bass","gainDb":"-3"})"), std::string ("stems.mix: gainDb must be a number"));
}

TEST_CASE ("contract: stems.loop is a region whose end comes after its start, or null")
{
    const auto on = parsed<cmd::StemsLoop> (R"({"type":"stems.loop","loop":{"startBeat":128,"endBeat":192}})");
    CHECK (on.loop == std::optional<LoopRegion> (LoopRegion { 128, 192 }));
    CHECK (! parsed<cmd::StemsLoop> (R"({"type":"stems.loop","loop":null})").loop.has_value());
    CHECK_EQ (errorOf (R"({"type":"stems.loop"})"), std::string ("stems.loop: loop must be an object or null"));
    CHECK_EQ (errorOf (R"({"type":"stems.loop","loop":[128,192]})"), std::string ("stems.loop: loop must be an object or null"));
    CHECK_EQ (errorOf (R"({"type":"stems.loop","loop":{"startBeat":192,"endBeat":128}})"), std::string ("stems.loop loop: endBeat must be after startBeat"));
    CHECK_EQ (errorOf (R"({"type":"stems.loop","loop":{"startBeat":0}})"), std::string ("stems.loop loop: endBeat must be a number"));
}

TEST_CASE ("contract: stems.follow is a start mark to follow the host's transport from, or null")
{
    CHECK (parsed<cmd::StemsFollow> (R"({"type":"stems.follow","follow":{"fromBeat":128}})").follow == std::optional<Follow> (Follow { 128 }));
    CHECK (parsed<cmd::StemsFollow> (R"({"type":"stems.follow","follow":{"fromBeat":-4.5}})").follow == std::optional<Follow> (Follow { -4.5 }));
    CHECK (! parsed<cmd::StemsFollow> (R"({"type":"stems.follow","follow":null})").follow.has_value());
    CHECK_EQ (errorOf (R"({"type":"stems.follow"})"), std::string ("stems.follow: follow must be an object or null"));
    CHECK_EQ (errorOf (R"({"type":"stems.follow","follow":true})"), std::string ("stems.follow: follow must be an object or null"));
    CHECK_EQ (errorOf (R"({"type":"stems.follow","follow":[128]})"), std::string ("stems.follow: follow must be an object or null"));
    CHECK_EQ (errorOf (R"({"type":"stems.follow","follow":{}})"), std::string ("stems.follow follow: fromBeat must be a number"));
    CHECK_EQ (errorOf (R"({"type":"stems.follow","follow":{"fromBeat":"128"}})"), std::string ("stems.follow follow: fromBeat must be a number"));
}

TEST_CASE ("contract: drag.set lists chips, one bad item refuses the whole command; drag.start needs absolute files")
{
    const auto set = parsed<cmd::DragSet> (R"({"type":"drag.set","items":[{"id":"vocals","file":"{root}/r/vocals.wav","label":"VOCALS"},{"id":"drums","file":"{root}/r/drums.wav","label":"DRUMS"}]})");
    CHECK_EQ (set.items.size(), (size_t) 2);
    if (set.items.size() == 2)
        CHECK (set.items[1] == (DragItem { "drums", juce::File (sttest::onDisk ("/r/drums.wav")), "DRUMS" }));
    CHECK (parsed<cmd::DragSet> (R"({"type":"drag.set","items":[]})").items.empty());
    // null: still to be made. Left out, or not a path, it is refused.
    const auto toMake = parsed<cmd::DragSet> (R"({"type":"drag.set","items":[{"id":"bass","file":null,"label":"BASS"}]})");
    CHECK (toMake.items.size() == 1 && toMake.items[0].toMake());
    CHECK (! set.items.empty() && ! set.items[0].toMake());
    CHECK_EQ (errorOf (R"({"type":"drag.set","items":[{"id":"a","label":"A"}]})"), std::string ("drag.set item: file must be a non-empty string"));
    CHECK_EQ (errorOf (R"({"type":"drag.set","items":[{"id":"a","file":"{root}/x/a.wav"}]})"), std::string ("drag.set item: label must be a non-empty string"));
    CHECK_EQ (errorOf (R"({"type":"drag.set","items":[{"id":"a","file":"x/a.wav","label":"A"}]})"), std::string ("drag.set item: file must be an absolute path"));
    CHECK_EQ (errorOf (R"({"type":"drag.set"})"), std::string ("drag.set: items must be an array"));

    const auto start = parsed<cmd::DragStart> (R"({"type":"drag.start","files":["{root}/r/vocals.wav","{root}/r/bass.wav"]})");
    CHECK_EQ (start.files.size(), (size_t) 2);
    CHECK_EQ (errorOf (R"({"type":"drag.start","files":[]})"), std::string ("drag.start: files must be a non-empty array"));
    CHECK_EQ (errorOf (R"({"type":"drag.start","files":["vocals.wav"]})"), std::string ("drag.start: files must hold absolute paths"));
    CHECK_EQ (errorOf (R"({"type":"drag.start","files":[3]})"), std::string ("drag.start: files must hold absolute paths"));
}

TEST_CASE ("contract: state.save keeps any object; reveal needs an absolute file")
{
    CHECK_EQ (shape (parsed<cmd::StateSave> (R"({"type":"state.save","ui":{"song":"s1","tempo":{"target":"live"}}})").ui),
              shape (json (R"({"song":"s1","tempo":{"target":"live"}})")));
    CHECK_EQ (errorOf (R"({"type":"state.save","ui":"x"})"), std::string ("state.save: ui must be an object"));
    // Copies: getFullPathName is a reference into a File that goes with the full expression.
    CHECK_EQ (juce::String (parsed<cmd::Reveal> (R"({"type":"reveal","file":"{root}/x/a.wav"})").file.getFullPathName()),
              juce::String (juce::File (sttest::onDisk ("/x/a.wav")).getFullPathName()));
    CHECK_EQ (errorOf (R"({"type":"reveal","file":""})"), std::string ("reveal: file must be a non-empty string"));
    CHECK_EQ (errorOf (R"({"type":"reveal","file":"Music/Stemista"})"), std::string ("reveal: file must be an absolute path"));
    // The engine's stemsFolder is "~/Music/Stemista" by default: the home's.
    CHECK_EQ (juce::String (parsed<cmd::Reveal> (R"({"type":"reveal","file":"~/Music/Stemista"})").file.getFullPathName()),
              juce::String (st::paths::home().getChildFile ("Music/Stemista").getFullPathName()));
    CHECK_EQ (errorOf (R"({"type":"state.save","ui":[1]})"), std::string ("state.save: ui must be an object"));
}

TEST_CASE ("contract: st_state has engineStarting, player, savedUi and build")
{
    PluginState state;
    state.build = juce::String::fromUTF8 ("0.1.0 (3) \xc2\xb7 abc1234");
    CHECK_EQ (shape (bridge::toVar (state)),
              shape (json (R"({"engineStarting":false,"player":null,"savedUi":null,"build":"0.1.0 (3) · abc1234"})")));

    PlayerState p;
    p.songId = "s1";
    p.renderId = "r9";
    p.bpm = 124;
    p.firstBeat = -8;
    p.stems = { StemId::vocals, StemId::drums, StemId::bass, StemId::other };
    p.loading = false;
    p.status = PlayerStatus::armed;
    p.launch = LaunchQuantize::beat;
    p.loop = LoopRegion { 128, 192 };
    p.follow = Follow { 128 };
    p.mix[(size_t) StemId::vocals] = StemMix { false, true, -1.5 };
    p.mix[(size_t) StemId::bass] = StemMix {};
    p.speed = 1.0161;
    state.engineStarting = true;
    state.player = p;
    state.savedUi = R"({"tab":"stems"})";
    CHECK_EQ (shape (bridge::toVar (state)),
              shape (json (R"({"engineStarting":true,"player":{"songId":"s1","renderId":"r9","bpm":124.0,"firstBeat":-8.0,)"
                           R"("stems":["vocals","drums","bass","other"],"loading":false,"status":"armed","launch":"beat",)"
                           R"("loop":{"startBeat":128.0,"endBeat":192.0},"follow":{"fromBeat":128.0},)"
                           R"("mix":{"vocals":{"mute":false,"solo":true,"gainDb":-1.5},"bass":{"mute":false,"solo":false,"gainDb":0.0}},)"
                           R"("speed":1.0161,"error":null},"savedUi":{"tab":"stems"},"build":"0.1.0 (3) · abc1234"})")));

    p.loop.reset();
    p.follow.reset();
    p.error = juce::String ("No vocals file at /x/v.wav");
    p.status = PlayerStatus::playing;
    state.player = p;
    const auto v = bridge::toVar (state);
    CHECK (v["player"]["loop"].isVoid());
    CHECK (v["player"].getDynamicObject()->hasProperty ("follow") && v["player"]["follow"].isVoid());
    CHECK_EQ (v["player"]["status"].toString(), juce::String ("playing"));
    CHECK_EQ (v["player"]["error"].toString(), juce::String ("No vocals file at /x/v.wav"));
}

TEST_CASE ("contract: st_transport carries bpm, sig, ppq, barStartPpq, playing, sampleRate, source, songBeat and the levels of the stems that played")
{
    TransportTick tick;
    tick.bpm = 124;
    tick.sigNumerator = 3;
    tick.sigDenominator = 4;
    tick.ppq = 37.5;
    tick.barStartPpq = 36;
    tick.playing = true;
    tick.sampleRate = 48000;
    tick.fromHost = true;
    CHECK_EQ (shape (bridge::toVar (tick)),
              shape (json (R"({"bpm":124.0,"sig":[3,4],"ppq":37.5,"barStartPpq":36.0,"playing":true,"sampleRate":48000.0,"source":"host","songBeat":null,"levels":{}})")));
    tick.fromHost = false;
    tick.songBeat = 141.25;
    tick.levels[(size_t) StemId::drums] = Level { -6.1, -12.4 };
    const auto v = bridge::toVar (tick);
    CHECK_EQ (v["source"].toString(), juce::String ("internal"));
    CHECK_EQ ((double) v["songBeat"], 141.25);
    CHECK_EQ ((double) v["levels"]["drums"]["peak"], -6.1);
    CHECK_EQ ((double) v["levels"]["drums"]["rms"], -12.4);
    CHECK (! v["levels"].getDynamicObject()->hasProperty ("vocals"));
}

TEST_CASE ("contract: every result says ok, with its fields beside it, or an error")
{
    CHECK_EQ (shape (bridge::ok()), shape (json (R"({"ok":true})")));
    CHECK_EQ (shape (bridge::ok (json (R"({"status":404,"json":{"error":"No song","fix":"Pick another"}})"))),
              shape (json (R"({"ok":true,"status":404,"json":{"error":"No song","fix":"Pick another"}})")));
    CHECK_EQ (shape (bridge::ok (json (R"({"ok":false})"))), shape (json (R"({"ok":true})")));
    CHECK_EQ (shape (bridge::failure ("Editor closed")), shape (json (R"({"ok":false,"error":"Editor closed"})")));
}

TEST_CASE ("contract: the session keeps the ui and the player's render, mix, loop, launch and FOLLOW LIVE; another plugin's state or garbage is no session")
{
    Session session;
    session.ui = juce::JSON::toString (json (R"({"song":"s1","keyTarget":"live"})"), true);
    SavedPlayer p;
    p.load = cmd::StemsLoad { "s1", "r2", 124, -8, { { StemId::vocals, juce::File (sttest::onDisk ("/m/v.wav")) }, { StemId::bass, juce::File (sttest::onDisk ("/m/b.wav")) } } };
    p.launch = LaunchQuantize::beat;
    p.loop = LoopRegion { 64, 128 };
    p.follow = Follow { 64 };
    p.mix[(size_t) StemId::bass] = StemMix { true, false, -6 };
    session.player = p;
    const auto text = bridge::sessionToJson (session);
    CHECK_EQ (shape (juce::JSON::parse (text)["player"]["follow"]), shape (json (R"({"fromBeat":64.0})")));
    const auto back = bridge::sessionFromJson (text);
    CHECK (back.has_value());
    if (back)
    {
        CHECK_EQ (shape (juce::JSON::parse (back->ui)), shape (json (R"({"song":"s1","keyTarget":"live"})")));
        CHECK (back->player == session.player);
    }
    // FOLLOW LIVE off is kept off; a set saved before it existed (no "follow") opens with it off.
    p.follow.reset();
    session.player = p;
    CHECK (bridge::sessionFromJson (bridge::sessionToJson (session)) == std::optional<Session> (session));
    const auto older = bridge::sessionFromJson (sttest::rooted (R"({"stemista":1,"player":{"load":{"songId":"s","renderId":"r","bpm":124,"firstBeat":0,)"
                                                                R"("files":[{"stem":"vocals","file":"{root}/m/v.wav"}]},"launch":"bar","loop":null,"mix":{}}})"));
    CHECK (older && older->player && ! older->player->follow.has_value());

    CHECK (bridge::sessionFromJson (R"({"stemista":1})") == std::optional<Session> (Session {}));
    CHECK (bridge::sessionFromJson (bridge::sessionToJson (Session {})) == std::optional<Session> (Session {}));
    CHECK (! bridge::sessionFromJson (R"({"stemista":2})"));
    CHECK (! bridge::sessionFromJson (R"({"version":1,"lanes":[]})"));   // another plugin's
    CHECK (! bridge::sessionFromJson ("not json"));
    CHECK (! bridge::sessionFromJson (""));
    // A player whose load does not hold is dropped, the ui kept.
    const auto broken = bridge::sessionFromJson (R"({"stemista":1,"ui":{"a":1},"player":{"load":{"songId":"s"}}})");
    CHECK (broken.has_value() && ! broken->player.has_value() && broken->ui.isNotEmpty());
}
