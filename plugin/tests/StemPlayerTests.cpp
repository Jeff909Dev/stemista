// StemPlayer against a simulated host, sample by sample (docs/design.md § In-plugin playback): a
// start lands on the exact sample of its boundary whatever the block sizes, the song loop and the
// host's loop wrap on the exact sample with no drift, the song beat stays locked under varispeed,
// a new render takes over at the same song beat with a 10 ms crossfade, gains ramp without
// clicks, the player's own clock runs while the host is stopped and re-arms when it starts, and a
// pre-roll launches at 0.
//
// The renders are synthesized: an impulse marks a beat's sample, a ramp tells which file sample
// plays, so the output says exactly where the player reads.

#include "Test.h"

#include "../src/audio/StemPlayer.h"

#include <cstdio>
#include <functional>

using namespace st;

namespace
{
    using Content = std::function<float (std::int64_t sample)>;

    std::shared_ptr<Render> makeRender (int serial, double rate, double bpm, double firstBeat, std::int64_t length,
                                        std::vector<std::pair<StemId, Content>> stems)
    {
        auto r = std::make_shared<Render>();
        r->serial = serial;
        r->sampleRate = rate;
        r->bpm = bpm;
        r->firstBeat = firstBeat;
        r->length = length;
        for (auto& [id, content] : stems)
        {
            r->slot[(size_t) id] = (int) r->audio.size();
            juce::AudioBuffer<float> b (2, (int) length);
            for (std::int64_t i = 0; i < length; ++i)
            {
                const float v = content (i);
                b.setSample (0, (int) i, v);
                b.setSample (1, (int) i, -v);
            }
            r->audio.push_back (std::move (b));
        }
        return r;
    }

    /** The file sample a render holds song beat `beat` at, as the engine rounds it. */
    std::int64_t fileSample (double rate, double bpm, double firstBeat, double beat)
    {
        return (std::int64_t) std::llround ((beat - firstBeat) * rate * 60.0 / bpm);
    }

    /** A host that plays blocks of the sizes given, in turn, advancing its ppq as a DAW does. */
    struct Sim
    {
        StemPlayer player;
        HostBlock host;
        std::vector<float> left, right;
        std::vector<int> sizes { 512 };
        size_t nextSize = 0;
        /** Called before each block with the absolute sample it starts at. */
        std::function<void (std::int64_t)> before;

        Sim (double rate, double bpm, double ppq, bool playing)
        {
            player.prepare (rate);
            host.hasHost = true;
            host.sampleRate = rate;
            host.bpm = bpm;
            host.ppq = ppq;
            host.playing = playing;
        }

        std::int64_t now() const { return (std::int64_t) left.size(); }
        /** Where the last block started. */
        std::int64_t lastBlock = 0;

        void run (std::int64_t samples)
        {
            std::vector<float> l (4096), r (4096);
            for (std::int64_t done = 0; done < samples;)
            {
                const int n = (int) std::min<std::int64_t> (sizes[nextSize++ % sizes.size()], samples - done);
                if (before)
                    before (now());
                lastBlock = now();
                player.render (l.data(), r.data(), n, host);
                left.insert (left.end(), l.begin(), l.begin() + n);
                right.insert (right.end(), r.begin(), r.begin() + n);
                if (host.playing)
                    host.ppq = host.beatAt (n);
                done += n;
            }
        }

        /** The first sample from `from` on that is not silent, -1 for none. */
        std::int64_t firstSound (std::int64_t from = 0) const
        {
            for (auto i = (size_t) from; i < left.size(); ++i)
                if (left[i] != 0.0f)
                    return (std::int64_t) i;
            return -1;
        }
    };

    /** The first host sample at or past host beat `beat`, as the launch rule counts it, for a host
        that played from `ppq0` at `bpm` since sample 0. */
    std::int64_t hostSample (double beat, double ppq0, double bpm, double rate)
    {
        return (std::int64_t) std::ceil ((beat - launch::kSlack - ppq0) * rate * 60.0 / bpm - 1e-9);
    }

    /** A ramp around file sample `at`: (k + 1) * 1e-3 at at + k, for k in [-8, span), zero elsewhere. */
    Content rampAt (std::int64_t at, std::int64_t span)
    {
        return [at, span] (std::int64_t i) { return i - at >= -8 && i - at < span ? (float) (i - at + 1) * 1e-3f : 0.0f; };
    }

    struct Config
    {
        double rate, bpm;
        int block[3];
    };
}

TEST_CASE ("stemPlayer: a start lands on the exact sample of the bar line, mid-block, with blocks of 37, 512, 1024 and mixed")
{
    // Tempos with whole and with fractional samples per beat; the host starts off the grid.
    const Config configs[] = { { 48000, 120, { 37, 37, 37 } }, { 44100, 124, { 512, 512, 512 } }, { 48000, 123.62, { 1024, 1024, 1024 } },
                               { 44100, 128, { 37, 1024, 333 } }, { 96000, 125.5, { 64, 999, 13 } } };
    int checked = 0;
    for (const auto& c : configs)
        for (const auto q : { LaunchQuantize::bar, LaunchQuantize::beat })
        {
            const double first = -8, from = 16, ppq0 = 1.37;
            const auto at = fileSample (c.rate, c.bpm, first, from);
            Sim sim (c.rate, c.bpm, ppq0, true);
            sim.sizes = { c.block[0], c.block[1], c.block[2] };
            // An impulse at the file's sample of beat 16, and silence around it.
            sim.player.handoff.publish (makeRender (1, c.rate, c.bpm, first, at + 48000,
                                                    { { StemId::drums, [at] (std::int64_t i) { return i == at ? 1.0f : 0.0f; } } }));
            sim.player.controls.transport.write ({ true, q, from });
            const double boundary = launch::launchBeat (ppq0, q, 4);   // the block the request is taken in starts at ppq0
            const auto expected = hostSample (boundary, ppq0, c.bpm, c.rate);
            sim.run (expected + 20000);
            const auto got = sim.firstSound();
            if (got != expected)
                sttest::fail (__FILE__, __LINE__, "at " + std::to_string (c.rate) + " Hz, " + std::to_string (c.bpm) + " BPM: the start at sample "
                                                      + std::to_string (got) + ", the boundary's is " + std::to_string (expected));
            else
            {
                CHECK_EQ (sim.left[(size_t) got], 1.0f);              // the attack whole: no fade on a start on a beat
                CHECK_EQ (sim.right[(size_t) got], -1.0f);
                CHECK_EQ (sim.firstSound (got + 1), (std::int64_t) -1);   // and nothing else
                ++checked;
            }
            CHECK ((int) sim.player.report.status.load() == (int) PlayStatus::playing);
        }
    CHECK_EQ (checked, 10);
}

