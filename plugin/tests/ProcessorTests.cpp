// The processor and its editor as a host and the page drive them: stems.load reads and resamples
// WAVs off the message thread, the mix commands set what plays, the Live set keeps the page's state
// and the player's render, and every st_command answers, ok or with the reason. The editor is never
// put on the desktop: no window.

#include "Test.h"

#include "../src/audio/AudioFile.h"
#include "../src/plugin/PluginEditor.h"
#include "../src/plugin/PluginProcessor.h"

#include <memory>
#include <optional>

using namespace st;

namespace
{
    /** Dispatches the message thread's queue until `done`, for 10 s at most. */
    bool dispatchUntil (const std::function<bool()>& done)
    {
        for (int i = 0; i < 1000 && ! done(); ++i)
            juce::MessageManager::getInstance()->runDispatchLoopUntil (10);
        return done();
    }

    juce::File scratch (const juce::String& name)
    {
        auto dir = st::paths::home().getChildFile ("renders-" + juce::Uuid().toString().substring (0, 8));
        dir.createDirectory();
        return dir.getChildFile (name);
    }

    /** A WAV of `seconds` of a constant `value` (left) and -value (right). */
    juce::File constantWav (const juce::String& name, float value, double rate, double seconds)
    {
        const auto file = scratch (name);
        juce::AudioBuffer<float> b (2, (int) (rate * seconds));
        juce::FloatVectorOperations::fill (b.getWritePointer (0), value, b.getNumSamples());
        juce::FloatVectorOperations::fill (b.getWritePointer (1), -value, b.getNumSamples());
        writeWav (file, b, rate);
        return file;
    }

    juce::var json (const char* text) { return juce::JSON::parse (juce::String::fromUTF8 (text)); }

    /** stems.load through the processor, waiting for its reply. */
    juce::var load (StemistaProcessor& p, const cmd::StemsLoad& l)
    {
        auto result = std::make_shared<juce::var>();
        p.loadStems (l, [result] (const juce::var& r) { *result = r; });
        dispatchUntil ([result] { return result->isObject(); });
        return *result;
    }

    struct Head final : juce::AudioPlayHead
    {
        double ppq = 0, bpm = 120, rate = 48000;
        bool playing = true;
        juce::Optional<PositionInfo> getPosition() const override
        {
            PositionInfo p;
            p.setBpm (bpm);
            p.setPpqPosition (ppq);
            p.setIsPlaying (playing);
            p.setTimeSignature (TimeSignature { 4, 4 });
            return p;
        }
    };

    /** `blocks` blocks of 512 through processBlock, the head advancing; the left channel out. */
    std::vector<float> play (StemistaProcessor& p, Head& head, int blocks)
    {
        juce::AudioBuffer<float> buffer (2, 512);
        juce::MidiBuffer midi;
        std::vector<float> out;
        for (int b = 0; b < blocks; ++b)
        {
            buffer.clear();
            p.processBlock (buffer, midi);
            out.insert (out.end(), buffer.getReadPointer (0), buffer.getReadPointer (0) + 512);
            if (head.playing)
                head.ppq += 512 * head.bpm / (60.0 * head.rate);
            p.player().handoff.collect();
        }
        return out;
    }

    /** What the page hears when it sends `command`, as the editor answers it. */
    juce::var send (StemistaEditor& editor, const juce::var& command)
    {
        auto result = std::make_shared<juce::var>();
        editor.handleCommand (command, [result] (const juce::var& r) { *result = r; });
        dispatchUntil ([result] { return result->isObject(); });
        return *result;
    }

    struct HostEar final : juce::AudioProcessorListener
    {
        int stateChanged = 0;
        void audioProcessorParameterChanged (juce::AudioProcessor*, int, float) override {}
        void audioProcessorChanged (juce::AudioProcessor*, const ChangeDetails& details) override
        {
            stateChanged += details.nonParameterStateChanged ? 1 : 0;
        }
    };
}

