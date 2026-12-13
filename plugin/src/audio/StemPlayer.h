#pragma once

// StemPlayer plays one render (every stem of a song at one tempo, already in the target key),
// locked to the host's beat, sample for sample (docs/design.md § In-plugin playback):
//
//   - a start is armed and sounds at the next now / beat / bar boundary of the clock that runs
//     (Launch.h, shared/golden/launch.json), on the exact sample, mid-block too;
//   - from there the song beat heard at clock beat h is fromBeat + (h - launchBeat), wrapped inside
//     the song loop, so it follows the host's own loop and jumps;
//   - at the render's tempo a stem is read sample for sample; at any other tempo (a new render on
//     its way) it is read at hostBpm / renderBpm speed with cubic interpolation, so the song beat
//     never leaves the host's;
//   - with the host stopped it runs on a clock of its own at the host's last tempo; when the host
//     starts, the start re-arms on the host's next bar;
//   - FOLLOW LIVE (stems.follow) lets the host's transport drive it instead: on the host's first
//     playing sample, at ppq p in the bar that starts at b, song beat fromBeat + (p - b) sounds at
//     once, whatever played or waited before, and from then on host beat h plays fromBeat + (h - b)
//     wherever the host goes, before p too (Live's loop brace or a jump back plays the earlier
//     bars; only Live's pre-roll, below ppq 0, stays silent); when the host stops, it stops (5 ms).
//     A host says its transport once a block, so an edge is the first sample of the block that says
//     it, which is the exact sample whenever the host splits its blocks there. A host that never
//     says it plays (Live as AU) is seen a block late: the start then sounds a block late, in phase
//     with the host, from where it started;
//   - every change of what plays crossfades: 5 ms for a jump, a stop or a start mid-beat, 10 ms for
//     a new render, which takes over at the same song beat. A start on a whole beat keeps its attack.
//
// The audio thread reads atomics only: no locks, no allocation. Renders arrive through a Handoff
// and go back through it, to be freed on the message thread.

#include "Handoff.h"
#include "HostClock.h"
#include "Launch.h"
#include "LevelMeter.h"
#include "Stems.h"

#include <juce_audio_basics/juce_audio_basics.h>

#include <array>
#include <atomic>
#include <cstdint>
#include <cstring>
#include <limits>
#include <optional>
#include <type_traits>
#include <vector>

namespace st
{

/** One render as the player plays it: each stem's two channels at `sampleRate`, file sample 0 at
    song beat `firstBeat`. Never changed once handed over. A render with no stems is silence (what
    stems.unload hands over). */
struct Render
{
    /** Which load it is (counts the processor's loads); 0: none. */
    int serial = 0;
    double sampleRate = 0;
    double bpm = 120;
    double firstBeat = 0;
    /** Index into `audio` of each StemId, -1 when the render has none. */
    std::array<int, kStemCount> slot { -1, -1, -1, -1, -1, -1 };
    std::vector<juce::AudioBuffer<float>> audio;
    /** The longest stem, in samples. */
    std::int64_t length = 0;

    bool playable() const noexcept { return length > 0 && sampleRate > 0 && bpm > 0; }
    double samplesPerBeat() const noexcept { return sampleRate * 60.0 / bpm; }
    double endBeat() const noexcept { return firstBeat + (double) length / samplesPerBeat(); }
};

/** A value the message thread writes whole and the audio thread reads whole, never torn: a seqlock
    over atomic words. One writer. A read takes only the newest value, and every write is new. */
template <typename T>
class Mailbox
{
public:
    static_assert (std::is_trivially_copyable_v<T>);

    /** Message thread. */
    void write (const T& value) noexcept
    {
        std::array<std::uint64_t, kWords> words {};
        std::memcpy (words.data(), &value, sizeof (T));
        const auto s = seq.load (std::memory_order_relaxed);
        seq.store (s + 1, std::memory_order_relaxed);   // odd: a write under way
        std::atomic_thread_fence (std::memory_order_release);
        for (size_t i = 0; i < kWords; ++i)
            data[i].store (words[i], std::memory_order_relaxed);
        seq.store (s + 2, std::memory_order_release);
    }