TEST_CASE ("stemPlayer: launch now starts on the next sample; a second start while playing waits for its boundary, then crossfades in 5 ms")
{
    const double rate = 48000, bpm = 120, first = 0;
    Sim sim (rate, bpm, 10.0, true);
    // The value of each sample is its file position: (i + 1) * 1e-6.
    sim.player.handoff.publish (makeRender (1, rate, bpm, first, 48000 * 40, { { StemId::bass, [] (std::int64_t i) { return (float) (i + 1) * 1e-6f; } } }));
    sim.player.controls.transport.write ({ true, LaunchQuantize::now, 4.0 });
    sim.run (24000 * 3 + 100);   // to host beat 13 and a bit
    CHECK_NEAR (sim.left[0], (fileSample (rate, bpm, first, 4.0) + 1) * 1e-6, 1e-9);   // at once, from beat 4
    // Now relaunch from beat 32 on the next bar (host beat 16).
    sim.player.controls.transport.write ({ true, LaunchQuantize::bar, 32.0 });
    const auto boundary = hostSample (16.0, 10.0, bpm, rate);
    sim.run (boundary + 2000 - sim.now());
    CHECK ((int) sim.player.report.status.load() == (int) PlayStatus::playing);
    // Until the boundary the first start plays on.
    const auto before = boundary - 1;
    CHECK_NEAR (sim.left[(size_t) before], (fileSample (rate, bpm, first, 4.0 + (16.0 - 10.0)) - 1 + 1) * 1e-6, 1e-8);
    // At the boundary: the old place at full weight, the new one at 0, then linearly over 240 samples.
    const int fade = sim.player.jumpFadeSamples();
    CHECK_EQ (fade, 240);
    const auto oldAt = fileSample (rate, bpm, first, 10.0);   // where the first start would be at host beat 16
    const auto newAt = fileSample (rate, bpm, first, 32.0);
    float worst = 0;
    for (int k = 0; k < fade + 10; ++k)
    {
        const double w = std::min (1.0, (double) k / fade);
        const double want = (oldAt + k + 1) * 1e-6 * (k < fade ? 1.0 - w : 0.0) + (newAt + k + 1) * 1e-6 * w;
        worst = std::max (worst, (float) std::abs (sim.left[(size_t) (boundary + k)] - want));
    }
    CHECK (worst < 1e-6f);
}

TEST_CASE ("stemPlayer: the song loop wraps on the exact sample, loop after loop, with no drift")
{
    const Config configs[] = { { 48000, 120, { 37, 512, 1024 } }, { 44100, 124, { 1024, 37, 512 } }, { 48000, 123.62, { 333, 333, 333 } } };
    for (const auto& c : configs)
    {
        const double first = -4, from = 16, start = 16, end = 32, ppq0 = 0.5;
        const auto startAt = fileSample (c.rate, c.bpm, first, start);
        Sim sim (c.rate, c.bpm, ppq0, true);
        sim.sizes = { c.block[0], c.block[1], c.block[2] };
        // A ramp at the loop's start; silence at its end, so the place that fades out there is heard as 0.
        sim.player.handoff.publish (makeRender (1, c.rate, c.bpm, first, fileSample (c.rate, c.bpm, first, 40), { { StemId::vocals, rampAt (startAt, 2000) } }));
        sim.player.controls.loop.write ({ true, start, end });
        sim.player.controls.transport.write ({ true, LaunchQuantize::bar, from });
        const double launchAt = launch::launchBeat (ppq0, LaunchQuantize::bar, 4);   // 4
        const int fade = sim.player.jumpFadeSamples();
        sim.run (hostSample (launchAt + 16 * 5, ppq0, c.bpm, c.rate));

        // The start: the ramp from its first sample at full weight.
        const auto s = hostSample (launchAt, ppq0, c.bpm, c.rate);
        CHECK_EQ (sim.firstSound(), s);
        CHECK_NEAR (sim.left[(size_t) s], 1e-3, 1e-7);
        // Each wrap: the first host sample whose song beat reaches the loop's end; there the loop's
        // start comes in from weight 0, linearly, reading the file from its loop-start sample.
        for (int wrap = 1; wrap <= 4; ++wrap)
        {
            const auto w = hostSample (launchAt + 16.0 * wrap, ppq0, c.bpm, c.rate);
            float worst = 0;
            for (int k = 0; k < fade; ++k)
                worst = std::max (worst, (float) std::abs (sim.left[(size_t) (w + k)] - (double) k / fade * (k + 1) * 1e-3));
            if (worst > 1e-6f)
                sttest::fail (__FILE__, __LINE__, "wrap " + std::to_string (wrap) + " at " + std::to_string (c.bpm) + " BPM: off by " + std::to_string (worst));
            CHECK_EQ (sim.left[(size_t) (w - 1)], 0.0f);   // the end of the loop, silent: it wrapped no sooner
            CHECK_NEAR (sim.left[(size_t) (w + fade)], (fade + 1) * 1e-3, 1e-6);
        }
    }
}

TEST_CASE ("stemPlayer: under varispeed the song beat stays locked to the host's beat: after 64 bars less than a sample off")
{
    // Host at 126 BPM, render at 124: speed 1.0161, cubic interpolation. The stem is a sawtooth
    // whose value says which file sample plays (every 8192 samples it starts again).
    const double rate = 48000, hostBpm = 126, renderBpm = 124, first = 0;
    constexpr int kPeriod = 8192;
    const auto bars64 = (std::int64_t) std::llround (64 * 4 * 60.0 / hostBpm * rate);
    Sim sim (rate, hostBpm, 0.0, true);
    sim.sizes = { 37, 512, 1024, 333 };
    const auto length = fileSample (rate, renderBpm, first, 64 * 4 * hostBpm / renderBpm + 8);
    sim.player.handoff.publish (makeRender (1, rate, renderBpm, first, length,
                                            { { StemId::other, [] (std::int64_t i) { return (float) (i % kPeriod) / (float) kPeriod; } } }));
    sim.player.controls.transport.write ({ true, LaunchQuantize::now, 0.0 });
    sim.run (bars64 + 2048);
    CHECK_NEAR (sim.player.report.speed.load(), hostBpm / renderBpm, 1e-12);

    // Where the file should be at host sample n: song beat n * 126 / (60 * 48000), at 124 BPM.
    const double spbRender = rate * 60.0 / renderBpm, beatsPerSample = hostBpm / (60.0 * rate);
    double worstStart = 0, worstEnd = 0;
    for (const auto [from, worst] : { std::pair<std::int64_t, double*> { 1000, &worstStart }, { bars64 - 4000, &worstEnd } })
        for (std::int64_t n = from; n < from + 4000; ++n)
        {
            const double want = std::fmod (n * beatsPerSample * spbRender, kPeriod);
            if (want < 4 || want > kPeriod - 4)
                continue;   // the sawtooth's reset, which interpolation smooths
            const double got = sim.left[(size_t) n] * kPeriod;
            *worst = std::max (*worst, std::abs (got - want));
        }
    std::printf ("       varispeed 126 over 124 BPM: file position off by %.4f samples at bar 1, %.4f at bar 64\n", worstStart, worstEnd);
    CHECK (worstStart < 1.0);
    CHECK (worstEnd < 1.0);
}

TEST_CASE ("stemPlayer: a new render takes over at the same song beat, over exactly 10 ms")
{
    const double rate = 48000, bpm = 124;
    {
        // The crossfade: 1.0 to 0.5, linearly, over 480 samples from the block the render arrives in.
        Sim sim (rate, bpm, 0.0, true);
        sim.player.handoff.publish (makeRender (1, rate, bpm, -4, 48000 * 30, { { StemId::vocals, [] (std::int64_t) { return 1.0f; } } }));
        sim.player.controls.transport.write ({ true, LaunchQuantize::now, 0.0 });
        sim.run (30000);
        sim.player.handoff.publish (makeRender (2, rate, 126, -4, 48000 * 30, { { StemId::vocals, [] (std::int64_t) { return 0.5f; } } }));
        const auto at = sim.now();
        sim.run (2000);
        const int fade = sim.player.swapFadeSamples();
        CHECK_EQ (fade, 480);
        float worst = 0;
        for (int k = 0; k < fade + 100; ++k)
        {
            const double w = std::min (1.0, (double) k / fade);
            worst = std::max (worst, (float) std::abs (sim.left[(size_t) (at + k)] - ((1.0 - w) + 0.5 * w)));
        }
        CHECK (worst < 1e-5f);
        CHECK_EQ (sim.player.report.serial.load(), 2);
    }
    {
        // The song beat: the next render, at 126 BPM with its first sample 8 beats earlier, plays the
        // file sample of the song beat the host is at, at 124 / 126 speed.
        const double first2 = -8;
        Sim sim (rate, bpm, 0.0, true);
        sim.sizes = { 333 };
        sim.player.handoff.publish (makeRender (1, rate, bpm, -4, 48000 * 30, { { StemId::vocals, [] (std::int64_t) { return 1.0f; } } }));
        sim.player.controls.transport.write ({ true, LaunchQuantize::now, 0.0 });
        sim.run (40000);
        constexpr int kPeriod = 8192;
        sim.player.handoff.publish (makeRender (2, rate, 126, first2, 48000 * 30,
                                                { { StemId::vocals, [] (std::int64_t i) { return (float) (i % kPeriod) / (float) kPeriod; } } }));
        sim.run (20000);
        // The alignment the start fixed: its file sample on the host's (StemPlayer::align).
        const double spb2 = rate * 60.0 / 126;
        const double phi = std::round ((0.0 - first2) * spb2) - (0.0 - first2) * spb2;
        double worst = 0;
        for (std::int64_t n = 41000; n < 60000; ++n)
        {
            const double song = n * bpm / (60.0 * rate);
            const double want = std::fmod ((song - first2) * spb2 + phi, kPeriod);
            if (want < 4 || want > kPeriod - 4)
                continue;
            worst = std::max (worst, std::abs (sim.left[(size_t) n] * kPeriod - want));
        }
        std::printf ("       swap to a 126 BPM render under a 124 BPM host: file position off by %.4f samples\n", worst);
        CHECK (worst < 0.05);
        CHECK_NEAR (sim.player.report.speed.load(), 124.0 / 126.0, 1e-12);
    }
}