TEST_CASE ("processor: one stereo output, no input; its name is shared/product.json's")
{
    StemistaProcessor p;
    CHECK_EQ (p.getTotalNumOutputChannels(), 2);
    CHECK_EQ (p.getTotalNumInputChannels(), 0);
    CHECK_EQ (p.getName(), juce::String (STEMISTA_NAME));
    CHECK (p.pluginState().build.startsWith (JucePlugin_VersionString " ("));
    CHECK (! p.pluginState().player.has_value());
}

TEST_CASE ("processor: stems.load reads 48 kHz WAVs into a 44.1 kHz host, and the mix plays what mute and solo say")
{
    StemistaProcessor p;
    Head head;
    head.rate = 44100;
    p.setPlayHead (&head);
    p.prepareToPlay (44100, 512);
    const auto vocals = constantWav ("vocals.wav", 0.1f, 48000, 2);
    const auto drums = constantWav ("drums.wav", 0.2f, 48000, 2);
    const auto bass = constantWav ("bass.wav", 0.4f, 48000, 2);
    const cmd::StemsLoad l { "song1", "render1", 120, 0, { { StemId::vocals, vocals }, { StemId::drums, drums }, { StemId::bass, bass } } };
    const auto result = load (p, l);
    CHECK ((bool) result["ok"]);
    auto state = p.pluginState();
    CHECK (state.player.has_value());
    if (! state.player)
        return;
    CHECK_EQ (state.player->renderId, std::string ("render1"));
    CHECK (! state.player->loading);
    CHECK (state.player->stems == (std::vector<StemId> { StemId::vocals, StemId::drums, StemId::bass }));
    CHECK (state.player->mix[(size_t) StemId::drums] == std::optional<StemMix> (StemMix {}));
    CHECK (! state.player->mix[(size_t) StemId::piano].has_value());

    CHECK (! p.playStems ({ 0, LaunchQuantize::bar }));
    CHECK (p.pluginState().player->status == PlayerStatus::armed);   // until the audio thread takes it
    auto out = play (p, head, 40);
    CHECK_NEAR (out[1000], 0.7, 1e-4);
    CHECK (p.pluginState().player->status == PlayerStatus::playing);

    p.mixStem ({ StemId::drums, true, std::nullopt, std::nullopt });            // mute drums
    out = play (p, head, 10);
    CHECK_NEAR (out.back(), 0.5, 1e-4);
    p.mixStem ({ StemId::vocals, std::nullopt, true, std::nullopt });            // solo vocals
    out = play (p, head, 10);
    CHECK_NEAR (out.back(), 0.1, 1e-4);
    p.mixStem ({ StemId::drums, std::nullopt, true, std::nullopt });             // solo drums too, but they are muted
    out = play (p, head, 10);
    CHECK_NEAR (out.back(), 0.1, 1e-4);
    p.mixStem ({ StemId::drums, false, std::nullopt, -6.0 });                    // unmute, -6 dB
    p.transportTick();                                                           // the levels so far, taken
    out = play (p, head, 10);
    CHECK_NEAR (out.back(), 0.1 + 0.2 * 0.5011872, 1e-4);
    state = p.pluginState();
    CHECK (state.player->mix[(size_t) StemId::drums] == std::optional<StemMix> (StemMix { false, true, -6.0 }));

    const auto tick = p.transportTick();
    CHECK (tick.fromHost);
    CHECK (tick.playing);
    CHECK_EQ (tick.sampleRate, 44100.0);
    CHECK (tick.songBeat.has_value());
    CHECK (tick.levels[(size_t) StemId::vocals].has_value());
    CHECK (! tick.levels[(size_t) StemId::bass].has_value());   // out of the solo: silent
    CHECK (! tick.levels[(size_t) StemId::piano].has_value());

    p.stopStems();
    out = play (p, head, 4);
    CHECK_EQ (out.back(), 0.0f);
    p.setPlayHead (nullptr);
}

