#pragma once

#include <juce_audio_formats/juce_audio_formats.h>

#include <optional>

namespace st
{

/** Decoded audio, always two channels (mono is duplicated). */
struct AudioData
{
    juce::AudioBuffer<float> buffer;
    double sampleRate = 0;
};

bool isAudioFileName (const juce::String& fileName);

/** Header only: length / sample rate. */
std::optional<double> probeDurationSec (const juce::File& file);

/** Decodes the whole file (or its first maxSeconds when > 0) to stereo float. */
std::optional<AudioData> readAudio (const juce::File& file, double maxSeconds = 0);

/** A WAV, atomically replaced. 32 bits: float, every sample as the buffer holds it, over full scale
    too. 24 or 16: integer, clipped at full scale. */
bool writeWav (const juce::File& file, const juce::AudioBuffer<float>& buffer, double sampleRate, int bitsPerSample = 32);

} // namespace st
