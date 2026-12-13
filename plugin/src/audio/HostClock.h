#pragma once

// Where the host plays, sample by sample, inside an audio block: what StemPlayer locks to.
// Audio thread: no allocation, no locks.

#include <limits>

namespace st
{

/** The host's transport over one audio block, as processBlock read it from the playhead. */
struct HostBlock
{
    /** The host has a playhead that says its ppq and tempo. False in the Standalone, where
        StemPlayer runs on its own clock. */
    bool hasHost = false;
    /** At the block's first sample, in quarter notes. */
    double ppq = 0;
    double bpm = 120;
    double sampleRate = 44100;
    int sigNumerator = 4, sigDenominator = 4;
    bool playing = false;
    /** The host loops [loopStart, loopEnd): a block that reaches loopEnd goes on at loopStart. */
    bool looping = false;
    double loopStart = 0, loopEnd = 0;
    /** The ppq where the playhead's bar started, when the host says it; below 0: it did not. */
    double barStartPpq = -1;
    /** For a host that never says it plays (Live as AU): the ppq it started from, a block before
        this one, on the block it is first seen playing; NaN on every other. */
    double startedAtPpq = std::numeric_limits<double>::quiet_NaN();

    double beatsPerBar() const noexcept { return sigNumerator > 0 && sigDenominator > 0 ? sigNumerator * 4.0 / sigDenominator : 4.0; }
    double beatsPerSample() const noexcept { return bpm / (60.0 * sampleRate); }

    /** The block's first sample is before the loop's end, so a block that reaches it wraps. */
    bool wrapsInside() const noexcept { return looping && loopEnd > loopStart && ppq < loopEnd; }

    /** The beat the host plays at sample i of the block. A loop that ends inside the block wraps
        there, for hosts that do not split their blocks at the loop's end. */
    double beatAt (int i) const noexcept
    {
        const double beat = ppq + i * beatsPerSample();
        if (wrapsInside() && beat >= loopEnd)
            return loopStart + (beat - loopEnd);
        return beat;
    }
};

} // namespace st