TEST_CASE ("processor: a load that fails says why; a later load wins over an earlier one; stems.play needs a load")
{
    StemistaProcessor p;
    p.prepareToPlay (48000, 512);
    CHECK_EQ (p.playStems ({ 0, LaunchQuantize::bar }).value_or (""), std::string ("No render loaded: stems.load one first"));

    const auto missing = scratch ("nothing.wav");
    auto result = load (p, { "s", "r1", 124, 0, { { StemId::vocals, missing } } });
    CHECK (! (bool) result["ok"]);
    CHECK_EQ (result["error"].toString(), "No vocals file at " + missing.getFullPathName());
    auto state = p.pluginState();
    CHECK (state.player && state.player->error == std::optional<juce::String> ("No vocals file at " + missing.getFullPathName()));

    const auto text = scratch ("notes.wav");
    text.replaceWithText ("not audio");
    result = load (p, { "s", "r2", 124, 0, { { StemId::vocals, text } } });
    CHECK (result["error"].toString().endsWith ("is not audio " STEMISTA_NAME " can read"));

    const auto a = constantWav ("a.wav", 0.1f, 48000, 1), b = constantWav ("b.wav", 0.1f, 44100, 1);
    result = load (p, { "s", "r3", 124, 0, { { StemId::vocals, a }, { StemId::bass, b } } });
    CHECK (result["error"].toString().startsWith ("The stems of one render must share a sample rate"));

    // Two loads in a row: the first hears it was replaced, the second wins.
    auto first = std::make_shared<juce::var>(), second = std::make_shared<juce::var>();
    p.loadStems ({ "s", "r4", 124, 0, { { StemId::vocals, a } } }, [first] (const juce::var& r) { *first = r; });
    p.loadStems ({ "s", "r5", 124, -4, { { StemId::vocals, a } } }, [second] (const juce::var& r) { *second = r; });
    dispatchUntil ([&] { return first->isObject() && second->isObject(); });
    CHECK_EQ ((*first)["error"].toString(), juce::String ("A later stems.load replaced this one"));
    CHECK ((bool) (*second)["ok"]);
    state = p.pluginState();
    CHECK (state.player && state.player->renderId == "r5" && ! state.player->error);

    p.unloadStems();
    CHECK (! p.pluginState().player.has_value());
}

TEST_CASE ("processor: the Live set keeps the page's state and the player's render, mix, loop, launch and FOLLOW LIVE, and loads the render back")
{
    juce::MemoryBlock saved;
    const auto vocals = constantWav ("vocals.wav", 0.3f, 48000, 2);
    {
        StemistaProcessor p;
        p.prepareToPlay (48000, 512);
        HostEar host;
        p.addListener (&host);
        const auto ui = juce::JSON::toString (json (R"({"song":"s1","selected":"vocals"})"), true);
        p.saveUi (ui);
        CHECK_EQ (host.stateChanged, 1);
        p.saveUi (ui);   // the same again: no change
        CHECK_EQ (host.stateChanged, 1);
        CHECK ((bool) load (p, { "s1", "r1", 124, -4, { { StemId::vocals, vocals } } })["ok"]);
        CHECK_EQ (host.stateChanged, 2);   // a render to keep
        p.mixStem ({ StemId::vocals, std::nullopt, std::nullopt, -3.0 });
        p.setLoop (LoopRegion { 16, 32 });
        CHECK (! p.playStems ({ 4, LaunchQuantize::beat }));
        CHECK_EQ (host.stateChanged, 4);
        p.setFollow (Follow { 16 });
        CHECK_EQ (host.stateChanged, 5);
        p.setFollow (Follow { 16 });   // the same again: no change
        CHECK_EQ (host.stateChanged, 5);
        p.removeListener (&host);
        p.getStateInformation (saved);
    }

    StemistaProcessor reopened;
    HostEar host;
    reopened.addListener (&host);
    reopened.prepareToPlay (48000, 512);
    reopened.setStateInformation (saved.getData(), (int) saved.getSize());
    CHECK_EQ (reopened.savedUi(), juce::JSON::toString (json (R"({"song":"s1","selected":"vocals"})"), true));
    CHECK (dispatchUntil ([&] { const auto s = reopened.pluginState(); return s.player && ! s.player->loading; }));
    const auto state = reopened.pluginState();
    CHECK (state.player && state.player->renderId == "r1" && state.player->firstBeat == -4.0 && ! state.player->error);
    CHECK (state.player && state.player->launch == LaunchQuantize::beat);
    CHECK (state.player && state.player->loop == std::optional<LoopRegion> (LoopRegion { 16, 32 }));
    CHECK (state.player && state.player->follow == std::optional<Follow> (Follow { 16 }));
    CHECK (state.player && state.player->mix[(size_t) StemId::vocals] == std::optional<StemMix> (StemMix { false, false, -3.0 }));
    CHECK (state.player && state.player->status == PlayerStatus::stopped);
    CHECK_EQ (host.stateChanged, 0);   // what the host loads is no change
    reopened.removeListener (&host);

    // Garbage, or another plugin's state, changes nothing.
    const juce::String garbage ("{\"version\":1}");
    reopened.setStateInformation (garbage.toRawUTF8(), (int) garbage.getNumBytesAsUTF8());
    CHECK (reopened.pluginState().player.has_value());
}

