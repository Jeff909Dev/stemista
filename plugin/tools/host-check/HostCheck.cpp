// StemistaHostCheck: loads the built VST3 the way a DAW does and checks what Live relies on.
// node plugin/scripts/host-check.mjs builds and runs it, in a scratch home (CFFIXED_USER_HOME on
// macOS, STEMISTA_HOME on Windows), so the plugin's log and the render it reads never touch the
// user's own.
//
//   StemistaHostCheck <name>.vst3
//
// It hosts through JUCE's headless VST3 format: the hosted instance has no editor, so no window
// can exist, and the last check counts this process's windows. At 44.1 and 48 kHz, in blocks of
// 512 and of 333 samples, on a transport that plays from ppq 0 at 124 BPM, it checks the name, the
// buses, the latency and tail, that a fresh instance plays silence, that a Live set's state (the
// page's state, a render and FOLLOW LIVE) goes back into a new instance, which reads the render's
// WAV at the host's rate, and that the transport's stop and play then drive its stems with no editor
// ever made. Prints one JSON object per check: { check, config, ok, value }. Exits 1 when any check
// fails.

#include <juce_audio_formats/juce_audio_formats.h>
#include <juce_audio_processors_headless/juce_audio_processors_headless.h>
#include <juce_events/juce_events.h>

#if JUCE_WINDOWS
 #ifndef NOMINMAX
  #define NOMINMAX
 #endif
 #ifndef WIN32_LEAN_AND_MEAN
  #define WIN32_LEAN_AND_MEAN
 #endif
 #include <windows.h>
#else
 #include <CoreGraphics/CoreGraphics.h>
 #include <unistd.h>
#endif

#include <algorithm>
#include <cmath>
#include <iostream>
#include <limits>

namespace
{
constexpr double kBpm = 124;
int failures = 0;

/** The home the hosted plugin uses (src/engine/Paths.h): STEMISTA_HOME on Windows. */
juce::File home()
{
   #if JUCE_WINDOWS
    if (const auto root = juce::SystemStats::getEnvironmentVariable ("STEMISTA_HOME", {}); root.isNotEmpty() && juce::File::isAbsolutePath (root))
        return juce::File (root);
   #endif
    return juce::File::getSpecialLocation (juce::File::userHomeDirectory);
}

void report (const juce::String& check, const juce::String& config, bool ok, const juce::String& value)
{
    auto* row = new juce::DynamicObject();
    row->setProperty ("check", check);
    row->setProperty ("config", config);
    row->setProperty ("ok", ok);
    row->setProperty ("value", value);
    std::cout << juce::JSON::toString (juce::var (row), true) << std::endl;
    failures += ok ? 0 : 1;
}

/** The host's transport: from ppq 0 at kBpm, in 4/4, playing unless stopped. */
struct Transport final : juce::AudioPlayHead
{
    double rate = 44100;
    juce::int64 sample = 0;
    bool playing = true;

    juce::Optional<PositionInfo> getPosition() const override
    {
        const double ppq = (double) sample * kBpm / (60.0 * rate);
        PositionInfo p;
        p.setTimeInSamples (sample);
        p.setBpm (kBpm);
        p.setTimeSignature (TimeSignature { 4, 4 });
        p.setPpqPosition (ppq);
        p.setPpqPositionOfLastBarStart (std::floor (ppq / 4) * 4);
        p.setIsPlaying (playing);
        return p;
    }
};

struct Config
{
    double rate;
    int block;
    juce::String name() const { return juce::String (rate / 1000.0, 1) + " kHz · " + juce::String (block); }
};

struct Hosted
{
    std::unique_ptr<juce::AudioPluginInstance> plugin;
    Transport transport;
    juce::PluginDescription description;
    juce::String error;

    Hosted (const juce::File& bundle, const Config& config)
    {
        juce::VST3PluginFormatHeadless format;
        juce::OwnedArray<juce::PluginDescription> found;
        format.findAllTypesForFile (found, bundle.getFullPathName());
        if (found.isEmpty())
        {
            error = "no VST3 in " + bundle.getFullPathName();
            return;
        }
        description = *found[0];
        plugin = format.createInstanceFromDescription (description, config.rate, config.block, error);
        if (plugin == nullptr)
            return;
        transport.rate = config.rate;
        plugin->setPlayHead (&transport);
        plugin->enableAllBuses();
        plugin->prepareToPlay (config.rate, config.block);
    }

    ~Hosted()
    {
        if (plugin != nullptr)
            plugin->releaseResources();
    }

