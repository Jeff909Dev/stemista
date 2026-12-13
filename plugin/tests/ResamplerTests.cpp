// The resampler a render goes through when the host's rate is not the files' (48 kHz renders in a
// 44.1 kHz set): how clean a tone comes out, how flat the passband is, how much of what is above
// the new Nyquist folds back, and that it adds no delay. JUCE's WindowedSinc and Lagrange
// interpolators are measured on the same signals, for the record.

#include "Test.h"

#include "../src/audio/Resampler.h"

#include <juce_audio_basics/juce_audio_basics.h>

#include <chrono>
#include <cstdio>

using namespace st;

namespace
{
    constexpr double kPi = 3.14159265358979323846;

    juce::AudioBuffer<float> tone (double hz, double rate, double seconds, double amplitude = 0.5)
    {
        juce::AudioBuffer<float> b (1, (int) std::lround (seconds * rate));
        for (int i = 0; i < b.getNumSamples(); ++i)
            b.setSample (0, i, (float) (amplitude * std::sin (2 * kPi * hz * i / rate)));
        return b;
    }

    struct Fit
    {
        double amplitude = 0, phase = 0;
        /** What is left once the best sine at the tone's frequency is taken out, in dB under the tone. */
        double residualDb = 0;
    };

    /** The least-squares sine at `hz` through `y` (rate `rate`), away from the first and last 10 %. */
    Fit fit (const float* y, int n, double hz, double rate)
    {
        const int from = n / 10, to = n - n / 10;
        double ss = 0, cc = 0, sc = 0, ys = 0, yc = 0;
        for (int i = from; i < to; ++i)
        {
            const double s = std::sin (2 * kPi * hz * i / rate), c = std::cos (2 * kPi * hz * i / rate);
            ss += s * s; cc += c * c; sc += s * c; ys += y[i] * s; yc += y[i] * c;
        }
        const double det = ss * cc - sc * sc;
        const double a = (ys * cc - yc * sc) / det, b = (yc * ss - ys * sc) / det;
        double residual = 0, signal = 0;
        for (int i = from; i < to; ++i)
        {
            const double model = a * std::sin (2 * kPi * hz * i / rate) + b * std::cos (2 * kPi * hz * i / rate);
            residual += (y[i] - model) * (y[i] - model);
            signal += model * model;
        }
        Fit f;
        f.amplitude = std::sqrt (a * a + b * b);
        f.phase = std::atan2 (b, a);
        f.residualDb = 10 * std::log10 (std::max (1e-30, residual) / std::max (1e-30, signal));
        return f;
    }

    double rmsDb (const float* y, int n, double reference)
    {
        double sum = 0;
        for (int i = n / 10; i < n - n / 10; ++i)
            sum += (double) y[i] * y[i];
        return 20 * std::log10 (std::max (1e-30, std::sqrt (sum / (n - 2 * (n / 10)))) / reference);
    }

    /** `in` at `toRate` through one of JUCE's interpolators. */
    template <typename Interpolator>
    std::vector<float> juceResample (const juce::AudioBuffer<float>& in, double fromRate, double toRate)
    {
        Interpolator interpolator;
        std::vector<float> out ((size_t) std::lround (in.getNumSamples() * toRate / fromRate) - 400);
        interpolator.process (fromRate / toRate, in.getReadPointer (0), out.data(), (int) out.size());
        return out;
    }

    void report (const char* what, double value, const char* unit)
    {
        std::printf ("       %-58s %9.2f %s\n", what, value, unit);
    }
}

TEST_CASE ("resampler: 48 -> 44.1 kHz: a 1 kHz tone comes out more than 110 dB clean, on time, 0.00 dB")
{
    const auto in = tone (1000, 48000, 2.0);
    const auto out = resampler::resample (in, 48000, 44100);
    CHECK_EQ (out.getNumSamples(), 88200);
    const auto f = fit (out.getReadPointer (0), out.getNumSamples(), 1000, 44100);
    report ("1 kHz 48->44.1: residual (THD+N)", f.residualDb, "dB");
    CHECK (f.residualDb < -110);
    CHECK_NEAR (f.amplitude, 0.5, 0.5 * 1e-4);
    CHECK_NEAR (f.phase, 0.0, 1e-5);   // no delay: sample k is the input at k / 44100 s

    const auto lagrange = juceResample<juce::LagrangeInterpolator> (in, 48000, 44100);
    const auto sinc = juceResample<juce::WindowedSincInterpolator> (in, 48000, 44100);
    report ("  JUCE LagrangeInterpolator, same tone", fit (lagrange.data(), (int) lagrange.size(), 1000, 44100).residualDb, "dB");
    report ("  JUCE WindowedSincInterpolator, same tone", fit (sinc.data(), (int) sinc.size(), 1000, 44100).residualDb, "dB");
}