TEST_CASE ("processor: a render read at one rate is read again when the host's rate changes")
{
    StemistaProcessor p;
    p.prepareToPlay (48000, 512);
    const auto vocals = constantWav ("vocals.wav", 0.3f, 48000, 1);
    CHECK ((bool) load (p, { "s1", "r1", 124, 0, { { StemId::vocals, vocals } } })["ok"]);
    p.prepareToPlay (44100, 512);
    // The 30 Hz timer reads it again at 44.1 kHz and hands it over.
    juce::AudioBuffer<float> buffer (2, 512);
    juce::MidiBuffer midi;
    const int before = p.player().report.serial.load();
    CHECK (dispatchUntil ([&] { p.processBlock (buffer, midi); return p.player().report.serial.load() != before; }));
}

TEST_CASE ("editor: every st_command answers: ok, or ok:false with the reason; malformed ones are refused")
{
    StemistaProcessor p;
    p.prepareToPlay (48000, 512);
    std::unique_ptr<juce::AudioProcessorEditor> base (p.createEditorIfNeeded());
    auto* editor = dynamic_cast<StemistaEditor*> (base.get());
    CHECK (editor != nullptr);
    if (editor == nullptr)
        return;
    CHECK_EQ (editor->getWidth(), 1280);
    CHECK_EQ (editor->getHeight(), 840 + DragStrip::kHeight);
    CHECK (! editor->isResizable());

    const auto vocals = constantWav ("vocals.wav", 0.3f, 48000, 1);
    // In a command's JSON: forward slashes on Windows too, which need no escaping.
    const auto path = vocals.getFullPathName().replaceCharacter ('\\', '/');
    const auto command = [] (const juce::String& text) { return juce::JSON::parse (juce::String (sttest::rooted (text.toStdString()))); };
    const auto ok = [&] (const juce::String& text) { return (bool) send (*editor, command (text))["ok"]; };
    const auto error = [&] (const juce::String& text) { return send (*editor, command (text))["error"].toString(); };
    const auto nowhere = juce::File (sttest::onDisk ("/nowhere/x.wav")).getFullPathName();

    CHECK (ok (R"({"type":"ui.ready"})"));
    CHECK_EQ (error (R"({"type":"stems.play","fromBeat":0,"launch":"bar"})"), juce::String ("No render loaded: stems.load one first"));
    CHECK (ok (R"({"type":"stems.load","songId":"s","renderId":"r","bpm":124,"firstBeat":0,"files":[{"stem":"vocals","file":")" + path + R"("}]})"));
    CHECK (ok (R"({"type":"stems.play","fromBeat":0,"launch":"bar"})"));
    CHECK (ok (R"({"type":"stems.mix","stem":"vocals","gainDb":-2})"));
    CHECK (ok (R"({"type":"stems.loop","loop":{"startBeat":0,"endBeat":16}})"));
    CHECK (ok (R"({"type":"stems.loop","loop":null})"));
    CHECK (ok (R"({"type":"stems.follow","follow":{"fromBeat":32}})"));
    CHECK (p.pluginState().player->follow == std::optional<Follow> (Follow { 32 }));
    CHECK (ok (R"({"type":"stems.follow","follow":null})"));
    CHECK (! p.pluginState().player->follow.has_value());
    CHECK_EQ (error (R"({"type":"stems.follow","follow":{"fromBeat":"x"}})"), juce::String ("stems.follow follow: fromBeat must be a number"));
    CHECK (ok (R"({"type":"stems.stop"})"));
    CHECK (ok (R"({"type":"drag.set","items":[{"id":"vocals","file":")" + path + R"(","label":"VOCALS"},{"id":"gone","file":"{root}/nowhere/x.wav","label":"GONE"}]})"));
    CHECK_EQ (editor->dragStrip().chipCount(), (size_t) 2);
    CHECK (ok (R"({"type":"state.save","ui":{"a":1}})"));
    CHECK_EQ (p.savedUi(), juce::JSON::toString (json (R"({"a":1})"), true));
    // No window holds the editor here, and no button is held: the drag says why it did not start.
    CHECK (error (R"({"type":"drag.start","files":[")" + path + R"("]})").isNotEmpty());
    CHECK_EQ (error (R"({"type":"drag.start","files":["{root}/nowhere/x.wav"]})"), "Not found: " + nowhere);
    CHECK_EQ (error (R"({"type":"reveal","file":"{root}/nowhere/x.wav"})"), "Not found: " + nowhere);
    CHECK (ok (R"({"type":"stems.unload"})"));
    CHECK (! p.pluginState().player.has_value());

    // Malformed: refused, never thrown.
    CHECK_EQ (error (R"({"type":"stems.mix","stem":"kazoo"})"), juce::String ("stems.mix: stem must be one of vocals, drums, bass, piano, guitar, other"));
    CHECK_EQ (error (R"({"type":"nope"})"), juce::String ("Unknown command nope"));
    CHECK_EQ (send (*editor, juce::var())["error"].toString(), juce::String ("A command must be an object"));

    p.editorBeingDeleted (base.get());
    base.reset();
}