    /** `seconds` of blocks: the loudest sample out, NaN when one was not a number. */
    float play (double seconds, int block)
    {
        juce::AudioBuffer<float> buffer (2, block);
        juce::MidiBuffer midi;
        float loudest = 0;
        for (juce::int64 s = 0; s < (juce::int64) (seconds * transport.rate); s += block)
        {
            buffer.clear();
            transport.sample = s;
            plugin->processBlock (buffer, midi);
            for (int c = 0; c < 2; ++c)
                for (int i = 0; i < block; ++i)
                {
                    const float x = buffer.getSample (c, i);
                    if (! std::isfinite (x))
                        return std::numeric_limits<float>::quiet_NaN();
                    loudest = std::max (loudest, std::abs (x));
                }
            // The plugin's own message-thread work (a render it reads) goes on between blocks.
            juce::MessageManager::getInstance()->runDispatchLoopUntil (1);
        }
        return loudest;
    }
};

/** A render of one stem: two seconds of a 440 Hz tone at 48 kHz, as the engine writes them. */
juce::File writeRender()
{
    const auto file = home().getChildFile ("Music/Stemista/check/vocals.wav");
    file.getParentDirectory().createDirectory();
    juce::AudioBuffer<float> b (2, 96000);
    for (int i = 0; i < b.getNumSamples(); ++i)
        for (int c = 0; c < 2; ++c)
            b.setSample (c, i, 0.25f * (float) std::sin (2 * juce::MathConstants<double>::pi * 440 * i / 48000.0));
    file.deleteFile();
    std::unique_ptr<juce::OutputStream> stream = std::make_unique<juce::FileOutputStream> (file);
    juce::WavAudioFormat wav;
    auto writer = wav.createWriterFor (stream, juce::AudioFormatWriterOptions {}.withSampleRate (48000).withNumChannels (2).withBitsPerSample (32)
                                                   .withSampleFormat (juce::AudioFormatWriterOptions::SampleFormat::floatingPoint));
    if (writer != nullptr)
        writer->writeFromAudioSampleBuffer (b, 0, b.getNumSamples());
    return file;
}

/** A host's saved state as JUCE's VST3 host keeps it: the component's state, base64, in its XML. */
juce::MemoryBlock hostState (const juce::String& componentState)
{
    juce::XmlElement state ("VST3PluginState");
    state.createNewChildElement ("IComponent")->addTextElement (juce::MemoryBlock (componentState.toRawUTF8(), componentState.getNumBytesAsUTF8()).toBase64Encoding());
    juce::MemoryBlock out;
    juce::AudioProcessor::copyXmlToBinary (state, out);
    return out;
}

/** The plugin's own JSON inside a host state (the wrapper appends its private data after a NUL). */
juce::String componentJson (const juce::MemoryBlock& host)
{
    juce::MemoryBlock component;
    if (auto xml = juce::AudioProcessor::getXmlFromBinary (host.getData(), (int) host.getSize()))
        if (auto* part = xml->getChildByName ("IComponent"))
            component.fromBase64Encoding (part->getAllSubText());
    const auto* bytes = static_cast<const char*> (component.getData());
    const auto length = (int) (std::find (bytes, bytes + component.getSize(), '\0') - bytes);
    return juce::JSON::toString (juce::JSON::parse (juce::String::fromUTF8 (bytes, length)), true);
}

juce::String logText()
{
   #if JUCE_WINDOWS
    return home().getChildFile ("AppData/Local/Stemista/Logs/stemista.log").loadFileAsString();
   #else
    return home().getChildFile ("Library/Logs/Stemista/stemista.log").loadFileAsString();
   #endif
}

#if JUCE_WINDOWS
/** The top-level windows of this process a user could see (JUCE's own message windows never show). */
int windowsOfThisProcess()
{
    int count = 0;
    EnumWindows ([] (HWND window, LPARAM counted) -> BOOL
    {
        DWORD pid = 0;
        GetWindowThreadProcessId (window, &pid);
        if (pid == GetCurrentProcessId() && IsWindowVisible (window))
            ++*reinterpret_cast<int*> (counted);
        return TRUE;
    }, reinterpret_cast<LPARAM> (&count));
    return count;
}
#else
int windowsOfThisProcess()
{
    int count = 0;
    if (auto list = CGWindowListCopyWindowInfo (kCGWindowListOptionAll, kCGNullWindowID))
    {
        const auto me = (long) getpid();
        for (CFIndex i = 0; i < CFArrayGetCount (list); ++i)
        {
            auto info = (CFDictionaryRef) CFArrayGetValueAtIndex (list, i);
            long pid = 0;
            if (auto n = (CFNumberRef) CFDictionaryGetValue (info, kCGWindowOwnerPID))
                CFNumberGetValue (n, kCFNumberLongType, &pid);
            count += pid == me ? 1 : 0;
        }
        CFRelease (list);
    }
    return count;
}
#endif
}

