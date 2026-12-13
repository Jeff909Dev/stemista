#include "StemPlayer.h"

#include <algorithm>
#include <cmath>

namespace st
{

namespace
{
    /** A step this close to one render sample per host sample reads sample for sample. */
    constexpr double kExactStep = 1e-9;

    /** A host beat this far from where the last block led is a jump (a seek, a loop wrap). Less is
        the host's own rounding, or a tempo ramp inside a block, which the host integrates and the
        player takes as constant. */
    constexpr double kJumpBeats = 1e-3;

    /** A head that lands this many render samples (or fewer) from where it was going, with no jump
        of the host's, carries on and catches up kSlewRate samples a sample (0.1 %, 1.7 cents);
        farther, it crossfades. */
    constexpr double kSlewLimit = 16, kSlewRate = 1e-3;

    bool wholeBeat (double beat) noexcept
    {
        return std::abs (beat - std::round (beat)) < launch::kSlack;
    }

    /** 4-point, 3rd-order Hermite between y0 (t = 0) and y1 (t = 1). Exact for straight lines. */
    float hermite (float ym1, float y0, float y1, float y2, float t) noexcept
    {
        const float c1 = 0.5f * (y1 - ym1);
        const float c2 = ym1 - 2.5f * y0 + 2.0f * y1 - 0.5f * y2;
        const float c3 = 0.5f * (y2 - ym1) + 1.5f * (y0 - y1);
        return ((c3 * t + c2) * t + c1) * t + y0;
    }
}

void StemPlayer::prepare (double sampleRate)
{
    rate = sampleRate > 0 ? sampleRate : 44100;
    jumpFade = std::max (1, (int) std::lround (0.005 * rate));
    swapFade = std::max (1, (int) std::lround (0.010 * rate));
    gainRamp = swapFade;
    haveLast = false;
}

bool StemPlayer::exactStep (double step) noexcept
{
    return std::abs (step - 1.0) < kExactStep;
}

StemPlayer::Read StemPlayer::readAt (const Render* r, double x, bool exact, float weight) noexcept
{
    Read read;
    read.render = r;
    read.weight = weight;
    if (exact)
    {
        read.exact = true;
        read.index = (std::int64_t) std::llround (x);
    }
    else
    {
        const double whole = std::floor (x);
        read.index = (std::int64_t) whole;
        read.frac = (float) (x - whole);
    }
    return read;
}

void StemPlayer::sample (const Read& read, int slot, float& l, float& r) noexcept
{
    const auto& audio = read.render->audio[(size_t) slot];
    const std::int64_t length = audio.getNumSamples();
    const float* a = audio.getReadPointer (0);
    const float* b = audio.getReadPointer (audio.getNumChannels() > 1 ? 1 : 0);
    const std::int64_t j = read.index;
    if (read.exact)
    {
        if (j >= 0 && j < length)
        {
            l += a[j] * read.weight;
            r += b[j] * read.weight;
        }
        return;
    }
    if (j + 2 < 0 || j - 1 >= length)
        return;
    const auto at = [length] (const float* p, std::int64_t k) noexcept { return k >= 0 && k < length ? p[k] : 0.0f; };
    l += read.weight * hermite (at (a, j - 1), at (a, j), at (a, j + 1), at (a, j + 2), read.frac);
    r += read.weight * hermite (at (b, j - 1), at (b, j), at (b, j + 1), at (b, j + 2), read.frac);
}

bool StemPlayer::holds (const Render* r) const noexcept
{
    if (r == head.render)
        return true;
    for (const auto& f : fades)
        if (f.left > 0 && f.render == r)
            return true;
    return false;
}

void StemPlayer::release (const Render* r) noexcept
{
    if (r != nullptr && ! holds (r))
        handoff.retire (r);
}

void StemPlayer::pushFade (const Render* r, double x, double step, float weight, int samples) noexcept
{
    if (r == nullptr || weight <= 0.0f || samples <= 0)
        return;
    for (auto& f : fades)
        if (f.left == 0)
        {
            f = Fade { r, x, step, weight, weight / (float) samples, samples };
            return;
        }
    // Every slot is fading: this place is cut.
}

void StemPlayer::silenceHead (int samples) noexcept
{
    if (head.sounded)
        pushFade (head.render, head.x, head.step, head.gate, samples);
    head.sounded = false;
    head.gate = 0;
    head.gateLeft = 0;
    head.slew = 0;
}

void StemPlayer::stopNow() noexcept
{
    silenceHead (jumpFade);
    anchor.reset();
    pending.reset();
    rampIn = -1;
    if (internal)
        internalRunning = false;
}

double StemPlayer::phiFor (const Render* r) const noexcept
{
    if (r == nullptr || ! r->playable() || ! anchor)
        return 0;
    const double spb = r->samplesPerBeat();
    return std::round ((anchor->alignMusical - r->firstBeat) * spb) - (anchor->alignSong - r->firstBeat) * spb;
}

void StemPlayer::align (double musical, double song) noexcept
{
    if (! anchor)
        return;
    // A musical point more than a clock sample away from where the song is (a jump into a loop
    // from outside it) aligns to the nearest sample instead.
    if (! (song - musical >= -launch::kSlack && song - musical <= alignTolerance + launch::kSlack))
        musical = song;
    anchor->alignMusical = musical;
    anchor->alignSong = song;
    head.phi = phiFor (head.render);
    alignedNow = true;
}

bool StemPlayer::soundsAt (double clockBeat) const noexcept
{
    return anchor.has_value() && clockBeat >= (anchor->follows ? 0.0 : anchor->launchAt) - launch::kSlack;
}

std::optional<double> StemPlayer::songAt (double clockBeat) const noexcept
{
    if (! anchor)
        return std::nullopt;
    if (anchor->follows)
    {
        // fromBeat is the song beat at launchAt, so launchAt stands for the bar start: the same line.
        if (! soundsAt (clockBeat))
            return std::nullopt;
        return launch::followPosition (clockBeat, anchor->launchAt, anchor->fromBeat, loop);
    }
    return launch::position (clockBeat, anchor->launchAt, anchor->fromBeat, loop);
}

double StemPlayer::internalBpm() const noexcept
{
    if (lastHostBpm > 0)
        return lastHostBpm;
    const double fallback = controls.fallbackBpm.load (std::memory_order_relaxed);
    return fallback > 0 ? fallback : 120.0;
}

void StemPlayer::takeRender() noexcept
{
    // Only with room in the retire ring for every render the head and the fades can hold.
    if (handoff.room() <= kFades + 2)
        return;
    const auto* next = handoff.take();
    if (next == nullptr)
        return;
    const auto* was = head.render;
    if (head.sounded)
    {
        // At the same song beat: the render that played fades out as this one comes in.
        pushFade (was, head.x, head.step, head.gate, swapFade);
        head.sounded = false;
        head.gate = 0;
        head.gateLeft = 0;
        head.slew = 0;
        rampIn = swapFade;
    }
    head.render = next;
    head.phi = phiFor (next);
    if (! next->playable())
        rampIn = -1;   // silence: the next render to sound enters by the rule
    release (was);
    report.serial.store (next->serial, std::memory_order_relaxed);
}

void StemPlayer::takeRequests (double h0, double bpb) noexcept
{
    LoopRequest asked;
    if (controls.loop.read (asked, loopSeen))
    {
        std::optional<LoopRegion> next;
        if (asked.on && asked.endBeat > asked.startBeat)
            next = LoopRegion { asked.startBeat, asked.endBeat };
        // Playback goes on from the song beat it is at, so a loop turned off mid-way never jumps;
        // a position past the end of a loop that came wraps at once. The launch beat stays, so a
        // host beat before this one (Live's loop going back) still plays.
        if (anchor && anchor->reached)
            if (const auto s = songAt (h0))
            {
                anchor->fromBeat = *s - (h0 - anchor->launchAt);
                anchor->wraps = 0;
            }
        loop = next;
    }

    PlayRequest asked2;
    if (controls.transport.read (asked2, transportSeen))
    {
        if (! asked2.play)
        {
            stopNow();
            return;
        }
        lastFrom = asked2.fromBeat;
        double now = h0;
        if (internal && ! internalRunning)
        {
            // Nothing plays on the player's own clock: it starts, on a bar line, so the start sounds at once.
            internalPpq = 0;
            internalRunning = true;
            now = 0;
        }
        pending = Pending { launch::launchBeat (now, asked2.launch, bpb), asked2.fromBeat, asked2.launch };
    }
}

void StemPlayer::startFollowing (const HostBlock& host, double bpb) noexcept
{
    // Whatever played or was armed (the player's own clock's audition too) fades out in 5 ms.
    silenceHead (jumpFade);
    pending.reset();
    rampIn = -1;
    // The host's first playing sample is this block's first; a host that said it plays a block late
    // (HostBlock::startedAtPpq) started where the block before began.
    double p = std::isfinite (host.startedAtPpq) ? host.startedAtPpq : host.ppq;
    double bar = launch::barStart (p, host.barStartPpq, bpb);
    if (p < 0)
    {
        // Live's pre-roll: as a launch, the stems start at ppq 0, on its bar.
        p = 0;
        bar = 0;
    }
    // A launch at p itself: the first sample that reaches it aligns the file's beat sample to the
    // host's, as any start does, and keeps its attack on a whole beat.
    const double from = launch::followFrom (p, bar, followFrom);
    anchor = Anchor { p, from, from, from, false, 0, true };
    // Should FOLLOW LIVE go off while this plays, the host's next start re-arms from the start mark.
    lastFrom = followFrom;
}

void StemPlayer::render (float* left, float* right, int n, const HostBlock& host) noexcept
{
    std::fill (left, left + n, 0.0f);
    std::fill (right, right + n, 0.0f);

    takeRender();

    const bool hostRuns = host.hasHost && host.bpm > 0 && host.playing;
    if (host.hasHost && host.bpm > 0)
        lastHostBpm = host.bpm;
    const double bpb = host.beatsPerBar();

    // FOLLOW LIVE before the host's edges: a host start in this block follows it.
    FollowRequest follow;
    if (controls.follow.read (follow, followSeen))
    {
        // Only the host's next start or stop acts on it: the stems never jump for it.
        following = follow.on;
        followFrom = follow.fromBeat;
    }

    if (hostRuns && internal)
    {
        // The host started. Following it, the stems start at once; else what plays or waits on the
        // player's own clock re-arms on the host's next bar.
        internal = false;
        internalRunning = false;
        if (following)
        {
            startFollowing (host, bpb);
        }
        else if (anchor || pending)
        {
            silenceHead (jumpFade);
            anchor.reset();
            rampIn = -1;
            // A host that said it plays a block late (HostBlock::startedAtPpq) started a block ago.
            const double started = std::isfinite (host.startedAtPpq) ? host.startedAtPpq : host.ppq;
            pending = Pending { launch::launchBeat (started, LaunchQuantize::bar, bpb), lastFrom, LaunchQuantize::bar };
        }
        haveLast = false;
    }
    else if (! hostRuns && ! internal)
    {
        // The host stopped. Following it, the stems stop (5 ms); else the player's own clock goes on
        // from the host's beat, at its tempo.
        internal = true;
        internalRunning = anchor.has_value() || pending.has_value();
        internalPpq = haveLast ? lastBeat + lastStep : host.ppq;
        haveLast = false;
        if (following)
            stopNow();
    }

    const double clockBpm = hostRuns ? host.bpm : internalBpm();
    const double bps = clockBpm / (60.0 * rate);
    alignTolerance = bps;

    takeRequests (internal ? internalPpq : host.beatAt (0), bpb);

    const double clockStart = internal ? internalPpq : host.ppq;
    const bool clockMoves = ! internal || internalRunning;

    for (int s = 0; s < kStemCount; ++s)
    {
        const float target = controls.gain[(size_t) s].load (std::memory_order_relaxed);
        if (target != gainTarget[(size_t) s])
        {
            gainTarget[(size_t) s] = target;
            gainLeft[(size_t) s] = gainRamp;
            gainStep[(size_t) s] = (target - gainNow[(size_t) s]) / (float) gainRamp;
        }
    }

    std::array<float, kStemCount> peak {}, squares {};
    double songNow = std::numeric_limits<double>::quiet_NaN();

    for (int i = 0; i < n; ++i)
    {
        alignedNow = false;
        const double h = internal ? internalPpq + i * bps : host.beatAt (i);

        // A host jump: a seek, or its loop wrapping (inside this block, or between two). At a loop
        // wrap the host went to loopStart, a hair before this sample.
        bool hostJump = false;
        double target = h;
        if (! internal && haveLast && std::abs (h - (lastBeat + lastStep)) > std::max (kJumpBeats, std::max (bps, lastStep)))
        {
            hostJump = true;
            const bool wrappedHere = host.wrapsInside() && i > 0 && host.ppq + i * bps >= host.loopEnd;
            const bool wrappedBefore = i == 0 && host.looping && lastBeat + lastStep >= host.loopEnd - launch::kSlack
                                    && h - host.loopStart >= -launch::kSlack && h - host.loopStart <= bps + launch::kSlack;
            if (wrappedHere || wrappedBefore)
                target = host.loopStart;
        }
        lastBeat = h;
        lastStep = bps;
        haveLast = true;

        if (clockMoves && pending)
        {
            // A jump moves the boundary an armed start waits for: the next one from where the host went.
            if (hostJump)
                pending->launchAt = launch::launchBeat (target, pending->launch, bpb);
            if (h >= pending->launchAt - launch::kSlack)
            {
                anchor = Anchor { pending->launchAt, pending->fromBeat, pending->fromBeat, pending->fromBeat, false, 0 };
                pending.reset();
            }
        }

        std::optional<double> song;
        if (clockMoves && anchor)
        {
            if (soundsAt (h))
            {
                const double raw = anchor->fromBeat + (h - anchor->launchAt);
                long wraps = 0;
                const double beat = loop ? launch::wrap (raw, *loop, wraps) : raw;
                song = beat;
                if (! anchor->reached)
                {
                    long unused = 0;
                    align (loop ? launch::wrap (anchor->fromBeat, *loop, unused) : anchor->fromBeat, beat);
                }
                else if (hostJump)
                {
                    const auto musical = songAt (target);
                    align (musical ? *musical : beat, beat);
                }
                else if (wraps != anchor->wraps)
                {
                    align (loop ? loop->startBeat : beat, beat);
                }
                anchor->reached = true;
                anchor->wraps = wraps;
            }
            else
            {
                anchor->reached = false;
            }
        }

        // The head: where in its render this sample plays, and how it enters or leaves.
        const Render* r = head.render;
        const bool sound = song.has_value() && r != nullptr && r->playable();
        double x = 0, step = 1;
        if (sound)
        {
            const double spb = r->samplesPerBeat();
            step = bps * spb;
            x = (*song - r->firstBeat) * spb + head.phi;
        }
        if (sound && head.sounded)
        {
            // How far the place it should play moved from where it was going, at the speed it
            // played the last sample (the slew's own catching up is not a miss).
            const double miss = x - (head.target + head.step);
            if (std::abs (miss) > (alignedNow ? 1.0 : kSlewLimit))
            {
                // A jump: the place it played fades out as this one comes in.
                pushFade (r, head.x, head.step, head.gate, jumpFade);
                head.gate = 0;
                head.gateStep = 1.0f / (float) jumpFade;
                head.gateLeft = jumpFade;
                head.slew = 0;
            }
            else if (alignedNow)
                head.slew = 0;          // realigned on the file's sample: a skip of a sample at most
            else
                head.slew -= miss;      // a hair off: it carries on, and catches up below
        }
        else if (sound)
        {
            // From silence: a start on a whole beat keeps its attack, any other enters over 5 ms.
            const int ramp = rampIn >= 0 ? rampIn : (alignedNow && wholeBeat (anchor->alignMusical) ? 0 : jumpFade);
            head.gate = ramp == 0 ? 1.0f : 0.0f;
            head.gateStep = ramp == 0 ? 0.0f : 1.0f / (float) ramp;
            head.gateLeft = ramp;
            head.slew = 0;
        }
        else if (head.sounded)
        {
            silenceHead (jumpFade);
        }
        rampIn = -1;   // a swap's 10 ms is for the sample right after it, or none
        head.sounded = sound;
        if (sound)
        {
            head.target = x;
            x += head.slew;
            head.x = x;
            head.step = step;
        }
        songNow = sound && x >= 0 && x < (double) r->length ? *song : std::numeric_limits<double>::quiet_NaN();

        // Every head's read of this sample, shared by the stems.
        std::array<Read, 1 + kFades> reads {};
        int count = 0;
        if (sound)
            reads[(size_t) count++] = readAt (r, x, exactStep (step) && head.slew == 0, head.gate);
        for (auto& f : fades)
            if (f.left > 0)
            {
                f.x += f.step;
                if (f.render->playable())
                    reads[(size_t) count++] = readAt (f.render, f.x, exactStep (f.step), f.weight);
            }

        float outL = 0, outR = 0;
        for (int s = 0; s < kStemCount; ++s)
        {
            float l = 0, rr = 0;
            for (int k = 0; k < count; ++k)
                if (const int slot = reads[(size_t) k].render->slot[(size_t) s]; slot >= 0)
                    sample (reads[(size_t) k], slot, l, rr);
            auto& g = gainNow[(size_t) s];
            if (gainLeft[(size_t) s] > 0)
            {
                g += gainStep[(size_t) s];
                if (--gainLeft[(size_t) s] == 0)
                    g = gainTarget[(size_t) s];
            }
            l *= g;
            rr *= g;
            outL += l;
            outR += rr;
            peak[(size_t) s] = std::max ({ peak[(size_t) s], std::abs (l), std::abs (rr) });
            squares[(size_t) s] += l * l + rr * rr;
        }
        left[i] = outL;
        right[i] = outR;

        // After this sample's reads: the slew catches up, the gates move on, and a fade that ended
        // hands its render back.
        head.slew -= std::clamp (head.slew, -kSlewRate, kSlewRate);
        if (head.gateLeft > 0)
        {
            head.gate += head.gateStep;
            if (--head.gateLeft == 0)
                head.gate = 1.0f;
        }
        for (auto& f : fades)
            if (f.left > 0)
            {
                f.weight -= f.weightStep;
                if (--f.left == 0)
                {
                    const auto* done = f.render;
                    f = Fade {};
                    release (done);
                }
            }
    }

    if (internal && internalRunning)
        internalPpq += n * bps;

    // On its own clock, a song that ran past its render's end stops there: no host brings it back.
    if (internal && anchor && anchor->reached && ! loop && head.render != nullptr && head.render->playable())
        if (const auto s = songAt (internalPpq); s && *s >= head.render->endBeat())
            stopNow();

    for (int s = 0; s < kStemCount; ++s)
        report.levels[(size_t) s].add (peak[(size_t) s], squares[(size_t) s], 2 * n);
    report.status.store ((int) (pending ? PlayStatus::armed : anchor ? PlayStatus::playing : PlayStatus::stopped), std::memory_order_relaxed);
    // After the status: a reader that sees this request taken sees the status it led to.
    report.transportSeen.store (transportSeen, std::memory_order_release);
    report.songBeat.store (anchor ? songNow : std::numeric_limits<double>::quiet_NaN(), std::memory_order_relaxed);
    report.speed.store (head.render != nullptr && head.render->playable() ? clockBpm / head.render->bpm : 1.0, std::memory_order_relaxed);

    // The clock the UI shows: the player's own while it runs (or with no host at all), else the host's.
    const bool ownClock = internal && (internalRunning || ! host.hasHost);
    const double shownPpq = ownClock ? clockStart : host.ppq;
    report.ppq.store (shownPpq, std::memory_order_relaxed);
    report.bpm.store (ownClock || host.bpm <= 0 ? internalBpm() : host.bpm, std::memory_order_relaxed);
    report.barStartPpq.store (! ownClock && host.barStartPpq >= 0 ? host.barStartPpq : std::floor (shownPpq / bpb + 1e-9) * bpb,
                              std::memory_order_relaxed);
    report.playing.store (ownClock ? internalRunning : hostRuns, std::memory_order_relaxed);
    report.internal.store (ownClock, std::memory_order_relaxed);
}

} // namespace st
