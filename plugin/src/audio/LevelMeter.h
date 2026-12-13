#pragma once

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <cstring>

namespace st
{

/** How loud one stem plays, from the audio thread to the editor's 30 Hz tick on the message
    thread (TransportTick.levels, shared/contract.ts): the peak and the energy of what the stem
    added to the output since the last take(). Lock-free and allocation-free. The energy is one
    word, the sum and its count, so a take never splits a block's; the peak is an atomic of its own,
    and a block that straddles a take can leave its peak there and its energy in the next, one tick
    apart. */
class LevelMeter
{
public:
    /** Anything quieter is silence: the stem is left out of TransportTick.levels. */
    static constexpr double kFloorDb = -60.0;

    /** Audio thread, once a block: its largest |sample| of either side, and the sum of the squares
        of its `samples` samples (two a stereo frame). */
    void add (float peak, float squares, int samples) noexcept
    {
        float was = peakSince.load (std::memory_order_relaxed);
        while (peak > was && ! peakSince.compare_exchange_weak (was, peak, std::memory_order_relaxed))
        {
        }
        auto word = energy.load (std::memory_order_relaxed);
        for (;;)
        {
            const auto count = (std::uint32_t) (word >> 32);
            // Nobody took for hours (no editor open): start again from this block.
            const bool full = count + (std::uint64_t) samples > kMaxSamples;
            const auto next = pack ((full ? 0.0f : sumOf (word)) + squares, (full ? 0u : count) + (std::uint32_t) samples);
            if (energy.compare_exchange_weak (word, next, std::memory_order_relaxed))
                return;
        }
    }

    struct Taken
    {
        float peak = 0;
        double meanSquare = 0;
        std::uint32_t samples = 0;
    };

    /** Message thread: what was added since the last take (all zero when nothing was), and back to nothing. */
    Taken take() noexcept
    {
        const auto word = energy.exchange (0, std::memory_order_relaxed);
        Taken t;
        t.peak = peakSince.exchange (0.0f, std::memory_order_relaxed);
        t.samples = (std::uint32_t) (word >> 32);
        t.meanSquare = t.samples > 0 ? (double) sumOf (word) / t.samples : 0.0;
        return t;
    }

    /** What a Level carries: 20·log10 of an amplitude in dBFS, rounded half up to 0.1 dB, never
        under kFloorDb, where silence sits too. An RMS goes in as the square root of its mean square. */
    static double db (double amplitude) noexcept
    {
        if (! (amplitude > 0))
            return kFloorDb;
        return std::max (kFloorDb, std::floor (200.0 * std::log10 (amplitude) + 0.5) / 10.0);
    }

private:
    /** Some 6 hours of stereo at 48 kHz. */
    static constexpr std::uint64_t kMaxSamples = std::uint64_t (1) << 31;

    static float sumOf (std::uint64_t word) noexcept
    {
        const auto bits = (std::uint32_t) word;
        float sum;
        std::memcpy (&sum, &bits, sizeof sum);
        return sum;
    }

    static std::uint64_t pack (float sum, std::uint32_t count) noexcept
    {
        std::uint32_t bits;
        std::memcpy (&bits, &sum, sizeof bits);
        return ((std::uint64_t) count << 32) | bits;
    }

    std::atomic<float> peakSince { 0.0f };
    /** The sum of the squares (a float's bits, low word) and the samples it holds (high word). */
    std::atomic<std::uint64_t> energy { 0 };
};

} // namespace st