TEST_CASE ("resampler: 48 -> 44.1 kHz: the passband is flat to 19.9 kHz, and 22.4 to 24 kHz folds back more than 100 dB down")
{
    for (const double hz : { 10000.0, 18000.0, 19900.0 })
    {
        const auto out = resampler::resample (tone (hz, 48000, 1.0), 48000, 44100);
        const auto f = fit (out.getReadPointer (0), out.getNumSamples(), hz, 44100);
        const double gainDb = 20 * std::log10 (f.amplitude / 0.5);
        char what[96];
        std::snprintf (what, sizeof what, "%.1f kHz 48->44.1: gain", hz / 1000);
        report (what, gainDb, "dB");
        CHECK (std::abs (gainDb) < 0.01);
        CHECK (f.residualDb < -100);
    }
    for (const double hz : { 22400.0, 23000.0, 23900.0 })
    {
        const auto in = tone (hz, 48000, 1.0);
        const auto out = resampler::resample (in, 48000, 44100);
        const double folded = rmsDb (out.getReadPointer (0), out.getNumSamples(), 0.5 / std::sqrt (2.0));
        char what[96];
        std::snprintf (what, sizeof what, "%.1f kHz 48->44.1: what folds back under 22.05 kHz", hz / 1000);
        report (what, folded, "dB");
        CHECK (folded < -100);
        if (hz == 23000.0)
        {
            const auto sinc = juceResample<juce::WindowedSincInterpolator> (in, 48000, 44100);
            const auto lagrange = juceResample<juce::LagrangeInterpolator> (in, 48000, 44100);
            report ("  JUCE WindowedSincInterpolator, 23 kHz folded", rmsDb (sinc.data(), (int) sinc.size(), 0.5 / std::sqrt (2.0)), "dB");
            report ("  JUCE LagrangeInterpolator, 23 kHz folded", rmsDb (lagrange.data(), (int) lagrange.size(), 0.5 / std::sqrt (2.0)), "dB");
        }
    }
}

TEST_CASE ("resampler: 44.1 -> 48 kHz and 96 -> 44.1 kHz keep a tone clean and on time")
{
    {
        const auto out = resampler::resample (tone (1000, 44100, 2.0), 44100, 48000);
        CHECK_EQ (out.getNumSamples(), 96000);
        const auto f = fit (out.getReadPointer (0), out.getNumSamples(), 1000, 48000);
        report ("1 kHz 44.1->48: residual", f.residualDb, "dB");
        CHECK (f.residualDb < -110);
        CHECK_NEAR (f.phase, 0.0, 1e-5);
        const auto high = resampler::resample (tone (19000, 44100, 1.0), 44100, 48000);
        const auto h = fit (high.getReadPointer (0), high.getNumSamples(), 19000, 48000);
        report ("19 kHz 44.1->48: gain", 20 * std::log10 (h.amplitude / 0.5), "dB");
        CHECK (std::abs (20 * std::log10 (h.amplitude / 0.5)) < 0.01);
    }
    {
        const auto out = resampler::resample (tone (5000, 96000, 1.0), 96000, 44100);
        const auto f = fit (out.getReadPointer (0), out.getNumSamples(), 5000, 44100);
        report ("5 kHz 96->44.1: residual", f.residualDb, "dB");
        CHECK (f.residualDb < -110);
        CHECK_NEAR (f.phase, 0.0, 1e-5);
    }
    {
        // A ratio with no small denominator: the blended phases.
        const auto out = resampler::resample (tone (1000, 48000, 1.0), 48000, 44099.5);
        const auto f = fit (out.getReadPointer (0), out.getNumSamples(), 1000, 44099.5);
        report ("1 kHz 48->44.0995 (blended phases): residual", f.residualDb, "dB");
        CHECK (f.residualDb < -100);
    }
}

