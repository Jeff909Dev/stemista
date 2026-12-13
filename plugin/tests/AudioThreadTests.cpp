// The audio thread rules (no allocation, no locks, no I/O), checked two ways:
//  1. at runtime: every heap call made while a block is rendered is counted (Allocations.h),
//     through starts, relaunches, stops, loops, host jumps, host starts and stops, pre-roll, tempo
//     changes, new renders and an unload, FOLLOW LIVE's starts and stops, and through processBlock
//     as a host calls it;
//  2. in the source: the bodies of every function the audio thread runs must not name a lock, an
//     allocating call, a string type, a file or a logger.

#include "Test.h"

#include "Allocations.h"

#include "../src/audio/StemPlayer.h"
#include "../src/plugin/PluginProcessor.h"

#include <fstream>
#include <regex>
#include <sstream>

using namespace st;

namespace
{
    std::shared_ptr<Render> render (int serial, double rate, double bpm, double firstBeat, int stems, double seconds)
    {
        auto r = std::make_shared<Render>();
        r->serial = serial;
        r->sampleRate = rate;
        r->bpm = bpm;
        r->firstBeat = firstBeat;
        r->length = (std::int64_t) (seconds * rate);
        for (int s = 0; s < stems; ++s)
        {
            r->slot[(size_t) s] = s;
            juce::AudioBuffer<float> b (2, (int) r->length);
            for (int i = 0; i < b.getNumSamples(); ++i)
                b.setSample (0, i, (float) std::sin (i * 0.01 * (s + 1)) * 0.2f), b.setSample (1, i, b.getSample (0, i));
            r->audio.push_back (std::move (b));
        }
        return r;
    }

    std::string bodyOf (const std::string& source, const std::string& signature)
    {
        const auto at = source.find (signature);
        if (at == std::string::npos)
            return {};
        const auto open = source.find ('{', at);
        int depth = 0;
        for (size_t i = open; i < source.size(); ++i)
        {
            if (source[i] == '{')
                ++depth;
            if (source[i] == '}' && --depth == 0)
                return source.substr (open, i - open + 1);
        }
        return {};
    }

    std::string read (const std::string& path)
    {
        std::ifstream f (path);
        std::stringstream s;
        s << f.rdbuf();
        return s.str();
    }

    struct Head final : juce::AudioPlayHead
    {
        double ppq = 0, bpm = 124;
        bool playing = true, looping = false;
        juce::Optional<PositionInfo> getPosition() const override
        {
            PositionInfo p;
            p.setBpm (bpm);
            p.setPpqPosition (ppq);
            p.setIsPlaying (playing);
            p.setTimeSignature (TimeSignature { 4, 4 });
            p.setPpqPositionOfLastBarStart (std::floor (ppq / 4) * 4);
            p.setIsLooping (looping);
            p.setLoopPoints (LoopPoints { 8, 16 });
            return p;
        }
    };
}

TEST_CASE ("audio thread: StemPlayer makes no heap calls through starts, relaunches, loops, jumps, host starts and stops, pre-roll, tempo changes, swaps and an unload")
{
    const double rate = 48000;
    StemPlayer player;
    player.prepare (rate);
    HostBlock host;
    host.hasHost = true;
    host.sampleRate = rate;
    host.bpm = 124;
    host.ppq = -4;   // pre-roll
    host.playing = true;
    std::vector<float> l (1024), r (1024);
    long calls = 0;
    bool heard = false;
    for (int block = 0; block < 3000; ++block)
    {
        // Message-thread work between blocks, outside the counted region.
        switch (block)
        {
            case 0:    player.handoff.publish (render (1, rate, 124, -4, 6, 30)); player.controls.transport.write ({ true, LaunchQuantize::bar, 0 }); break;
            case 200:  player.controls.loop.write ({ true, 8, 24 }); break;
            case 400:  player.controls.transport.write ({ true, LaunchQuantize::beat, 16 }); break;          // a relaunch
            case 500:  host.looping = true; host.loopStart = 8; host.loopEnd = 16; break;                       // Live's loop brace
            case 700:  host.ppq = 40; host.looping = false; break;                                              // a seek
            case 800:  host.bpm = 127.5; break;                                                                 // varispeed
            case 900:  player.handoff.publish (render (2, rate, 127.5, -8, 4, 30)); break;                      // the next render
            case 1100: host.playing = false; break;                                                             // Live stops
            case 1300: player.controls.transport.write ({ true, LaunchQuantize::now, 4 }); break;
            case 1400: host.playing = true; host.ppq = 33.3; break;                                             // Live starts: re-arm
            case 1600: player.controls.gain[1] = 0.0f; player.controls.gain[2] = 0.25f; break;
            case 1800: player.controls.transport.write ({ false, LaunchQuantize::bar, 0 }); break;
            case 1900: player.controls.transport.write ({ true, LaunchQuantize::now, 100 }); player.controls.loop.write ({ false, 0, 0 }); break;
            case 2200: host.hasHost = false; break;                                                             // no playhead
            case 2500: player.handoff.publish (std::make_shared<Render>()); break;                              // stems.unload
            default:   break;
        }
        if (block % 40 == 0)
            player.handoff.collect();

        const int n = block % 7 == 0 ? 1024 : block % 3 == 0 ? 37 : 256;
        {
            const sttest::CountAllocations counter;
            player.render (l.data(), r.data(), n, host);
            calls += counter.count();
        }
        heard = heard || std::abs (l[0]) > 1e-4f;
        if (host.playing)
            host.ppq = host.beatAt (n);
    }
    CHECK_EQ (calls, 0L);
    CHECK (heard);
    player.handoff.collect();
    CHECK_EQ (player.handoff.aliveCount(), (size_t) 1);   // only the empty render the unload handed over
}