int main (int argc, char** argv)
{
    if (argc != 2)
    {
        std::cerr << "usage: StemistaHostCheck <name>.vst3\n";
        return 2;
    }
    const juce::ScopedJuceInitialiser_GUI juce;
    const juce::File bundle (juce::String::fromUTF8 (argv[1]));
    const auto scratch = home();
    report ("runs in a scratch home", "all", scratch.getFullPathName().contains ("stemista-host-check"), scratch.getFullPathName());
    if (! scratch.getFullPathName().contains ("stemista-host-check"))
        return 1;
    const auto render = writeRender();

    for (const Config config : { Config { 44100, 512 }, Config { 44100, 333 }, Config { 48000, 512 }, Config { 48000, 333 } })
    {
        const auto c = config.name();
        Hosted hosted (bundle, config);
        if (hosted.plugin == nullptr)
        {
            report ("loads as a VST3", c, false, hosted.error);
            continue;
        }
        auto& p = *hosted.plugin;
        report ("loads as a VST3", c, true, hosted.description.descriptiveName + ", " + hosted.description.category);
        report ("name", c, p.getName() == STEMISTA_NAME, p.getName());
        report ("an instrument that takes MIDI", c, hosted.description.isInstrument && p.acceptsMidi(), hosted.description.isInstrument ? "instrument" : "effect");
        report ("buses: no input, one stereo output", c, p.getTotalNumInputChannels() == 0 && p.getTotalNumOutputChannels() == 2,
                juce::String (p.getTotalNumInputChannels()) + " in, " + juce::String (p.getTotalNumOutputChannels()) + " out");
        report ("latency and tail", c, p.getLatencySamples() == 0 && p.getTailLengthSeconds() == 0.0,
                juce::String (p.getLatencySamples()) + " samples, " + juce::String (p.getTailLengthSeconds()) + " s");
        const float silent = hosted.play (3.0, config.block);
        report ("a fresh instance plays silence", c, silent == 0.0f, juce::String (silent));

        // A Live set's state: the page's own and a render, into a new instance of the same host.
        // The render's path as a JSON string: a Windows path's backslashes escaped.
        const auto session = juce::JSON::toString (juce::JSON::parse (
            R"({"stemista":1,"ui":{"song":"check"},"player":{"load":{"songId":"check","renderId":"r1","bpm":124,"firstBeat":-4,"files":[{"stem":"vocals","file":)"
            + juce::JSON::toString (juce::var (render.getFullPathName())) + R"(}]},"launch":"bar","loop":null,"follow":{"fromBeat":-4},"mix":{"vocals":{"mute":false,"solo":false,"gainDb":-3}}}})"));
        const auto envelope = hostState (session);
        p.setStateInformation (envelope.getData(), (int) envelope.getSize());
        hosted.play (0.5, config.block);
        juce::MemoryBlock saved;
        p.getStateInformation (saved);
        Hosted reopened (bundle, config);
        if (reopened.plugin == nullptr)
            continue;
        const auto before = logText();
        reopened.plugin->setStateInformation (saved.getData(), (int) saved.getSize());
        // Its message thread reads the render meanwhile: at most 10 s.
        for (int i = 0; i < 100 && ! logText().substring (before.length()).contains ("stems: r1 "); ++i)
            reopened.play (0.1, config.block);
        juce::MemoryBlock again;
        reopened.plugin->getStateInformation (again);
        const auto savedJson = componentJson (saved), againJson = componentJson (again);
        const auto restored = juce::JSON::parse (againJson);
        report ("the set's state goes back into a new instance", c,
                savedJson == againJson && restored["ui"]["song"] == juce::var ("check") && restored["player"]["load"]["renderId"] == juce::var ("r1")
                    && (double) restored["player"]["mix"]["vocals"]["gainDb"] == -3.0 && (double) restored["player"]["follow"]["fromBeat"] == -4.0,
                savedJson == againJson ? juce::String (savedJson.length()) + " characters of JSON" : savedJson + " -> " + againJson);
        const auto log = logText().substring (before.length());
        const auto loaded = log.fromFirstOccurrenceOf ("stems: r1 loaded", true, false).upToFirstOccurrenceOf ("\n", false, false);
        report ("it reads the set's render at the host's rate", c, loaded.contains ("at " + juce::String (config.rate) + " Hz"),
                loaded.isEmpty() ? juce::String ("not loaded: ") + log.trim().getLastCharacters (200) : loaded.substring (7));

        // FOLLOW LIVE came back with the set, and no editor was ever made: the host's stop silences
        // the stems (after their 5 ms), its play sounds them from its first block, from the start
        // mark (beat -4, the render's first sample) on ppq 0.
        reopened.transport.playing = false;
        reopened.play (0.05, config.block);
        const float stopped = reopened.play (0.25, config.block);
        reopened.transport.playing = true;
        const float first = reopened.play ((double) config.block / config.rate, config.block);
        report ("FOLLOW LIVE from the set: the host's stop silences the stems, its play sounds them at once", c, stopped == 0.0f && first > 0.1f,
                "stopped " + juce::String (stopped) + ", first block playing " + juce::String (first, 3));
    }

    report ("no window", "all", windowsOfThisProcess() == 0, juce::String (windowsOfThisProcess()) + " windows");
    return failures == 0 ? 0 : 1;
}