TEST_CASE ("stemPlayer: a stem's gain ramps over 10 ms with no step larger than the ramp's; a muted stem's level goes silent")
{
    const double rate = 48000, bpm = 120;
    Sim sim (rate, bpm, 0.0, true);
    sim.player.handoff.publish (makeRender (1, rate, bpm, 0, 48000 * 10,
                                            { { StemId::vocals, [] (std::int64_t) { return 0.1f; } },
                                              { StemId::drums, [] (std::int64_t) { return 0.2f; } },
                                              { StemId::bass, [] (std::int64_t) { return 0.4f; } } }));
    sim.player.controls.transport.write ({ true, LaunchQuantize::now, 0.0 });
    sim.run (4800);
    CHECK_NEAR (sim.left.back(), 0.7, 1e-6);
    for (auto& m : sim.player.report.levels)
        m.take();

    sim.player.controls.gain[(size_t) StemId::drums] = 0.0f;                 // mute
    sim.player.controls.gain[(size_t) StemId::bass] = 0.5011872f;            // -6 dB
    const auto at = sim.now();
    sim.run (4800);
    CHECK_NEAR (sim.left.back(), 0.1 + 0.4 * 0.5011872, 1e-6);
    float worstStep = 0;
    for (auto i = (size_t) at; i < sim.left.size(); ++i)
        worstStep = std::max (worstStep, std::abs (sim.left[i] - sim.left[i - 1]));
    const float ramp = (0.2f + 0.4f * (1 - 0.5011872f)) / (float) sim.player.swapFadeSamples();
    CHECK (worstStep <= ramp * 1.001f);
    CHECK_NEAR (sim.left[(size_t) (at + sim.player.swapFadeSamples())], 0.1 + 0.4 * 0.5011872, 1e-5);

    for (auto& m : sim.player.report.levels)
        m.take();
    sim.run (2400);
    const auto vocals = sim.player.report.levels[(size_t) StemId::vocals].take();
    const auto drums = sim.player.report.levels[(size_t) StemId::drums].take();
    const auto bass = sim.player.report.levels[(size_t) StemId::bass].take();
    CHECK_NEAR (LevelMeter::db (vocals.peak), -20.0, 0.05);
    CHECK_NEAR (LevelMeter::db (std::sqrt (vocals.meanSquare)), -20.0, 0.05);
    CHECK_EQ (drums.peak, 0.0f);
    CHECK_NEAR (LevelMeter::db (bass.peak), -14.0, 0.05);   // 0.4 at -6 dB
    CHECK_EQ (sim.player.report.levels[(size_t) StemId::piano].take().peak, 0.0f);
}

TEST_CASE ("stemPlayer: a stop fades out over 5 ms from where it played; the host's clock goes on, the player is silent")
{
    const double rate = 48000, bpm = 120;
    Sim sim (rate, bpm, 0.0, true);
    sim.player.handoff.publish (makeRender (1, rate, bpm, 0, 48000 * 10, { { StemId::vocals, [] (std::int64_t) { return 0.8f; } } }));
    sim.player.controls.transport.write ({ true, LaunchQuantize::now, 0.0 });
    sim.run (4096);
    sim.player.controls.transport.write ({ false, LaunchQuantize::bar, 0.0 });
    const auto at = sim.now();
    sim.run (4096);
    const int fade = sim.player.jumpFadeSamples();
    for (int k : { 0, 60, 120, 239 })
        CHECK_NEAR (sim.left[(size_t) (at + k)], 0.8 * (1.0 - (double) k / fade), 1e-6);
    CHECK_EQ (sim.firstSound (at + fade), (std::int64_t) -1);
    CHECK ((int) sim.player.report.status.load() == (int) PlayStatus::stopped);
    CHECK (std::isnan (sim.player.report.songBeat.load()));
    CHECK (sim.player.report.playing.load());   // the host still plays
    CHECK (! sim.player.report.internal.load());
}

TEST_CASE ("stemPlayer: with the host stopped, its own clock plays at the host's last tempo; when the host starts, the start re-arms on its next bar")
{
    const double rate = 48000, hostBpm = 126, renderBpm = 124, first = -4, from = 16;
    Sim sim (rate, hostBpm, 37.3, false);   // Live stopped mid-song
    constexpr int kPeriod = 8192;
    const auto at16 = fileSample (rate, renderBpm, first, from);
    sim.player.handoff.publish (makeRender (1, rate, renderBpm, first, 48000 * 60, { { StemId::vocals, [at16] (std::int64_t i) {
        return i == at16 ? 1.0f : (float) (i % kPeriod) / (float) kPeriod * 0.5f; } } }));
    sim.run (1024);
    CHECK_EQ (sim.firstSound(), (std::int64_t) -1);
    CHECK (! sim.player.report.internal.load());   // nothing plays: the tick shows the host's stopped playhead
    CHECK_NEAR (sim.player.report.ppq.load(), 37.3, 1e-12);

    sim.player.controls.transport.write ({ true, LaunchQuantize::bar, from });
    const auto start = sim.now();
    sim.run (48000);
    // At once, on the player's own clock, from beat 16, at 126 BPM.
    CHECK_EQ (sim.firstSound (start), start);
    CHECK_EQ (sim.left[(size_t) start], 1.0f);
    CHECK (sim.player.report.internal.load());
    CHECK (sim.player.report.playing.load());
    CHECK_NEAR (sim.player.report.bpm.load(), 126.0, 1e-12);
    CHECK_NEAR (sim.player.report.speed.load(), 126.0 / 124.0, 1e-12);
    CHECK ((int) sim.player.report.status.load() == (int) PlayStatus::playing);
    const double spb = rate * 60.0 / renderBpm;
    double worst = 0;
    for (std::int64_t n = start + 100; n < start + 47000; ++n)
    {
        const double want = std::fmod (at16 + (n - start) * hostBpm / (60.0 * rate) * spb, kPeriod);
        if (want < 4 || want > kPeriod - 4)
            continue;
        worst = std::max (worst, std::abs (sim.left[(size_t) n] * 2 * kPeriod - want));
    }
    CHECK (worst < 0.05);
    CHECK_NEAR (sim.player.report.songBeat.load(), from + (sim.now() - 1 - start) * hostBpm / (60.0 * rate), 1e-9);

    // Live starts at 40.5: the start re-arms on its next bar, 44, and sounds there from beat 16.
    sim.host.playing = true;
    sim.host.ppq = 40.5;
    const auto hostStart = sim.now();
    const auto bar = hostStart + hostSample (44.0, 40.5, hostBpm, rate);
    sim.run (bar - hostStart + 4800);
    CHECK ((int) sim.player.report.status.load() == (int) PlayStatus::playing);
    CHECK (! sim.player.report.internal.load());
    // The own clock's playback fades out in 5 ms, then silence until the bar.
    CHECK_EQ (sim.firstSound (hostStart + sim.player.jumpFadeSamples()), bar);
    CHECK_EQ (sim.left[(size_t) bar], 1.0f);
}

