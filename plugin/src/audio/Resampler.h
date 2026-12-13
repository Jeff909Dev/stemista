#pragma once

// Sample-rate conversion of a whole render, off the audio thread: a stem rendered at 48 kHz plays in
// a 44.1 kHz set at 44.1 kHz, sample for sample. plugin/tests/ResamplerTests.cpp measures it.

#include <juce_audio_basics/juce_audio_basics.h>

namespace st::resampler
{

/** The low-pass every conversion applies: a Kaiser-windowed sinc whose passband ends at
    kPassband of the lower Nyquist and whose stopband starts at the lower Nyquist, kStopbandDb
    down. */
constexpr double kPassband = 0.905;
constexpr double kStopbandDb = 110.0;

/** `in` at `toRate`, with no delay: output sample k is the input at k / toRate seconds, as long as
    the input to the nearest sample. Rates whose ratio reduces to a denominator up to 4096 (44.1 and
    48 kHz and their multiples) use one exact filter per phase; any other ratio blends the two
    nearest of 2048 phases. The input as it is when the rates match. */
juce::AudioBuffer<float> resample (const juce::AudioBuffer<float>& in, double fromRate, double toRate);

/** How many input samples each output sample reads from (both sides of it), for the log. */
int tapsFor (double fromRate, double toRate);

} // namespace st::resampler