    /** The newest value, when one was written since `seen` and it reads whole (else the next
        block tries again). Audio thread, wait-free. */
    bool read (T& out, std::uint32_t& seen) const noexcept
    {
        const auto s1 = seq.load (std::memory_order_acquire);
        if (s1 == seen || (s1 & 1u) != 0)
            return false;
        std::array<std::uint64_t, kWords> words {};
        for (size_t i = 0; i < kWords; ++i)
            words[i] = data[i].load (std::memory_order_relaxed);
        std::atomic_thread_fence (std::memory_order_acquire);
        if (seq.load (std::memory_order_relaxed) != s1)
            return false;
        std::memcpy (&out, words.data(), sizeof (T));
        seen = s1;
        return true;
    }

    /** How many writes, twice over: what a reader's `seen` reaches once it took the newest. */
    std::uint32_t version() const noexcept { return seq.load (std::memory_order_acquire); }

private:
    static constexpr size_t kWords = (sizeof (T) + 7) / 8;
    std::atomic<std::uint32_t> seq { 0 };
    std::array<std::atomic<std::uint64_t>, kWords> data {};
};

/** stems.play and stems.stop, as the audio thread takes them. */
struct PlayRequest
{
    bool play = false;
    LaunchQuantize launch = LaunchQuantize::bar;
    double fromBeat = 0;
};

/** stems.loop. */
struct LoopRequest
{
    bool on = false;
    double startBeat = 0, endBeat = 0;
};

/** stems.follow: on, from this song beat, or off. */
struct FollowRequest
{
    bool on = false;
    double fromBeat = 0;
};

enum class PlayStatus : int { stopped = 0, armed = 1, playing = 2 };

/** What the message thread asks the player. */
struct PlayerControls
{
    Mailbox<PlayRequest> transport;
    Mailbox<LoopRequest> loop;
    Mailbox<FollowRequest> follow;
    /** Each stem's gain, linear, with mute and solo applied: the player ramps to it over 10 ms. */
    std::array<std::atomic<float>, kStemCount> gain { 1.0f, 1.0f, 1.0f, 1.0f, 1.0f, 1.0f };
    /** The player's own clock's tempo before any host has said one (the Standalone): the render's. */
    std::atomic<double> fallbackBpm { 120 };
};

/** What the player tells the message thread, once a block. Relaxed atomics: each stands alone. */
struct PlayerReport
{
    std::atomic<int> status { (int) PlayStatus::stopped };
    /** The PlayerControls::transport version the player took last, stored after `status` (release). */
    std::atomic<std::uint32_t> transportSeen { 0 };
    /** The render it holds (Render::serial). */
    std::atomic<int> serial { 0 };
    /** The song beat it plays at the block's last sample, NaN when it plays nothing of the render. */
    std::atomic<double> songBeat { std::numeric_limits<double>::quiet_NaN() };
    /** The clock's tempo over the render's. */
    std::atomic<double> speed { 1 };
    /** The clock that runs, at the block's first sample: the host's, or the player's own. */
    std::atomic<double> ppq { 0 }, bpm { 0 }, barStartPpq { 0 };
    std::atomic<bool> playing { false }, internal { false };
    /** What each stem added to the output, after its gain. */
    std::array<LevelMeter, kStemCount> levels;
};

class StemPlayer
{
public:
    /** Message thread, before the first block and whenever the rate changes. */
    void prepare (double sampleRate);

    /** Writes (does not add) n samples into left and right. Audio thread, no allocation. */
    void render (float* left, float* right, int n, const HostBlock& host) noexcept;

    Handoff<Render> handoff;
    PlayerControls controls;
    PlayerReport report;

    /** Crossfade lengths at the rate prepare() was given. */
    int jumpFadeSamples() const noexcept { return jumpFade; }
    int swapFadeSamples() const noexcept { return swapFade; }

private:
    /** The place that plays. */
    struct Head
    {
        const Render* render = nullptr;
        /** Added to the render position so a start lands on its file's sample (align()). */
        double phi = 0;
        /** Where it read last, where it should have (x less the slew), and its step there, in
            render samples; valid while `sounded`. */
        double x = 0, target = 0, step = 1;
        bool sounded = false;
        /** Render samples it reads ahead of (or behind) where it should, after a host's small
            miss: it goes back to 0 slowly. While it is not 0 the head reads between samples. */
        double slew = 0;
        float gate = 0, gateStep = 0;
        int gateLeft = 0;
    };