TEST_CASE ("stemPlayer: when the host stops mid-song the player's own clock goes on from the same beat, with no jump")
{
    const double rate = 44100, bpm = 124;
    Sim sim (rate, bpm, 0.0, true);
    sim.sizes = { 512, 37 };
    sim.player.handoff.publish (makeRender (1, rate, bpm, 0, 44100 * 20, { { StemId::bass, [] (std::int64_t i) { return (float) (i + 1) * 1e-6f; } } }));
    sim.player.controls.transport.write ({ true, LaunchQuantize::now, 0.0 });
    sim.run (20000);
    sim.host.playing = false;   // Live stops; its ppq stays
    sim.run (20000);
    // Sample for sample: the value grows by exactly one file sample each host sample.
    float worst = 0;
    for (size_t i = 1; i < sim.left.size(); ++i)
        worst = std::max (worst, std::abs (sim.left[i] - sim.left[i - 1] - 1e-6f));
    CHECK (worst < 1e-7f);
    CHECK (sim.player.report.internal.load());
    CHECK_NEAR (sim.player.report.ppq.load(), sim.lastBlock * bpm / (60.0 * rate), 1e-9);
}

TEST_CASE ("stemPlayer: in the Standalone (no host) the player's own clock runs at the render's tempo")
{
    const double rate = 48000;
    Sim sim (rate, 120, 0.0, false);
    sim.host.hasHost = false;
    sim.player.controls.fallbackBpm = 123.62;
    sim.player.handoff.publish (makeRender (1, rate, 123.62, 0, 48000 * 4, { { StemId::bass, [] (std::int64_t i) { return (float) (i + 1) * 1e-6f; } } }));
    sim.player.controls.transport.write ({ true, LaunchQuantize::bar, 0.0 });
    sim.run (4800);
    CHECK_NEAR (sim.left[0], 1e-6, 1e-12);
    CHECK_NEAR (sim.left[4799], 4800e-6, 1e-9);   // sample for sample: speed 1
    CHECK_NEAR (sim.player.report.speed.load(), 1.0, 1e-12);
    CHECK (sim.player.report.internal.load());
    // It stops at the render's end, on its own.
    sim.run (48000 * 4);
    CHECK ((int) sim.player.report.status.load() == (int) PlayStatus::stopped);
}

TEST_CASE ("stemPlayer: Live's pre-roll: armed during the count-in, the start sounds at ppq 0's sample")
{
    for (const double ppq0 : { -4.0, -3.3, -0.0000005 })
    {
        const double rate = 44100, bpm = 124;
        Sim sim (rate, bpm, ppq0, true);
        sim.sizes = { 512, 37 };
        const auto at = fileSample (rate, bpm, -4, 0);
        sim.player.handoff.publish (makeRender (1, rate, bpm, -4, at + 44100, { { StemId::drums, [at] (std::int64_t i) { return i == at ? 1.0f : 0.0f; } } }));
        sim.player.controls.transport.write ({ true, LaunchQuantize::bar, 0.0 });
        sim.run (44100 * 3);
        const auto expected = std::max<std::int64_t> (0, hostSample (0.0, ppq0, bpm, rate));
        CHECK_EQ (sim.firstSound(), expected);
        CHECK_EQ (sim.left[(size_t) expected], 1.0f);
    }
}

TEST_CASE ("stemPlayer: Live's loop brace: the stems wrap with the host on its exact sample, inside a block or between two")
{
    for (const bool split : { false, true })
    {
        const double rate = 44100, bpm = 124, first = -4, from = 32;
        Sim sim (rate, bpm, 6.0, true);
        sim.sizes = { 37, 512, 1024 };
        sim.host.looping = true;
        sim.host.loopStart = 8;
        sim.host.loopEnd = 16;
        const auto at = fileSample (rate, bpm, first, from);
        sim.player.handoff.publish (makeRender (1, rate, bpm, first, at + 44100 * 10, { { StemId::vocals, rampAt (at, 2000) } }));
        sim.player.controls.transport.write ({ true, LaunchQuantize::bar, from });
        const double spbHost = rate * 60.0 / bpm;
        if (split)
        {
            // A host that splits its blocks at the loop's end, and starts the next at loopStart.
            sim.before = [&sim, spbHost] (std::int64_t)
            {
                if (sim.host.ppq >= sim.host.loopEnd - 1e-9)
                    sim.host.ppq = sim.host.loopStart + (sim.host.ppq - sim.host.loopEnd);
                const auto toEnd = (int) std::ceil ((sim.host.loopEnd - sim.host.ppq) * spbHost - 1e-9);
                sim.sizes = { std::max (1, std::min (512, toEnd)) };
                sim.nextSize = 0;
            };
        }
        // Launch at 8 (the next bar from 6), then the host wraps 16 -> 8 every 8 beats.
        const int fade = sim.player.jumpFadeSamples();
        const double loopSamples = 8 * spbHost;
        sim.run ((std::int64_t) (2 * spbHost + 3 * loopSamples + 2000));
        const auto s = hostSample (8.0, 6.0, bpm, rate);
        CHECK_EQ (sim.firstSound(), s);
        CHECK_NEAR (sim.left[(size_t) s], 1e-3, 1e-7);
        for (int wrap = 1; wrap <= 3; ++wrap)
        {
            // The host is at 16 (its loop's end) wrap times: sample s + wrap * 8 beats, rounded up.
            const auto w = (std::int64_t) std::ceil ((2 + 8.0 * wrap) * spbHost - 1e-6 * spbHost - 1e-9);
            float worst = 0;
            for (int k = 0; k < fade; ++k)
                worst = std::max (worst, (float) std::abs (sim.left[(size_t) (w + k)] - (double) k / fade * (k + 1) * 1e-3));
            if (worst > 1e-6f)
                sttest::fail (__FILE__, __LINE__, std::string (split ? "split" : "in-block") + " wrap " + std::to_string (wrap) + " off by " + std::to_string (worst));
        }
    }
}

TEST_CASE ("stemPlayer: turning the song loop off inside it goes on from where it is; a loop that excludes the song beat wraps at once")
{
    const double rate = 48000, bpm = 120;
    Sim sim (rate, bpm, 0.0, true);
    sim.player.handoff.publish (makeRender (1, rate, bpm, 0, 48000 * 200, { { StemId::bass, [] (std::int64_t i) { return (float) (i + 1) * 1e-7f; } } }));
    sim.player.controls.loop.write ({ true, 4, 8 });
    sim.player.controls.transport.write ({ true, LaunchQuantize::now, 4.0 });
    sim.run (24000 * 10 + 1000);   // two and a half loops
    CHECK_NEAR (sim.player.report.songBeat.load(), 4 + std::fmod ((sim.now() - 1) / 24000.0, 4.0), 1e-9);
    const double beatBefore = sim.player.report.songBeat.load();
    sim.player.controls.loop.write ({ false, 0, 0 });
    sim.run (24000);
    CHECK_NEAR (sim.player.report.songBeat.load(), beatBefore + 1.0, 1e-6);   // on, past the loop's end: no jump
    float worst = 0;
    for (auto i = (size_t) (sim.now() - 24000); i < sim.left.size(); ++i)
        worst = std::max (worst, std::abs (sim.left[i] - sim.left[i - 1] - 1e-7f));
    CHECK (worst < 1e-8f);

    // A loop behind the song beat: it wraps to its start at once.
    sim.player.controls.loop.write ({ true, 0, 2 });
    sim.run (2400);
    CHECK (sim.player.report.songBeat.load() < 2.0);
}

