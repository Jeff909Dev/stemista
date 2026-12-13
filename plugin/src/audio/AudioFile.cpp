#include "AudioFile.h"

namespace st
{

namespace
{
    // AudioFormatManager has no documented thread-safety; each scan or render thread gets its own.
    juce::AudioFormatManager& formats()
    {
        thread_local juce::AudioFormatManager manager;
        if (manager.getNumKnownFormats() == 0)
            manager.registerBasicFormats();
        return manager;
    }
}

bool isAudioFileName (const juce::String& fileName)
{
    if (fileName.startsWithChar ('.'))
        return false;
    const auto ext = fileName.fromLastOccurrenceOf (".", false, false).toLowerCase();
    return ext == "wav" || ext == "aif" || ext == "aiff" || ext == "flac" || ext == "mp3";
}

std::optional<double> probeDurationSec (const juce::File& file)
{
    std::unique_ptr<juce::AudioFormatReader> reader (formats().createReaderFor (file));
    if (reader == nullptr || reader->sampleRate <= 0 || reader->lengthInSamples <= 0)
        return std::nullopt;
    return (double) reader->lengthInSamples / reader->sampleRate;
}

std::optional<AudioData> readAudio (const juce::File& file, double maxSeconds)
{
    std::unique_ptr<juce::AudioFormatReader> reader (formats().createReaderFor (file));
    if (reader == nullptr || reader->sampleRate <= 0 || reader->lengthInSamples <= 0 || reader->numChannels == 0)
        return std::nullopt;

    auto length = reader->lengthInSamples;
    if (maxSeconds > 0)
        length = std::min (length, (juce::int64) (maxSeconds * reader->sampleRate));
    if (length > std::numeric_limits<int>::max() / 2)
        return std::nullopt;

    AudioData data;
    data.sampleRate = reader->sampleRate;
    data.buffer.setSize (2, (int) length);
    if (! reader->read (&data.buffer, 0, (int) length, 0, true, reader->numChannels > 1))
        return std::nullopt;
    if (reader->numChannels == 1)
        data.buffer.copyFrom (1, 0, data.buffer, 0, 0, (int) length);
    return data;
}

bool writeWav (const juce::File& file, const juce::AudioBuffer<float>& buffer, double sampleRate, int bitsPerSample)
{
    juce::TemporaryFile temp (file);
    {
        std::unique_ptr<juce::OutputStream> stream = std::make_unique<juce::FileOutputStream> (temp.getFile());
        if (! static_cast<juce::FileOutputStream*> (stream.get())->openedOk())
            return false;

        juce::WavAudioFormat wav;
        // createWriterFor takes the stream's ownership on success (juce_AudioFormat.h:132-145).
        auto writer = wav.createWriterFor (stream, juce::AudioFormatWriterOptions{}
                                                       .withSampleRate (sampleRate)
                                                       .withNumChannels (buffer.getNumChannels())
                                                       .withBitsPerSample (bitsPerSample)
                                                       .withSampleFormat (bitsPerSample == 32 ? juce::AudioFormatWriterOptions::SampleFormat::floatingPoint
                                                                                              : juce::AudioFormatWriterOptions::SampleFormat::integral));
        if (writer == nullptr)
            return false;
        if (! writer->writeFromAudioSampleBuffer (buffer, 0, buffer.getNumSamples()))
            return false;
    }
    return temp.overwriteTargetFileWithTemporary();
}

} // namespace st
