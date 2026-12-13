#pragma once

// StemPlayer's launch, position and follow rules (docs/design.md § In-plugin playback), pinned by
// shared/golden/launch.json, which plugin/tests/GoldenTests.cpp runs against these functions and
// the UI's mock engine runs against its own. Audio thread: no allocation, no locks.

#include <cmath>
#include <optional>

namespace st
{

/** When an armed start sounds (LaunchQuantize of shared/contract.ts). */
enum class LaunchQuantize : int { now = 0, beat = 1, bar = 2 };

/** A song region playback wraps inside: [startBeat, endBeat), endBeat > startBeat. */
struct LoopRegion
{
    double startBeat = 0, endBeat = 0;
    double length() const noexcept { return endBeat - startBeat; }
    friend bool operator== (const LoopRegion&, const LoopRegion&) = default;
};

namespace launch
{
    /** A beat this close to a boundary counts as on it: the host's ppq is a double computed from
        its sample position, a hair off an exact multiple. */
    constexpr double kSlack = 1e-6;

    /** The host beat an armed start at host beat `ppq` sounds at: `ppq` itself for now, the next
        whole beat for beat, the next bar line (every beatsPerBar beats from ppq 0) for bar. A beat
        within kSlack of a boundary is on it, and a negative ppq (a host's pre-roll) launches at 0
        or later. */
    inline double launchBeat (double ppq, LaunchQuantize q, double beatsPerBar) noexcept
    {
        double at = ppq;
        if (q == LaunchQuantize::beat)
            at = std::ceil (ppq - kSlack);
        else if (q == LaunchQuantize::bar && beatsPerBar > 0)
            at = std::ceil ((ppq - kSlack) / beatsPerBar) * beatsPerBar;
        // ceil of a slightly negative number is -0: 0 either way.
        return at > 0 ? at : 0.0;
    }

    /** `beat` inside `loop`: a beat at or past its end (within kSlack) wraps to
        startBeat + ((beat - startBeat) mod length); `wraps` says how many lengths it went back. A
        beat before its end stays as it is, before its start too. */
    inline double wrap (double beat, const LoopRegion& loop, long& wraps) noexcept
    {
        wraps = 0;
        const double length = loop.length();
        if (! (length > 0) || beat < loop.endBeat - kSlack)
            return beat;
        const double d = beat - loop.startBeat;
        wraps = (long) std::floor ((d + kSlack) / length);
        const double inside = d - (double) wraps * length;
        return loop.startBeat + (inside > 0 ? inside : 0.0);
    }

    /** The song beat heard at host beat `hostBeat` after a start at host beat `launchAt` from song
        beat `fromBeat`: fromBeat + (hostBeat - launchAt), wrapped inside `loop`; nullopt before the
        launch. */
    inline std::optional<double> position (double hostBeat, double launchAt, double fromBeat, const std::optional<LoopRegion>& loop) noexcept
    {
        if (hostBeat < launchAt - kSlack)
            return std::nullopt;
        const double beat = fromBeat + (hostBeat - launchAt);
        long wraps = 0;
        return loop ? wrap (beat, *loop, wraps) : beat;
    }

    /** The bar line host beat `ppq` is in (a beat within kSlack of the next one is on it): `hostBar`,
        the host's own bar start for a beat at or after `ppq`, moved back whole bars when `ppq` is
        before it; when the host says none (below 0), every beatsPerBar beats from ppq 0. */
    inline double barStart (double ppq, double hostBar, double beatsPerBar) noexcept
    {
        const double bar = beatsPerBar > 0 ? beatsPerBar : 4.0;
        if (hostBar < 0)
            return std::floor ((ppq + kSlack) / bar) * bar;
        if (hostBar > ppq + kSlack)
            return hostBar - std::ceil ((hostBar - ppq - kSlack) / bar) * bar;
        return hostBar;
    }

    /** FOLLOW LIVE (stems.follow): on the host's first playing sample, at host beat `ppq` in the bar
        that starts at `barStartPpq`, the player launches at `ppq` itself from this song beat,
        fromBeat + (ppq - barStartPpq), so the bar's phase is the host's. */
    inline double followFrom (double ppq, double barStartPpq, double fromBeat) noexcept
    {
        return fromBeat + (ppq - barStartPpq);
    }

    /** FOLLOW LIVE after a start in the bar that starts at `barStartPpq`: host beat `hostBeat` plays
        fromBeat + (hostBeat - barStartPpq) wherever the host goes, before its start point too (the
        song lies on the host's timeline), wrapped inside `loop` as `position` wraps. */
    inline double followPosition (double hostBeat, double barStartPpq, double fromBeat, const std::optional<LoopRegion>& loop) noexcept
    {
        const double beat = fromBeat + (hostBeat - barStartPpq);
        long wraps = 0;
        return loop ? wrap (beat, *loop, wraps) : beat;
    }

    /** The song beat that start plays first, on the host's first playing sample at `ppq`. */
    inline double followBeat (double ppq, double barStartPpq, double fromBeat, const std::optional<LoopRegion>& loop) noexcept
    {
        return followPosition (ppq, barStartPpq, fromBeat, loop);
    }
}

} // namespace st