TEST_CASE ("stemPlayer: stems.unload silences the player over 10 ms; every render it held goes back to the message thread")
{
    const double rate = 48000;
    Sim sim (rate, 120, 0.0, true);
    std::weak_ptr<Render> first;
    {
        auto r = makeRender (1, rate, 120, 0, 48000 * 4, { { StemId::vocals, [] (std::int64_t) { return 0.5f; } } });
        first = r;
        sim.player.handoff.publish (r);
    }
    sim.player.controls.transport.write ({ true, LaunchQuantize::now, 0.0 });
    sim.run (2048);
    sim.player.handoff.publish (std::make_shared<Render>());
    const auto at = sim.now();
    sim.run (2048);
    CHECK_NEAR (sim.left[(size_t) at], 0.5, 1e-6);
    CHECK_EQ (sim.firstSound (at + sim.player.swapFadeSamples()), (std::int64_t) -1);
    CHECK (! first.expired());           // the audio thread never frees it
    sim.player.handoff.collect();
    CHECK (first.expired());             // collect() does
    CHECK_EQ (sim.player.handoff.aliveCount(), (size_t) 1);   // the empty render
}

TEST_CASE ("stemPlayer: a start mid-beat enters over 5 ms; while armed the status says so, the song beat is null and the stems are silent")
{
    const double rate = 48000, bpm = 120;
    Sim sim (rate, bpm, 1.0, true);
    sim.player.handoff.publish (makeRender (1, rate, bpm, 0, 48000 * 10, { { StemId::vocals, [] (std::int64_t) { return 0.8f; } } }));
    sim.player.controls.transport.write ({ true, LaunchQuantize::bar, 4.5 });
    sim.run (2048);
    CHECK ((int) sim.player.report.status.load() == (int) PlayStatus::armed);
    CHECK (std::isnan (sim.player.report.songBeat.load()));
    CHECK_EQ (sim.firstSound(), (std::int64_t) -1);
    const auto bar = hostSample (4.0, 1.0, bpm, rate);
    sim.run (bar + 1000 - sim.now());
    CHECK ((int) sim.player.report.status.load() == (int) PlayStatus::playing);
    const int fade = sim.player.jumpFadeSamples();
    CHECK_EQ (sim.left[(size_t) bar], 0.0f);   // from weight 0, linearly, over 5 ms
    for (int k : { 1, 60, 120, 239 })
        CHECK_NEAR (sim.left[(size_t) (bar + k)], 0.8 * k / fade, 1e-6);
    CHECK_NEAR (sim.left[(size_t) (bar + fade)], 0.8, 1e-6);
    CHECK_NEAR (sim.player.report.songBeat.load(), 4.5 + (sim.now() - 1 - bar) / 24000.0, 1e-9);
}

TEST_CASE ("stemPlayer: stems of different lengths: the shorter goes silent at its end, the longer plays on")
{
    const double rate = 48000, bpm = 120;
    Sim sim (rate, bpm, 0.0, true);
    auto r = makeRender (1, rate, bpm, 0, 48000, { { StemId::vocals, [] (std::int64_t) { return 0.25f; } }, { StemId::drums, [] (std::int64_t) { return 0.5f; } } });
    // The drums file is a quarter of the length.
    r->audio[(size_t) r->slot[(size_t) StemId::drums]].setSize (2, 12000, true);
    sim.player.handoff.publish (r);
    sim.player.controls.transport.write ({ true, LaunchQuantize::now, 0.0 });
    sim.run (48000 + 4000);
    CHECK_NEAR (sim.left[11999], 0.75, 1e-6);
    CHECK_NEAR (sim.left[12000], 0.25, 1e-6);
    CHECK_NEAR (sim.left[47999], 0.25, 1e-6);
    CHECK_EQ (sim.left[48000], 0.0f);                                   // past the render's end: silence
    CHECK ((int) sim.player.report.status.load() == (int) PlayStatus::playing);   // the host could bring it back
    CHECK (std::isnan (sim.player.report.songBeat.load()));
}

TEST_CASE ("stemPlayer: a song loop set while Live's loop brace plays changes nothing behind it: the stems play on through the host's wrap")
{
    const double rate = 48000, bpm = 120;
    Sim sim (rate, bpm, 0.0, true);
    sim.host.looping = true;
    sim.host.loopStart = 0;
    sim.host.loopEnd = 16;
    sim.player.handoff.publish (makeRender (1, rate, bpm, 0, 48000 * 60, { { StemId::vocals, [] (std::int64_t) { return 0.5f; } } }));
    sim.player.controls.transport.write ({ true, LaunchQuantize::now, 0.0 });
    sim.run (24000 * 10);
    sim.player.controls.loop.write ({ true, 100, 200 });   // ahead of the song: nothing changes
    sim.run (24000 * 20);                                   // through the host's wrap at 16
    float quietest = 1;
    for (auto i = (size_t) 1000; i < sim.left.size(); ++i)
        quietest = std::min (quietest, sim.left[i]);
    CHECK_NEAR (quietest, 0.5, 1e-6);   // a crossfade between equal levels: never a dip
    CHECK_NEAR (sim.player.report.songBeat.load(), std::fmod ((sim.now() - 1) / 24000.0, 16.0), 1e-9);
}

TEST_CASE ("stemPlayer: a start due at Live's loop end sounds at the wrap, on the file sample of its beat, not a bar later")
{
    for (const bool split : { false, true })
        for (const auto [q, ppq0] : { std::pair { LaunchQuantize::bar, 13.0 }, std::pair { LaunchQuantize::beat, 15.5 } })
        {
            const double rate = 44100, bpm = 124, first = -4, from = 32;
            Sim sim (rate, bpm, ppq0, true);
            sim.sizes = { 37, 512, 1024 };
            sim.host.looping = true;
            sim.host.loopStart = 8;
            sim.host.loopEnd = 16;
            const double spbHost = rate * 60.0 / bpm;
            if (split)
                sim.before = [&sim, spbHost] (std::int64_t)
                {
                    if (sim.host.ppq >= sim.host.loopEnd - 1e-9)
                        sim.host.ppq = sim.host.loopStart + (sim.host.ppq - sim.host.loopEnd);
                    const auto toEnd = (int) std::ceil ((sim.host.loopEnd - sim.host.ppq) * spbHost - 1e-9);
                    sim.sizes = { std::max (1, std::min (512, toEnd)) };
                    sim.nextSize = 0;
                };
            const auto at = fileSample (rate, bpm, first, from);
            sim.player.handoff.publish (makeRender (1, rate, bpm, first, at + 44100, { { StemId::drums, [at] (std::int64_t i) { return i == at ? 1.0f : 0.0f; } } }));
            sim.player.controls.transport.write ({ true, q, from });
            sim.run ((std::int64_t) (12 * spbHost));
            // The host reaches its loop's end, 16, on the first sample at or past it, and goes on at 8.
            const auto wrap = (std::int64_t) std::ceil ((16.0 - ppq0) * spbHost - 1e-9);
            if (sim.firstSound() != wrap)
                sttest::fail (__FILE__, __LINE__, std::string (split ? "split" : "in-block") + " from " + std::to_string (ppq0) + ": sounded at "
                                                      + std::to_string (sim.firstSound()) + ", the wrap is at " + std::to_string (wrap));
            else
                CHECK_EQ (sim.left[(size_t) wrap], 1.0f);
        }
}