TEST_CASE ("editor: closing the plugin window leaves the stems playing")
{
    StemistaProcessor p;
    Head head;
    p.setPlayHead (&head);
    p.prepareToPlay (48000, 512);
    CHECK ((bool) load (p, { "s", "r", 120, 0, { { StemId::vocals, constantWav ("v.wav", 0.5f, 48000, 4) } } })["ok"]);
    {
        std::unique_ptr<juce::AudioProcessorEditor> editor (p.createEditorIfNeeded());
        CHECK (! p.playStems ({ 0, LaunchQuantize::now }));
        play (p, head, 4);
        p.editorBeingDeleted (editor.get());
    }
    CHECK_NEAR (play (p, head, 4).back(), 0.5, 1e-5);
    p.setPlayHead (nullptr);
}

TEST_CASE ("processor: a host that says it plays is taken at its word when it says it stopped: the player's own clock takes over on that block")
{
    StemistaProcessor p;
    Head head;
    p.setPlayHead (&head);
    p.prepareToPlay (48000, 512);
    CHECK ((bool) load (p, { "s", "r", 120, 0, { { StemId::vocals, constantWav ("v.wav", 0.5f, 48000, 4) } } })["ok"]);
    CHECK (! p.playStems ({ 0, LaunchQuantize::now }));
    play (p, head, 8);
    CHECK (p.transportTick().fromHost);
    head.playing = false;   // its ppq moved on by the last block, where the stop leaves it
    play (p, head, 1);
    const auto tick = p.transportTick();
    CHECK (! tick.fromHost);   // this very block: not one later, as for a host that never says it plays
    CHECK (tick.playing);
    CHECK_NEAR (tick.ppq, head.ppq, 1e-9);
    p.setPlayHead (nullptr);
}