TEST_CASE ("resampler: a constant stays constant to the last sample, the same rate is a copy, and a 6-minute stem takes seconds")
{
    juce::AudioBuffer<float> dc (2, 48000);
    juce::FloatVectorOperations::fill (dc.getWritePointer (0), 0.25f, 48000);
    juce::FloatVectorOperations::fill (dc.getWritePointer (1), -0.5f, 48000);
    const auto out = resampler::resample (dc, 48000, 44100);
    CHECK_EQ (out.getNumChannels(), 2);
    float worst = 0;
    for (int i = 200; i < out.getNumSamples() - 200; ++i)
        worst = std::max ({ worst, std::abs (out.getSample (0, i) - 0.25f), std::abs (out.getSample (1, i) + 0.5f) });
    CHECK (worst < 1e-6f);

    const auto same = resampler::resample (dc, 48000, 48000);
    CHECK_EQ (same.getSample (1, 123), -0.5f);

    // One stereo stem of a 6-minute song, 48 -> 44.1 kHz.
    juce::AudioBuffer<float> stem (2, 48000 * 360);
    for (int ch = 0; ch < 2; ++ch)
        for (int i = 0; i < stem.getNumSamples(); ++i)
            stem.setSample (ch, i, (float) std::sin (i * 0.01 * (ch + 1)));
    const auto start = std::chrono::steady_clock::now();
    const auto converted = resampler::resample (stem, 48000, 44100);
    const double seconds = std::chrono::duration<double> (std::chrono::steady_clock::now() - start).count();
    report ("one 6-minute stereo stem 48->44.1, one core", seconds, "s");
    report ("taps per output sample (48->44.1)", resampler::tapsFor (48000, 44100), "");
    CHECK_EQ (converted.getNumSamples(), 44100 * 360);
    CHECK (seconds < 30);
}

#include "../src/audio/AudioFile.h"
#include "../src/audio/RenderLoader.h"

TEST_CASE ("resampler: a whole song's render (6 stems, 6 minutes, 48 kHz files) loads into a 44.1 kHz host (STEMISTA_SLOW=1)")
{
    if (juce::SystemStats::getEnvironmentVariable ("STEMISTA_SLOW", {}) != "1")
        return;   // 830 MB of WAVs in the scratch home: only on request
    const auto dir = juce::File::getSpecialLocation (juce::File::userHomeDirectory).getChildFile ("song");
    dir.createDirectory();
    RenderSource source;
    source.bpm = 124;
    source.firstBeat = -8;
    juce::AudioBuffer<float> stem (2, 48000 * 360);
    for (int s = 0; s < kStemCount; ++s)
    {
        for (int ch = 0; ch < 2; ++ch)
            for (int i = 0; i < stem.getNumSamples(); ++i)
                stem.setSample (ch, i, 0.2f * (float) std::sin (i * 0.003 * (s + 1) + ch));
        const auto file = dir.getChildFile (juce::String (std::string (stemName ((StemId) s))) + ".wav");
        CHECK (writeWav (file, stem, 48000));
        source.files.push_back ({ (StemId) s, file });
    }
    for (const double rate : { 48000.0, 44100.0 })
    {
        const auto start = std::chrono::steady_clock::now();
        const auto loaded = loadRender (source, 1, rate);
        const double seconds = std::chrono::duration<double> (std::chrono::steady_clock::now() - start).count();
        const auto* render = std::get_if<std::shared_ptr<const Render>> (&loaded);
        CHECK (render != nullptr);
        if (render == nullptr)
            continue;
        const double megabytes = (double) (*render)->length * 2 * 4 * (double) (*render)->audio.size() / 1e6;
        char what[96];
        std::snprintf (what, sizeof what, "6 stems x 6 min, 48 kHz files, host at %.1f kHz: load", rate / 1000);
        report (what, seconds, "s");
        report ("  its samples in memory", megabytes, "MB");
    }
    dir.deleteRecursively();
}
