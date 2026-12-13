// writeWav and readAudio: what a drag or a send to Live writes is what was played, sample for sample.

#include "Test.h"

#include "../src/audio/AudioFile.h"

using namespace st;

TEST_CASE ("audio file: writeWav writes 32-bit float, over full scale too, and readAudio reads it back sample for sample")
{
    const auto file = juce::File::getSpecialLocation (juce::File::tempDirectory).getChildFile ("StemistaTests-" + juce::Uuid().toString().substring (0, 8) + ".wav");
    juce::AudioBuffer<float> buffer (2, 4800);
    for (int i = 0; i < buffer.getNumSamples(); ++i)
    {
        buffer.setSample (0, i, (float) std::sin (i * 0.01) * 1.5f);   // +3.5 dBFS: kept, never clipped
        buffer.setSample (1, i, (float) i / buffer.getNumSamples());
    }

    CHECK (writeWav (file, buffer, 48000));
    CHECK (isAudioFileName (file.getFileName()));
    CHECK (! isAudioFileName (".hidden.wav"));
    const auto duration = probeDurationSec (file);
    CHECK (duration.has_value());
    CHECK_NEAR (duration.value_or (0), 0.1, 1e-9);

    const auto back = readAudio (file);
    CHECK (back.has_value());
    if (back)
    {
        CHECK_EQ (back->sampleRate, 48000.0);
        CHECK_EQ (back->buffer.getNumSamples(), buffer.getNumSamples());
        float worst = 0;
        for (int ch = 0; ch < 2; ++ch)
            for (int i = 0; i < buffer.getNumSamples(); ++i)
                worst = std::max (worst, std::abs (back->buffer.getSample (ch, i) - buffer.getSample (ch, i)));
        CHECK_EQ (worst, 0.0f);
    }
    file.deleteFile();
}

TEST_CASE ("audio file: a mono file reads as two equal channels; a file that is not audio reads as nothing")
{
    const auto dir = juce::File::getSpecialLocation (juce::File::tempDirectory).getChildFile ("StemistaTests-" + juce::Uuid().toString().substring (0, 8));
    dir.createDirectory();
    juce::AudioBuffer<float> mono (1, 100);
    for (int i = 0; i < 100; ++i)
        mono.setSample (0, i, 0.01f * (float) i);
    const auto wav = dir.getChildFile ("mono.wav");
    CHECK (writeWav (wav, mono, 44100));
    const auto back = readAudio (wav);
    CHECK (back && back->buffer.getNumChannels() == 2);
    if (back)
        CHECK_EQ (back->buffer.getSample (1, 42), back->buffer.getSample (0, 42));

    const auto text = dir.getChildFile ("notes.wav");
    text.replaceWithText ("not audio");
    CHECK (! readAudio (text).has_value());
    dir.deleteRecursively();
}