namespace
{
    /** A host that never says it plays (Live as AU), whose ppq moves on anyway, and loops [0, 8). */
    struct SilentHost final : juce::AudioPlayHead
    {
        double ppq = 0, bpm = 124, rate = 44100;
        juce::Optional<PositionInfo> getPosition() const override
        {
            PositionInfo p;
            p.setBpm (bpm);
            p.setPpqPosition (ppq);
            p.setIsPlaying (false);
            p.setTimeSignature (TimeSignature { 4, 4 });
            return p;
        }
    };
}

TEST_CASE ("processor: a host that never says it plays: its moving ppq plays, through every loop wrap, and a start re-arms where it began")
{
    StemistaProcessor p;
    SilentHost host;
    p.setPlayHead (&host);
    p.prepareToPlay (44100, 512);
    CHECK ((bool) load (p, { "s", "r", 124, 0, { { StemId::vocals, constantWav ("v.wav", 0.5f, 44100, 30) } } })["ok"]);
    juce::AudioBuffer<float> buffer (2, 512);
    juce::MidiBuffer midi;
    std::vector<float> out;
    const auto block = [&]
    {
        buffer.clear();
        p.processBlock (buffer, midi);
        out.insert (out.end(), buffer.getReadPointer (0), buffer.getReadPointer (0) + 512);
        p.player().handoff.collect();
    };
    // Stopped at 0: a start plays at once on the player's own clock.
    for (int b = 0; b < 4; ++b)
        block();
    CHECK (! p.playStems ({ 0, LaunchQuantize::bar }));
    for (int b = 0; b < 4; ++b)
        block();
    // Live starts from 0: its first block still reads 0, the next has moved on by one block.
    const auto started = out.size();
    const double blockBeats = 512 * host.bpm / (60.0 * host.rate);
    for (int b = 0; b < 600; ++b)
    {
        block();
        host.ppq += blockBeats;
        if (host.ppq >= 8)
            host.ppq -= 8;   // the loop wraps, split at its end as Live does
    }
    // From one block and 5 ms after the start to the end, through every wrap, the stem sounds.
    float quietest = 1;
    for (auto i = started + 512 + 512 + 300; i < out.size(); ++i)
        quietest = std::min (quietest, out[i]);
    CHECK_NEAR (quietest, 0.5, 1e-5);
    const auto tick = p.transportTick();
    CHECK (tick.fromHost);
    CHECK (tick.playing);
    p.setPlayHead (nullptr);
}

TEST_CASE ("processor: FOLLOW LIVE comes back with the set: the editor never opened, Live's play starts the stems from the start mark, its stop stops them")
{
    juce::MemoryBlock saved;
    {
        StemistaProcessor p;
        p.prepareToPlay (48000, 512);
        CHECK ((bool) load (p, { "s1", "r1", 120, 0, { { StemId::vocals, constantWav ("vocals.wav", 0.3f, 48000, 8) } } })["ok"]);
        p.setFollow (Follow { 4 });
        p.getStateInformation (saved);
    }

    StemistaProcessor reopened;
    Head head;
    head.ppq = 8;
    head.playing = false;   // Live opens the set stopped
    reopened.setPlayHead (&head);
    reopened.prepareToPlay (48000, 512);
    reopened.setStateInformation (saved.getData(), (int) saved.getSize());
    CHECK (dispatchUntil ([&] { const auto s = reopened.pluginState(); return s.player && ! s.player->loading; }));
    CHECK (reopened.getActiveEditor() == nullptr);
    CHECK_EQ (play (reopened, head, 8).back(), 0.0f);

    head.playing = true;   // Live's play, from bar 3: song beat 4 on its first sample, attack whole
    auto out = play (reopened, head, 40);
    CHECK_NEAR (out[0], 0.3, 1e-5);
    CHECK_NEAR (out.back(), 0.3, 1e-5);
    CHECK (reopened.pluginState().player->status == PlayerStatus::playing);
    const auto tick = reopened.transportTick();
    CHECK (tick.fromHost && tick.playing && tick.songBeat.has_value());
    if (tick.songBeat)
        CHECK_NEAR (*tick.songBeat, 4.0 + (40 * 512 - 1) / 24000.0, 1e-9);

    head.playing = false;   // Live's stop: 5 ms, then silence
    out = play (reopened, head, 8);
    CHECK_NEAR (out[0], 0.3, 1e-5);
    CHECK_EQ (out[300], 0.0f);
    CHECK_EQ (out.back(), 0.0f);
    CHECK (reopened.pluginState().player->status == PlayerStatus::stopped);
    reopened.setPlayHead (nullptr);
}

