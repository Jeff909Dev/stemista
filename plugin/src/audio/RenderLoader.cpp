#include "RenderLoader.h"

#include "AudioFile.h"
#include "Resampler.h"

#include <atomic>
#include <mutex>
#include <optional>
#include <thread>

namespace st
{

namespace
{
    /** Stems decoded and resampled at once: each holds its file and its resampled copy meanwhile. */
    constexpr int kParallel = 3;

    struct Decoded
    {
        juce::AudioBuffer<float> audio;
        double fileRate = 0;
        std::string error;
    };
}

std::variant<std::shared_ptr<const Render>, std::string> loadRender (const RenderSource& source, int serial, double hostRate,
                                                                     const std::function<bool()>& cancelled)
{
    if (source.files.empty())
        return std::string ("stems.load names no files");
    if (! (source.bpm > 0))
        return std::string ("stems.load needs a bpm above 0");
    for (const auto& f : source.files)
        if (! f.file.existsAsFile())
            return "No " + std::string (stemName (f.stem)) + " file at " + f.file.getFullPathName().toStdString();

    std::vector<Decoded> decoded (source.files.size());
    std::atomic<size_t> nextIndex { 0 };
    std::atomic<bool> stop { false };
    const auto work = [&]
    {
        for (size_t i; (i = nextIndex++) < source.files.size();)
        {
            if (stop || (cancelled && cancelled()))
            {
                stop = true;
                return;
            }
            const auto& f = source.files[i];
            auto data = readAudio (f.file);
            if (! data)
            {
                decoded[i].error = f.file.getFullPathName().toStdString() + " is not audio " STEMISTA_NAME " can read";
                stop = true;
                return;
            }
            decoded[i].fileRate = data->sampleRate;
            const bool convert = hostRate > 0 && hostRate != data->sampleRate;
            decoded[i].audio = convert ? resampler::resample (data->buffer, data->sampleRate, hostRate) : std::move (data->buffer);
        }
    };
    std::vector<std::thread> threads;
    for (int t = 0; t < std::min (kParallel, (int) source.files.size()); ++t)
        threads.emplace_back (work);
    for (auto& t : threads)
        t.join();

    for (const auto& d : decoded)
        if (! d.error.empty())
            return d.error;
    if (stop)
        return std::string ("Cancelled");
    for (size_t i = 1; i < decoded.size(); ++i)
        if (decoded[i].fileRate != decoded[0].fileRate)
            return "The stems of one render must share a sample rate: " + source.files[0].file.getFileName().toStdString() + " is at "
                 + std::to_string ((int) decoded[0].fileRate) + " Hz, " + source.files[i].file.getFileName().toStdString() + " at "
                 + std::to_string ((int) decoded[i].fileRate) + " Hz";

    auto render = std::make_shared<Render>();
    render->serial = serial;
    render->sampleRate = hostRate > 0 ? hostRate : decoded[0].fileRate;
    render->bpm = source.bpm;
    render->firstBeat = source.firstBeat;
    for (size_t i = 0; i < decoded.size(); ++i)
    {
        const auto stem = (size_t) source.files[i].stem;
        if (render->slot[stem] >= 0)
            return "stems.load names " + std::string (stemName (source.files[i].stem)) + " twice";
        render->slot[stem] = (int) render->audio.size();
        render->length = std::max (render->length, (std::int64_t) decoded[i].audio.getNumSamples());
        render->audio.push_back (std::move (decoded[i].audio));
    }
    return std::shared_ptr<const Render> (std::move (render));
}

} // namespace st