TEST_CASE ("stemPlayer: a tempo ramp inside big blocks (the host integrates it, the player takes each block as constant) never crossfades and stays within a few samples")
{
    // 120 -> 130 BPM over 8 s, blocks of 4096; render at 120 BPM; the stem's value says its sample.
    const double rate = 48000, b0 = 120, slope = 10.0 / 8.0, renderBpm = 120;
    const auto beatsAt = [=] (double t) { return (b0 * t + slope * t * t / 2) / 60.0; };
    Sim sim (rate, b0, 0.0, true);
    sim.sizes = { 4096 };
    sim.before = [&] (std::int64_t at)
    {
        sim.host.ppq = beatsAt (at / rate);
        sim.host.bpm = b0 + slope * at / rate;
    };
    sim.player.handoff.publish (makeRender (1, rate, renderBpm, 0, 48000 * 12, { { StemId::bass, [] (std::int64_t i) { return (float) (i + 1) * 1e-7f; } } }));
    sim.player.controls.transport.write ({ true, LaunchQuantize::now, 0.0 });
    sim.run (48000 * 8);
    const double spb = rate * 60.0 / renderBpm;
    double worstOff = 0, worstStep = 0;
    for (std::int64_t n = 4096; n < sim.now(); ++n)
    {
        const double pos = sim.left[(size_t) n] / 1e-7 - 1, prev = sim.left[(size_t) n - 1] / 1e-7 - 1;
        const double want = beatsAt (n / rate) * spb;
        const double stepWant = (b0 + slope * n / rate) / renderBpm;
        worstOff = std::max (worstOff, std::abs (pos - want));
        worstStep = std::max (worstStep, std::abs ((pos - prev) - stepWant));
    }
    std::printf ("       tempo ramp 120->130 BPM in 4096-sample blocks: at most %.3f samples off, step off by at most %.4f\n", worstOff, worstStep);
    CHECK (worstOff < 4.0);
    // A crossfade between two places would show as a step of several samples. The stem's values near
    // 0.04 are floats one ulp of which is 0.037 samples, and the player interpolates in float: a step
    // reads up to 0.08 samples off on arm64 and 0.1 on x64 from rounding alone.
    CHECK (worstStep < 0.15);
}

// --- FOLLOW LIVE (stems.follow) ------------------------------------------------------------------

TEST_CASE ("follow: Live's play starts the stems at once on its first sample, on the file sample of the start mark, attack whole, with blocks of 37, 512, 1024 and mixed")
{
    const Config configs[] = { { 48000, 120, { 37, 37, 37 } }, { 44100, 124, { 512, 512, 512 } }, { 48000, 123.62, { 1024, 1024, 1024 } },
                               { 44100, 128, { 37, 1024, 333 } }, { 96000, 125.5, { 64, 999, 13 } } };
    int checked = 0;
    for (const auto& c : configs)
    {
        const double first = -8, from = 128, ppq0 = 64;
        const auto at = fileSample (c.rate, c.bpm, first, from);
        Sim sim (c.rate, c.bpm, ppq0, false);   // Live stopped on bar 17
        sim.sizes = { c.block[0], c.block[1], c.block[2] };
        sim.player.handoff.publish (makeRender (1, c.rate, c.bpm, first, at + 48000,
                                                { { StemId::drums, [at] (std::int64_t i) { return i == at ? 1.0f : 0.0f; } } }));
        sim.player.controls.follow.write ({ true, from });
        sim.run (5000);
        CHECK_EQ (sim.firstSound(), (std::int64_t) -1);   // following, nothing plays until Live does
        CHECK ((int) sim.player.report.status.load() == (int) PlayStatus::stopped);

        sim.host.playing = true;
        const auto start = sim.now();
        sim.run (20000);
        if (sim.firstSound() != start)
            sttest::fail (__FILE__, __LINE__, "at " + std::to_string (c.rate) + " Hz, " + std::to_string (c.bpm) + " BPM: the start at sample "
                                                  + std::to_string (sim.firstSound()) + ", Live's first is " + std::to_string (start));
        else
        {
            CHECK_EQ (sim.left[(size_t) start], 1.0f);   // no fade: a start on a whole beat
            CHECK_EQ (sim.right[(size_t) start], -1.0f);
            CHECK_EQ (sim.firstSound (start + 1), (std::int64_t) -1);
            ++checked;
        }
        CHECK ((int) sim.player.report.status.load() == (int) PlayStatus::playing);
        CHECK (! sim.player.report.internal.load());
        CHECK_NEAR (sim.player.report.songBeat.load(), from + (sim.now() - 1 - start) * c.bpm / (60.0 * c.rate), 1e-9);
    }
    CHECK_EQ (checked, 5);
}

TEST_CASE ("follow: Live's stop stops the stems over 5 ms from its first stopped sample; its next play starts them again from the start mark")
{
    const double rate = 48000, bpm = 120;
    Sim sim (rate, bpm, 0.0, false);
    sim.sizes = { 512, 37 };
    sim.player.handoff.publish (makeRender (1, rate, bpm, 0, 48000 * 20, { { StemId::vocals, [] (std::int64_t i) { return 0.5f + (float) i * 1e-7f; } } }));
    sim.player.controls.follow.write ({ true, 8.0 });
    sim.run (1024);
    sim.host.playing = true;
    sim.run (48000);
    CHECK ((int) sim.player.report.status.load() == (int) PlayStatus::playing);

    sim.host.playing = false;   // Live stops; its ppq stays
    const auto at = sim.now();
    const float last = sim.left[(size_t) at - 1];
    sim.run (24000);
    const int fade = sim.player.jumpFadeSamples();
    // The place it played fades out from full weight, reading on.
    for (int k : { 0, 60, 120, 239 })
        CHECK_NEAR (sim.left[(size_t) (at + k)], (last + (k + 1) * 1e-7) * (1.0 - (double) k / fade), 1e-5);
    CHECK_EQ (sim.firstSound (at + fade), (std::int64_t) -1);   // and nothing after: no clock of its own goes on
    CHECK ((int) sim.player.report.status.load() == (int) PlayStatus::stopped);
    CHECK (std::isnan (sim.player.report.songBeat.load()));
    CHECK (! sim.player.report.playing.load());
    CHECK (! sim.player.report.internal.load());   // the tick shows Live's stopped playhead

    // Live plays again from bar 3: the start mark on its first sample.
    sim.host.ppq = 8;
    sim.host.playing = true;
    const auto again = sim.now();
    sim.run (4800);
    CHECK_NEAR (sim.left[(size_t) again], 0.5 + fileSample (rate, bpm, 0, 8.0) * 1e-7, 1e-6);
    CHECK_NEAR (sim.player.report.songBeat.load(), 8.0 + (sim.now() - 1 - again) / 24000.0, 1e-9);
}