TEST_CASE ("processor: FOLLOW LIVE with a host that never says it plays: its moving ppq starts the stems in phase, and they stop when it stops moving")
{
    StemistaProcessor p;
    SilentHost host;
    host.ppq = 4;
    p.setPlayHead (&host);
    p.prepareToPlay (44100, 512);
    CHECK ((bool) load (p, { "s", "r", 124, 0, { { StemId::vocals, constantWav ("v.wav", 0.5f, 44100, 30) } } })["ok"]);
    p.setFollow (Follow { 0 });
    juce::AudioBuffer<float> buffer (2, 512);
    juce::MidiBuffer midi;
    std::vector<float> out;
    const auto block = [&]
    {
        buffer.clear();
        p.processBlock (buffer, midi);
        out.insert (out.end(), buffer.getReadPointer (0), buffer.getReadPointer (0) + 512);
        p.player().handoff.collect();
    };
    for (int b = 0; b < 4; ++b)
        block();
    CHECK_EQ (out.back(), 0.0f);
    // Live starts from 4: its first block still reads 4, the next has moved on by one block.
    const double blockBeats = 512 * host.bpm / (60.0 * host.rate);
    const auto started = out.size();
    for (int b = 0; b < 40; ++b)
    {
        block();
        host.ppq += blockBeats;
    }
    CHECK_EQ (out[started + 511], 0.0f);                    // the unseen first block
    CHECK_NEAR (out[started + 512 + 300], 0.5, 1e-5);       // a block on, after its 5 ms entry
    const auto tick = p.transportTick();
    CHECK (tick.songBeat.has_value());
    if (tick.songBeat)   // in phase with where Live started: song beat 0 at ppq 4
        CHECK_NEAR (*tick.songBeat, host.ppq - blockBeats + 511 * blockBeats / 512 - 4.0, 1e-9);
    // Live stops: the ppq stays; a block later it is seen stopped and the stems stop.
    for (int b = 0; b < 4; ++b)
        block();
    CHECK_EQ (out.back(), 0.0f);
    CHECK (p.pluginState().player->status == PlayerStatus::stopped);
    p.setPlayHead (nullptr);
}

TEST_CASE ("processor: a render that cannot be read again at a new rate is tried once, and says why")
{
    StemistaProcessor p;
    p.prepareToPlay (48000, 512);
    const auto vocals = constantWav ("vocals.wav", 0.3f, 48000, 1);
    CHECK ((bool) load (p, { "s1", "gone", 124, 0, { { StemId::vocals, vocals } } })["ok"]);
    vocals.deleteFile();
    p.prepareToPlay (44100, 512);
    CHECK (dispatchUntil ([&] { const auto s = p.pluginState(); return s.player && s.player->error.has_value(); }));
    CHECK (p.pluginState().player->error.value_or ("").startsWith ("Could not read the render again at 44100 Hz: No vocals file at "));
    // Half a second of timer ticks: no second try.
    juce::MessageManager::getInstance()->runDispatchLoopUntil (500);
    const auto log = st::paths::logs (st::paths::home()).getChildFile ("stemista.log").loadFileAsString();
    int tries = 0;
    for (const auto& line : juce::StringArray::fromLines (log))
        tries += line.contains ("stems: gone again at 44100 Hz") ? 1 : 0;
    CHECK_EQ (tries, 1);
}
