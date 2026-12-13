#pragma once

// stems.load's work, on a background thread: every file of a render decoded and resampled to the
// host's rate, as one Render for StemPlayer's Handoff.

#include "StemPlayer.h"

#include <functional>
#include <memory>
#include <string>
#include <variant>
#include <vector>

namespace st
{

struct StemSource
{
    StemId stem = StemId::vocals;
    juce::File file;
};

/** A render as stems.load names it. */
struct RenderSource
{
    double bpm = 120;
    double firstBeat = 0;
    std::vector<StemSource> files;
};

/** The render for StemPlayer, at `hostRate` (as the files are when it is 0), or the sentence that
    says why it could not be read. Every file must be audio at the same rate. Background thread;
    stems decode in parallel. `cancelled` is asked between stems. */
std::variant<std::shared_ptr<const Render>, std::string> loadRender (const RenderSource& source, int serial, double hostRate,
                                                                     const std::function<bool()>& cancelled = {});

} // namespace st