TEST_CASE ("follow: Live's play mid-bar sounds fromBeat + (ppq - bar start) at once, within half a sample of its place, over a 5 ms entry")
{
    const Config configs[] = { { 48000, 120, { 512, 512, 512 } }, { 44100, 123.62, { 37, 1024, 333 } }, { 96000, 125.5, { 64, 999, 13 } } };
    for (const auto& c : configs)
        for (const bool liveSaysBar : { true, false })
        {
            const double first = 128, from = 128, ppq0 = 65.5;   // bar 17 starts at 64: song beat 129.5
            Sim sim (c.rate, c.bpm, ppq0, false);
            sim.sizes = { c.block[0], c.block[1], c.block[2] };
            if (liveSaysBar)
                sim.host.barStartPpq = 64;
            // Each sample's value says which file sample plays.
            sim.player.handoff.publish (makeRender (1, c.rate, c.bpm, first, fileSample (c.rate, c.bpm, first, 140),
                                                    { { StemId::bass, [] (std::int64_t i) { return (float) (i + 1) * 1e-6f; } } }));
            sim.player.controls.follow.write ({ true, from });
            sim.run (700);
            sim.host.playing = true;
            const auto start = sim.now();
            sim.run (24000);
            const int fade = sim.player.jumpFadeSamples();
            const double spb = c.rate * 60.0 / c.bpm;
            CHECK_EQ (sim.left[(size_t) start], 0.0f);   // from weight 0, linearly over 5 ms
            // Half way in, about half its weight: k / fade at sample k, reading the file on.
            const int half = fade / 2;
            CHECK_NEAR (sim.left[(size_t) (start + half)], (double) half / fade * (sim.left[(size_t) (start + fade)] - (fade - half) * 1e-6), 1e-6);
            double worst = 0;
            for (int k = fade; k < 20000; ++k)
            {
                const double ideal = (129.5 - first) * spb + k;   // where song beat 129.5 + k samples is in the file
                worst = std::max (worst, std::abs (sim.left[(size_t) (start + k)] / 1e-6 - 1 - ideal));
            }
            if (worst > 0.5 + 0.02)
                sttest::fail (__FILE__, __LINE__, "at " + std::to_string (c.bpm) + " BPM: " + std::to_string (worst) + " samples off");
            // Sample for sample after the entry: whole file samples, one a host sample.
            const auto a = (double) sim.left[(size_t) (start + fade + 10)] / 1e-6, b = (double) sim.left[(size_t) (start + fade + 11)] / 1e-6;
            CHECK_NEAR (b - a, 1.0, 0.02);
            CHECK_NEAR (a - std::round (a), 0.0, 0.02);
            CHECK_NEAR (sim.player.report.songBeat.load(), 129.5 + (sim.now() - 1 - start) * c.bpm / (60.0 * c.rate), 1e-9);
        }
}

TEST_CASE ("follow: a host that says it plays a block late (Live as AU) starts the stems in phase with where it started")
{
    const double rate = 44100, bpm = 124;
    Sim sim (rate, bpm, 32.0, false);
    sim.sizes = { 512 };
    sim.player.handoff.publish (makeRender (1, rate, bpm, 0, 44100 * 30, { { StemId::vocals, [] (std::int64_t i) { return (float) (i + 1) * 1e-7f; } } }));
    sim.player.controls.follow.write ({ true, 16.0 });
    sim.run (2048);
    // Its first playing block went by unseen (ppq 32); this one is seen playing, a block on.
    const double blockBeats = 512 * bpm / (60.0 * rate);
    sim.host.ppq = 32 + blockBeats;
    sim.host.playing = true;
    sim.host.startedAtPpq = 32;
    const auto start = sim.now();
    sim.run (512);
    sim.host.startedAtPpq = std::numeric_limits<double>::quiet_NaN();
    sim.run (10000);
    // Song beat 16 + (ppq - 32): the file sample of 16 + one block at this block's first sample.
    const auto want = fileSample (rate, bpm, 0, 16.0) + 512;
    const int fade = sim.player.jumpFadeSamples();
    CHECK_EQ (sim.left[(size_t) start], 0.0f);   // mid-beat: a 5 ms entry
    CHECK_NEAR (sim.left[(size_t) (start + fade)], (want + fade + 1) * 1e-7, 1e-7);
    CHECK_NEAR (sim.left[(size_t) (start + 5000)], (want + 5000 + 1) * 1e-7, 1e-7);
    CHECK_NEAR (sim.player.report.songBeat.load(), 16.0 + (sim.host.ppq - 32.0) - bpm / (60.0 * rate), 1e-9);
}

TEST_CASE ("follow: with a song loop the start wraps inside it at once, then wraps on the exact sample")
{
    const double rate = 48000, bpm = 120, first = 120;
    Sim sim (rate, bpm, 67.0, false);   // bar 17 starts at 64: song beat 131, past the loop [128, 130): 129
    sim.sizes = { 37, 512, 1024 };
    sim.player.handoff.publish (makeRender (1, rate, bpm, first, fileSample (rate, bpm, first, 140),
                                            { { StemId::bass, [] (std::int64_t i) { return (float) (i + 1) * 1e-6f; } } }));
    sim.player.controls.loop.write ({ true, 128, 130 });
    sim.player.controls.follow.write ({ true, 128.0 });
    sim.run (300);
    sim.host.playing = true;
    const auto start = sim.now();
    sim.run (24000 * 5);
    const int fade = sim.player.jumpFadeSamples();
    const auto at129 = fileSample (rate, bpm, first, 129), at128 = fileSample (rate, bpm, first, 128);
    CHECK_NEAR (sim.left[(size_t) start], (at129 + 1) * 1e-6, 1e-7);   // a whole beat: its attack
    CHECK_NEAR (sim.left[(size_t) (start + 23999)], (at129 + 23999 + 1) * 1e-6, 1e-7);
    // One beat on, song beat 130 wraps to 128 on that sample, the loop's start coming in over 5 ms.
    for (int wrap = 0; wrap < 2; ++wrap)
    {
        const auto w = start + 24000 + wrap * 48000;
        CHECK_NEAR (sim.left[(size_t) (w + fade)], (at128 + fade + 1) * 1e-6, 1e-7);
        CHECK_NEAR (sim.left[(size_t) (w + 30000)], (at128 + 30000 + 1) * 1e-6, 1e-7);
    }
}

TEST_CASE ("follow: Live's play while the player's own clock auditions: the audition fades out in 5 ms as the start mark sounds at once")
{
    const double rate = 48000, bpm = 120, first = 0;
    Sim sim (rate, bpm, 30.0, false);
    sim.sizes = { 333 };
    const auto at128 = fileSample (rate, bpm, first, 128);
    sim.player.handoff.publish (makeRender (1, rate, bpm, first, at128 + 48000,
                                            { { StemId::drums, [at128] (std::int64_t i) { return i == at128 ? 1.0f : 0.25f; } } }));
    sim.player.controls.follow.write ({ true, 128.0 });
    sim.player.controls.transport.write ({ true, LaunchQuantize::bar, 16.0 });   // PLAY: on the player's own clock
    sim.run (24000);
    CHECK (sim.player.report.internal.load());
    CHECK_NEAR (sim.left[10000], 0.25, 1e-6);

    sim.host.ppq = 32;
    sim.host.barStartPpq = 32;
    sim.host.playing = true;
    const auto start = sim.now();
    sim.run (4800);
    const int fade = sim.player.jumpFadeSamples();
    CHECK_NEAR (sim.left[(size_t) start], 1.25, 1e-6);   // the audition at full weight, and the attack whole
    for (int k : { 1, 60, 120, 239 })
        CHECK_NEAR (sim.left[(size_t) (start + k)], 0.25 + 0.25 * (1.0 - (double) k / fade), 1e-5);
    CHECK_NEAR (sim.left[(size_t) (start + fade)], 0.25, 1e-6);
    CHECK (! sim.player.report.internal.load());
    CHECK_NEAR (sim.player.report.songBeat.load(), 128.0 + (sim.now() - 1 - start) / 24000.0, 1e-9);
}