TEST_CASE ("audio thread: StemPlayer makes no heap calls through FOLLOW LIVE: host starts and stops, mid-bar, late, pre-roll, over an audition, a moved mark, off")
{
    const double rate = 44100;
    StemPlayer player;
    player.prepare (rate);
    HostBlock host;
    host.hasHost = true;
    host.sampleRate = rate;
    host.bpm = 126;
    host.ppq = 64;
    std::vector<float> l (1024), r (1024);
    long calls = 0;
    int heard = 0;
    for (int block = 0; block < 2400; ++block)
    {
        switch (block)
        {
            case 0:    player.handoff.publish (render (1, rate, 126, -4, 6, 40)); player.controls.follow.write ({ true, 16 }); break;
            case 100:  host.playing = true; host.barStartPpq = 64; break;                                       // Live's play on a bar
            case 300:  host.playing = false; break;                                                             // Live's stop
            case 400:  host.ppq = 65.5; host.playing = true; break;                                             // mid-bar
            case 500:  player.controls.follow.write ({ true, 48 }); player.controls.loop.write ({ true, 16, 32 }); break;   // the mark moves
            case 600:  host.playing = false; break;
            case 650:  player.controls.transport.write ({ true, LaunchQuantize::now, 8 }); break;                // PLAY: an audition
            case 800:  host.ppq = 40; host.playing = true; break;                                               // Live's play over it
            case 900:  host.looping = true; host.loopStart = 24; host.loopEnd = 48; break;                       // Live's loop brace, back before the start
            case 1000: host.looping = false; host.ppq = 12; break;                                              // a seek back before it
            case 1100: host.playing = false; host.looping = false; break;
            case 1200: host.ppq = 70 + 1024 * 126 / (60.0 * rate); host.startedAtPpq = 70; host.playing = true; break;   // seen a block late
            case 1201: host.startedAtPpq = std::numeric_limits<double>::quiet_NaN(); break;
            case 1400: host.playing = false; host.ppq = -4; break;
            case 1500: host.playing = true; break;                                                              // pre-roll
            case 1700: player.handoff.publish (render (2, rate, 120, -8, 4, 40)); break;                         // the next render while it follows
            case 1800: player.controls.follow.write ({ false, 0 }); break;                                       // off
            case 1900: host.playing = false; break;                                                             // the own clock goes on
            case 2000: host.playing = true; host.ppq = 8; break;                                                // re-arm on the bar
            default:   break;
        }
        if (block % 40 == 0)
            player.handoff.collect();

        const int n = block == 1200 ? 1024 : block % 7 == 0 ? 1024 : block % 3 == 0 ? 37 : 256;
        {
            const sttest::CountAllocations counter;
            player.render (l.data(), r.data(), n, host);
            calls += counter.count();
        }
        heard += std::abs (l[(size_t) n - 1]) > 1e-4f ? 1 : 0;
        if (host.playing)
            host.ppq = host.beatAt (n);
    }
    CHECK_EQ (calls, 0L);
    CHECK (heard > 1000);
}

TEST_CASE ("audio thread: processBlock makes no heap calls, playing, looping and stopped")
{
    StemistaProcessor p;
    Head head;
    p.setPlayHead (&head);
    p.prepareToPlay (48000, 512);
    p.player().handoff.publish (render (1, 48000, 124, 0, 4, 10));
    p.player().controls.transport.write ({ true, LaunchQuantize::bar, 0 });
    juce::AudioBuffer<float> buffer (2, 512);
    juce::MidiBuffer midi;
    long calls = 0;
    for (int block = 0; block < 900; ++block)
    {
        if (block == 200)
            head.looping = true;
        if (block == 400)
            head.playing = false;
        if (block == 500)
            p.setFollow (Follow { 4 });   // message thread, between blocks
        if (block == 600)
            head.playing = true;          // FOLLOW LIVE: Live's play starts the stems
        if (block == 800)
            head.playing = false;         // and its stop stops them
        buffer.clear();
        {
            const sttest::CountAllocations counter;
            p.processBlock (buffer, midi);
            calls += counter.count();
        }
        if (head.playing)
            head.ppq += 512 * head.bpm / (60.0 * 48000);
        if (head.looping && head.ppq >= 16)
            head.ppq -= 8;
    }
    CHECK_EQ (calls, 0L);
    p.setPlayHead (nullptr);
}