    /** A place that stopped playing, heard on as it fades out: `left` samples to go (0: a free slot). */
    struct Fade
    {
        const Render* render = nullptr;
        double x = 0, step = 1;
        float weight = 0, weightStep = 0;
        int left = 0;
    };

    /** A start that sounds: from clock beat launchAt the song plays from fromBeat. alignMusical is
        the song beat of the last moment the stems realigned to (the start itself, the loop's start
        at a wrap, the host's target at a jump) and alignSong the song beat heard on that sample. */
    struct Anchor
    {
        double launchAt = 0, fromBeat = 0;
        double alignMusical = 0, alignSong = 0;
        bool reached = false;   // the clock is at or past launchAt
        long wraps = 0;         // the song loop's wraps since the start
        /** A FOLLOW LIVE start: the host's beats before launchAt play too (fromBeat + (h - launchAt)
            for any h), as if the song lay on its timeline; only Live's pre-roll, below ppq 0, is silent. */
        bool follows = false;
    };

    struct Pending
    {
        double launchAt = 0, fromBeat = 0;
        LaunchQuantize launch = LaunchQuantize::bar;
    };

    /** One head's read at one sample, shared by every stem. */
    struct Read
    {
        const Render* render = nullptr;
        float weight = 0;
        bool exact = false;   // sample for sample
        std::int64_t index = 0;
        float frac = 0;
    };

    static constexpr int kFades = 4;

    /** One render sample per host sample: read sample for sample. */
    static bool exactStep (double step) noexcept;
    /** Sample for sample (`exact`, x on a whole sample) or between samples, cubic. */
    static Read readAt (const Render* r, double x, bool exact, float weight) noexcept;
    static void sample (const Read& read, int slot, float& l, float& r) noexcept;

    void takeRender() noexcept;
    void takeRequests (double h0, double bpb) noexcept;
    /** FOLLOW LIVE: the host started, so the stems start at once from its first playing sample. */
    void startFollowing (const HostBlock& host, double bpb) noexcept;
    void stopNow() noexcept;
    /** The head stops sounding: what it played fades out over `samples`. */
    void silenceHead (int samples) noexcept;
    void pushFade (const Render* r, double x, double step, float weight, int samples) noexcept;
    bool holds (const Render* r) const noexcept;
    void release (const Render* r) noexcept;
    void align (double musical, double song) noexcept;
    double phiFor (const Render* r) const noexcept;
    /** The anchor sounds at this clock beat: from its launch on, or for a FOLLOW LIVE start from ppq 0 on. */
    bool soundsAt (double clockBeat) const noexcept;
    std::optional<double> songAt (double clockBeat) const noexcept;
    double internalBpm() const noexcept;

    Head head;
    std::array<Fade, kFades> fades {};
    std::optional<Anchor> anchor;
    std::optional<Pending> pending;
    std::optional<LoopRegion> loop;
    /** How the head enters when it next starts sounding, in samples; -1: by the rule (render()). */
    int rampIn = -1;
    /** The head realigned on this sample. */
    bool alignedNow = false;
    /** One clock sample, in beats: how far a musical point can be behind the song when it aligns. */
    double alignTolerance = 0;

    /** The clock that runs is the player's own (the host is stopped or absent). */
    bool internal = true;
    /** The player's own clock moves: something plays or waits on it. */
    bool internalRunning = false;
    double internalPpq = 0;
    double lastHostBpm = 0;
    /** The clock's beat at the last sample, and its step, for a host jump. */
    double lastBeat = 0, lastStep = 0;
    bool haveLast = false;
    double lastFrom = 0;

    /** FOLLOW LIVE is on: the host's play and stop drive the player, from song beat followFrom. */
    bool following = false;
    double followFrom = 0;

    double rate = 44100;
    int jumpFade = 220, swapFade = 441, gainRamp = 441;
    std::uint32_t transportSeen = 0, loopSeen = 0, followSeen = 0;

    std::array<float, kStemCount> gainNow { 1.0f, 1.0f, 1.0f, 1.0f, 1.0f, 1.0f };
    std::array<float, kStemCount> gainTarget { 1.0f, 1.0f, 1.0f, 1.0f, 1.0f, 1.0f };
    std::array<float, kStemCount> gainStep {};
    std::array<int, kStemCount> gainLeft {};
};

} // namespace st