TEST_CASE ("follow: set while Live plays it starts nothing, a start mark moved while the stems play never jumps, and off, Live's stop leaves the own clock on")
{
    const double rate = 48000, bpm = 120;
    Sim sim (rate, bpm, 0.0, true);
    sim.sizes = { 512, 37 };
    sim.player.handoff.publish (makeRender (1, rate, bpm, 0, 48000 * 120, { { StemId::bass, [] (std::int64_t i) { return (float) (i + 1) * 1e-7f; } } }));
    sim.run (4096);
    sim.player.controls.follow.write ({ true, 8.0 });
    sim.run (48000);
    CHECK_EQ (sim.firstSound(), (std::int64_t) -1);
    CHECK ((int) sim.player.report.status.load() == (int) PlayStatus::stopped);

    // Live stops and plays from 0: from beat 8.
    sim.host.playing = false;
    sim.run (4096);
    sim.host.ppq = 0;
    sim.host.playing = true;
    const auto start = sim.now();
    sim.run (24000);
    CHECK_EQ (sim.firstSound(), start);
    CHECK_NEAR (sim.player.report.songBeat.load(), 8.0 + (sim.now() - 1 - start) / 24000.0, 1e-9);

    // The start mark moves while it plays: no jump, sample for sample.
    const auto moved = sim.now();
    sim.player.controls.follow.write ({ true, 64.0 });
    sim.run (24000);
    float worst = 0;
    for (auto i = (size_t) start + 1; i < sim.left.size(); ++i)
        worst = std::max (worst, std::abs (sim.left[i] - sim.left[i - 1] - 1e-7f));
    CHECK (worst < 1e-8f);
    CHECK_NEAR (sim.player.report.songBeat.load(), 8.0 + (sim.now() - 1 - start) / 24000.0, 1e-9);
    CHECK (sim.now() > moved);

    // Live's next play takes the new mark.
    sim.host.playing = false;
    sim.run (4096);
    sim.host.ppq = 0;
    sim.host.playing = true;
    const auto again = sim.now();
    sim.run (4800);
    CHECK_NEAR (sim.left[(size_t) again], (fileSample (rate, bpm, 0, 64.0) + 1) * 1e-7, 1e-8);

    // FOLLOW LIVE off while it plays: it plays on; Live's stop then leaves the player's own clock on.
    sim.player.controls.follow.write ({ false, 0.0 });
    sim.run (4800);
    sim.host.playing = false;
    sim.run (4800);
    CHECK ((int) sim.player.report.status.load() == (int) PlayStatus::playing);
    CHECK (sim.player.report.internal.load());
    CHECK (sim.left.back() != 0.0f);
}

TEST_CASE ("follow: Live's pre-roll: following from the count-in, the start mark sounds on ppq 0's sample")
{
    for (const double ppq0 : { -4.0, -3.3 })
    {
        const double rate = 44100, bpm = 124;
        Sim sim (rate, bpm, ppq0, false);
        sim.sizes = { 512, 37 };
        const auto at = fileSample (rate, bpm, -4, 16);
        sim.player.handoff.publish (makeRender (1, rate, bpm, -4, at + 44100, { { StemId::drums, [at] (std::int64_t i) { return i == at ? 1.0f : 0.0f; } } }));
        sim.player.controls.follow.write ({ true, 16.0 });
        sim.run (512);
        sim.host.playing = true;
        const auto start = sim.now();
        sim.run (44100 * 3);
        CHECK_EQ (sim.firstSound(), start + hostSample (0.0, ppq0, bpm, rate));
        CHECK_EQ (sim.firstSound() >= 0 ? sim.left[(size_t) sim.firstSound()] : 0.0f, 1.0f);
    }
}

TEST_CASE ("follow: off, or on and back off, the player does exactly what it did before FOLLOW LIVE, sample for sample")
{
    // Live stopped mid-song, PLAY on the player's own clock, Live starts (re-arm on its next bar),
    // stops (the own clock goes on), starts again.
    const auto scenario = [] (int followWrites)
    {
        Sim sim (48000, 126, 37.3, false);
        sim.sizes = { 512, 37, 1024 };
        sim.player.handoff.publish (makeRender (1, 48000, 124, -4, 48000 * 60, { { StemId::vocals, [] (std::int64_t i) { return (float) (i % 8192) / 8192.0f; } } }));
        if (followWrites > 0)
            sim.player.controls.follow.write ({ true, 99.0 });
        sim.run (1024);
        if (followWrites > 1)
            sim.player.controls.follow.write ({ false, 0.0 });
        sim.player.controls.transport.write ({ true, LaunchQuantize::bar, 16.0 });
        sim.run (48000);
        sim.host.playing = true;
        sim.host.ppq = 40.5;
        sim.run (96000);
        sim.host.playing = false;
        sim.run (48000);
        sim.host.playing = true;
        sim.host.ppq = 3.0;
        sim.run (96000);
        return sim.left;
    };
    const auto before = scenario (0);
    const auto offAgain = scenario (2);
    CHECK (before == offAgain);
    CHECK (before != scenario (1));   // and on, it does change what plays
}

TEST_CASE ("follow: Live's loop brace going back before the start point plays the earlier song beats, on their file samples, inside a block or between two; a launch stays silent there")
{
    for (const bool split : { false, true })
        for (const bool following : { true, false })
        {
            // Live loops [64, 96) and starts at 80, a bar line: song beat 128 there, so 112 at 64.
            const double rate = 44100, bpm = 124, first = 100, from = 128;
            Sim sim (rate, bpm, 80.0, false);
            sim.sizes = { 37, 512, 1024 };
            sim.host.looping = true;
            sim.host.loopStart = 64;
            sim.host.loopEnd = 96;
            const double spbHost = rate * 60.0 / bpm;
            if (split)
                sim.before = [&sim, spbHost] (std::int64_t)
                {
                    // A host that splits its blocks at the loop's end, and starts the next at loopStart.
                    if (sim.host.ppq >= sim.host.loopEnd - 1e-9)
                        sim.host.ppq = sim.host.loopStart + (sim.host.ppq - sim.host.loopEnd);
                    const auto toEnd = (int) std::ceil ((sim.host.loopEnd - sim.host.ppq) * spbHost - 1e-9);
                    sim.sizes = { std::max (1, std::min (512, toEnd)) };
                    sim.nextSize = 0;
                };
            sim.player.handoff.publish (makeRender (1, rate, bpm, first, fileSample (rate, bpm, first, 150),
                                                    { { StemId::bass, [] (std::int64_t i) { return (float) (i + 1) * 1e-7f; } } }));
            if (following)
                sim.player.controls.follow.write ({ true, from });
            sim.run (512);
            sim.host.playing = true;
            if (! following)
                sim.player.controls.transport.write ({ true, LaunchQuantize::now, from });   // a launch at 80 instead
            const auto start = sim.now();
            sim.run ((std::int64_t) (82 * spbHost));   // two of Live's wraps, and a bit
            const int fade = sim.player.jumpFadeSamples();
            const auto at = [&] (std::int64_t n) { return (double) sim.left[(size_t) n] / 1e-7 - 1; };   // the file sample heard
            const auto fs112 = fileSample (rate, bpm, first, 112), fs128 = fileSample (rate, bpm, first, 128);
            const std::string name = std::string (split ? "split" : "in-block") + (following ? ", following" : ", launched");
            CHECK_NEAR (at (start), (double) fs128, 0.25);
            for (int wrap = 0; wrap < 2; ++wrap)
            {
                // Live reaches 96 and goes on at 64: the first host sample at or past 96 beats, rounded up.
                const auto w = start + (std::int64_t) std::ceil ((16 + 32.0 * wrap) * spbHost - 1e-6 * spbHost - 1e-9);
                if (! following)
                {
                    // A launch: silent from the wrap (after its 5 ms) until Live is back at 80.
                    if (sim.firstSound (w + fade) != start + (std::int64_t) std::ceil ((32 + 32.0 * wrap) * spbHost - 1e-6 * spbHost - 1e-9))
                        sttest::fail (__FILE__, __LINE__, name + ": not silent from 64 to 80 after wrap " + std::to_string (wrap));
                    continue;
                }
                // Following: song beat 112 comes in over 5 ms on the wrap's sample, on its file sample,
                // then plays on sample for sample through the start point (80) to the loop's end.
                double worst = 0;
                const auto next = start + (std::int64_t) std::ceil ((48 + 32.0 * wrap) * spbHost - 1e-6 * spbHost - 1e-9);
                for (auto n = w + fade; n < next; ++n)
                    worst = std::max (worst, std::abs (at (n) - (double) (fs112 + (n - w))));
                if (worst > 0.25)
                    sttest::fail (__FILE__, __LINE__, name + ": wrap " + std::to_string (wrap) + " off by " + std::to_string (worst) + " file samples");
            }
        }
}