TEST_CASE ("audio thread: the functions it runs name no lock, allocation, string, file or logger")
{
    const std::string dir = STEMISTA_SOURCE_DIR "/src/audio/";
    const auto player = read (dir + "StemPlayer.cpp");
    const auto playerHeader = read (dir + "StemPlayer.h");
    const auto handoff = read (dir + "Handoff.h");
    const auto meter = read (dir + "LevelMeter.h");
    const auto hostClock = read (dir + "HostClock.h");
    const auto launch = read (dir + "Launch.h");
    const auto processor = read (STEMISTA_SOURCE_DIR "/src/plugin/PluginProcessor.cpp");

    const std::vector<std::pair<std::string, std::string>> bodies {
        { "Handoff::take", bodyOf (handoff, "const T* take()") },
        { "Handoff::retire", bodyOf (handoff, "void retire (") },
        { "Handoff::canRetire", bodyOf (handoff, "bool canRetire() const") },
        { "Handoff::room", bodyOf (handoff, "int room() const") },
        { "LevelMeter::add", bodyOf (meter, "void add (") },
        { "Mailbox::read", bodyOf (playerHeader, "bool read (T& out") },
        { "Render::playable", bodyOf (playerHeader, "bool playable() const") },
        { "Render::samplesPerBeat", bodyOf (playerHeader, "double samplesPerBeat() const") },
        { "Render::endBeat", bodyOf (playerHeader, "double endBeat() const") },
        { "HostBlock::beatAt", bodyOf (hostClock, "double beatAt (") },
        { "HostBlock::wrapsInside", bodyOf (hostClock, "bool wrapsInside() const") },
        { "launch::launchBeat", bodyOf (launch, "inline double launchBeat (") },
        { "launch::wrap", bodyOf (launch, "inline double wrap (") },
        { "launch::position", bodyOf (launch, "inline std::optional<double> position (") },
        { "launch::barStart", bodyOf (launch, "inline double barStart (") },
        { "launch::followFrom", bodyOf (launch, "inline double followFrom (") },
        { "launch::followBeat", bodyOf (launch, "inline double followBeat (") },
        { "launch::followPosition", bodyOf (launch, "inline double followPosition (") },
        { "StemPlayer::render", bodyOf (player, "void StemPlayer::render (") },
        { "StemPlayer::exactStep", bodyOf (player, "bool StemPlayer::exactStep (") },
        { "StemPlayer::readAt", bodyOf (player, "StemPlayer::Read StemPlayer::readAt (") },
        { "StemPlayer::sample", bodyOf (player, "void StemPlayer::sample (") },
        { "StemPlayer::holds", bodyOf (player, "bool StemPlayer::holds (") },
        { "StemPlayer::release", bodyOf (player, "void StemPlayer::release (") },
        { "StemPlayer::pushFade", bodyOf (player, "void StemPlayer::pushFade (") },
        { "StemPlayer::silenceHead", bodyOf (player, "void StemPlayer::silenceHead (") },
        { "StemPlayer::stopNow", bodyOf (player, "void StemPlayer::stopNow()") },
        { "StemPlayer::phiFor", bodyOf (player, "double StemPlayer::phiFor (") },
        { "StemPlayer::align", bodyOf (player, "void StemPlayer::align (") },
        { "StemPlayer::songAt", bodyOf (player, "std::optional<double> StemPlayer::songAt (") },
        { "StemPlayer::soundsAt", bodyOf (player, "bool StemPlayer::soundsAt (") },
        { "StemPlayer::internalBpm", bodyOf (player, "double StemPlayer::internalBpm() const") },
        { "StemPlayer::takeRender", bodyOf (player, "void StemPlayer::takeRender()") },
        { "StemPlayer::takeRequests", bodyOf (player, "void StemPlayer::takeRequests (") },
        { "StemPlayer::startFollowing", bodyOf (player, "void StemPlayer::startFollowing (") },
        { "hermite", bodyOf (player, "float hermite (") },
        { "StemistaProcessor::processBlock", bodyOf (processor, "void StemistaProcessor::processBlock (") },
        { "StemistaProcessor::readHost", bodyOf (processor, "st::HostBlock StemistaProcessor::readHost (") },
    };

    const std::regex banned (R"(\b(mutex|lock_guard|unique_lock|scoped_lock|CriticalSection|ScopedLock|SpinLock|malloc|free|new|delete|push_back|emplace_back|resize|reserve|insert|make_shared|make_unique|shared_ptr|std::string|String|var|File|FileOutputStream|Logger|log|DBG|cout|cerr|printf|fopen|sleep|wait|callAsync)\b)");
    for (const auto& [name, body] : bodies)
    {
        if (body.empty())
            sttest::fail (__FILE__, __LINE__, name + ": not found");
        std::smatch m;
        if (std::regex_search (body, m, banned))
            sttest::fail (__FILE__, __LINE__, name + " names \"" + m.str() + "\"");
    }
}
