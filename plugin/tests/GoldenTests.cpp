// shared/golden/launch.json: StemPlayer's launch and position rules, as cases of an input and the
// output the documented rule gives. ui/src/golden.test.ts runs the same file against the UI's mock
// engine, so a change on one side fails until the other side matches. Every case runs here through
// the plugin's own functions (src/audio/Launch.h), and a section or a field this file does not know
// fails, so a case added there is never skipped here.

#include "Test.h"

#include "../src/audio/Launch.h"
#include "../src/audio/StemPlayer.h"
#include "../src/bridge/Contract.h"

#include <juce_core/juce_core.h>

#include <set>

using namespace st;

namespace
{
    juce::File goldenFile() { return juce::File (STEMISTA_SOURCE_DIR).getChildFile ("../shared/golden/launch.json"); }

    std::string show (const juce::var& v) { return juce::JSON::toString (v, true).toStdString(); }
    bool isNumber (const juce::var& v) { return v.isInt() || v.isInt64() || v.isDouble(); }

    /** The names of `v`'s fields. */
    std::set<std::string> fieldsOf (const juce::var& v)
    {
        std::set<std::string> names;
        if (const auto* o = v.getDynamicObject())
            for (const auto& p : o->getProperties())
                names.insert (p.name.toString().toStdString());
        return names;
    }

    /** Fails unless `v` has exactly these fields. */
    void expectFields (const juce::var& v, const std::set<std::string>& want, const std::string& where)
    {
        if (fieldsOf (v) != want)
            sttest::fail (__FILE__, __LINE__, where + ": fields " + show (v) + " are not the ones this runner reads");
    }

    const juce::Array<juce::var>* section (const juce::var& fixture, const char* name)
    {
        const auto* cases = fixture[name].getArray();
        CHECK (cases != nullptr && ! cases->isEmpty());
        return cases;
    }
}

TEST_CASE ("golden: launch.json has only the sections this file runs")
{
    const auto fixture = juce::JSON::parse (goldenFile());
    CHECK (fixture.isObject());
    CHECK (fieldsOf (fixture) == (std::set<std::string> { "about", "launch", "position", "follow", "followPosition" }));
}

TEST_CASE ("golden: launch, every case: the host beat an armed start sounds at")
{
    const auto fixture = juce::JSON::parse (goldenFile());
    const auto* cases = section (fixture, "launch");
    if (cases == nullptr)
        return;
    int run = 0;
    for (const auto& c : *cases)
    {
        const auto& in = c["input"];
        const auto where = "launch " + show (in);
        expectFields (c, { "input", "output" }, where);
        expectFields (in, { "ppq", "launch", "beatsPerBar" }, where);
        const auto q = launchFromName (in["launch"].toString());
        CHECK (q.has_value() && isNumber (in["ppq"]) && isNumber (in["beatsPerBar"]) && isNumber (c["output"]));
        if (! q)
            continue;
        const double got = launch::launchBeat ((double) in["ppq"], *q, (double) in["beatsPerBar"]);
        if (std::abs (got - (double) c["output"]) > 1e-9)
            sttest::fail (__FILE__, __LINE__, where + ": got " + std::to_string (got) + ", expected " + show (c["output"]));
        ++run;
    }
    CHECK_EQ (run, cases->size());
}

TEST_CASE ("golden: position, every case: the song beat heard at a host beat, the loop wrapped, null before the launch")
{
    const auto fixture = juce::JSON::parse (goldenFile());
    const auto* cases = section (fixture, "position");
    if (cases == nullptr)
        return;
    int run = 0;
    for (const auto& c : *cases)
    {
        const auto& in = c["input"];
        const auto where = "position " + show (in);
        expectFields (c, { "input", "output" }, where);
        expectFields (in, { "hostBeat", "launchBeat", "fromBeat", "loop" }, where);
        std::optional<LoopRegion> loop;
        if (const auto& l = in["loop"]; l.isObject())
        {
            expectFields (l, { "startBeat", "endBeat" }, where);
            loop = LoopRegion { (double) l["startBeat"], (double) l["endBeat"] };
        }
        else
        {
            CHECK (l.isVoid());   // null
        }
        const auto got = launch::position ((double) in["hostBeat"], (double) in["launchBeat"], (double) in["fromBeat"], loop);
        const auto& want = c["output"];
        const bool same = want.isVoid() ? ! got.has_value() : (got.has_value() && isNumber (want) && std::abs (*got - (double) want) <= 1e-9);
        if (! same)
            sttest::fail (__FILE__, __LINE__, where + ": got " + (got ? std::to_string (*got) : std::string ("null")) + ", expected " + show (want));
        ++run;
    }
    CHECK_EQ (run, cases->size());
}

TEST_CASE ("golden: the launch cases hold through StemPlayer too: a start armed at each ppq sounds on the sample of its boundary")
{
    // The same cases as a host plays them: the transport at `ppq` when stems.play arrives, at
    // 48 kHz and 120 BPM (24000 samples a beat), and a render whose first sample is a click.
    const auto fixture = juce::JSON::parse (goldenFile());
    const auto* cases = section (fixture, "launch");
    if (cases == nullptr)
        return;
    for (const auto& c : *cases)
    {
        const auto& in = c["input"];
        const double ppq = (double) in["ppq"], bpb = (double) in["beatsPerBar"], want = (double) c["output"];
        const auto q = launchFromName (in["launch"].toString()).value_or (LaunchQuantize::bar);
        if (q == LaunchQuantize::now && std::abs (ppq - std::round (ppq * 24000) / 24000) > 1e-9)
            continue;   // "now" mid-sample: the start is that sample, the golden's own beat
        StemPlayer player;
        player.prepare (48000);
        auto render = std::make_shared<Render>();
        render->serial = 1;
        render->sampleRate = 48000;
        render->bpm = 120;
        render->firstBeat = 0;
        render->slot[0] = 0;
        render->audio.emplace_back (2, 48000);
        render->audio[0].clear();
        render->audio[0].setSample (0, 0, 1.0f);
        render->audio[0].setSample (1, 0, 1.0f);
        render->length = 48000;
        player.handoff.publish (render);
        player.controls.transport.write ({ true, q, 0.0 });

        HostBlock host;
        host.hasHost = true;
        host.playing = true;
        host.bpm = 120;
        host.sampleRate = 48000;
        host.sigNumerator = (int) bpb;
        host.ppq = ppq;
        // The click must land where the host is at `want`: the first sample at or past it (with the slack).
        const auto expected = (long) std::ceil ((want - ppq) * 24000 - 1e-6 * 24000);
        std::vector<float> l (512), r (512);
        long found = -1;
        for (long at = 0; at < 48000 * 6 && found < 0; at += 512)
        {
            player.render (l.data(), r.data(), 512, host);
            for (int i = 0; i < 512 && found < 0; ++i)
                if (l[(size_t) i] != 0.0f)
                    found = at + i;
            host.ppq += 512 / 24000.0;
        }
        if (found != std::max (0L, expected))
            sttest::fail (__FILE__, __LINE__, "launch " + show (in) + " through StemPlayer: the click at sample " + std::to_string (found)
                                                  + ", the boundary's sample is " + std::to_string (std::max (0L, expected)));
    }
}

namespace
{
    /** A follow case's input: ppq, barStartPpq, fromBeat, and a loop or none (left out or null). */
    struct FollowCase
    {
        double ppq = 0, barStartPpq = 0, fromBeat = 0;
        std::optional<LoopRegion> loop;
    };

    std::optional<FollowCase> followCase (const juce::var& c, const std::string& where)
    {
        const auto& in = c["input"];
        expectFields (c, { "input", "output" }, where);
        auto fields = fieldsOf (in);
        fields.erase ("loop");
        if (fields != std::set<std::string> { "ppq", "barStartPpq", "fromBeat" })
            sttest::fail (__FILE__, __LINE__, where + ": fields " + show (in) + " are not the ones this runner reads");
        if (! (isNumber (in["ppq"]) && isNumber (in["barStartPpq"]) && isNumber (in["fromBeat"]) && isNumber (c["output"])))
        {
            sttest::fail (__FILE__, __LINE__, where + ": not numbers");
            return std::nullopt;
        }
        FollowCase f { (double) in["ppq"], (double) in["barStartPpq"], (double) in["fromBeat"], std::nullopt };
        if (const auto& l = in["loop"]; l.isObject())
        {
            expectFields (l, { "startBeat", "endBeat" }, where);
            f.loop = LoopRegion { (double) l["startBeat"], (double) l["endBeat"] };
        }
        else
        {
            CHECK (l.isVoid());
        }
        return f;
    }
}

TEST_CASE ("golden: follow, every case: the song beat heard on the host's first playing sample, in its bar, the loop wrapped")
{
    const auto fixture = juce::JSON::parse (goldenFile());
    const auto* cases = section (fixture, "follow");
    if (cases == nullptr)
        return;
    int run = 0;
    for (const auto& c : *cases)
    {
        const auto where = "follow " + show (c["input"]);
        const auto f = followCase (c, where);
        if (! f)
            continue;
        const double got = launch::followBeat (f->ppq, f->barStartPpq, f->fromBeat, f->loop);
        if (std::abs (got - (double) c["output"]) > 1e-9)
            sttest::fail (__FILE__, __LINE__, where + ": got " + std::to_string (got) + ", expected " + show (c["output"]));
        ++run;
    }
    CHECK_EQ (run, cases->size());
}

TEST_CASE ("golden: the follow cases hold through StemPlayer too: following, the host's first playing sample plays the case's song beat, on its file sample")
{
    // Each case as a host plays it: stopped at `ppq` in the bar at `barStartPpq`, FOLLOW LIVE on from
    // `fromBeat`, then playing, at 48 kHz and 120 BPM (24000 samples a beat). The render's value says
    // which file sample plays; the case's song beat is file sample 192000.
    const auto fixture = juce::JSON::parse (goldenFile());
    const auto* cases = section (fixture, "follow");
    if (cases == nullptr)
        return;
    int run = 0;
    for (const auto& c : *cases)
    {
        const auto where = "follow " + show (c["input"]) + " through StemPlayer";
        const auto f = followCase (c, where);
        if (! f)
            continue;
        const double want = (double) c["output"];
        StemPlayer player;
        player.prepare (48000);
        auto render = std::make_shared<Render>();
        render->serial = 1;
        render->sampleRate = 48000;
        render->bpm = 120;
        render->firstBeat = want - 8;
        render->slot[0] = 0;
        render->length = 48000 * 10;
        render->audio.emplace_back (2, (int) render->length);
        for (int i = 0; i < (int) render->length; ++i)
            render->audio[0].setSample (0, i, (float) (i + 1) * 1e-6f), render->audio[0].setSample (1, i, 0.0f);
        player.handoff.publish (render);
        if (f->loop)
            player.controls.loop.write ({ true, f->loop->startBeat, f->loop->endBeat });
        player.controls.follow.write ({ true, f->fromBeat });

        HostBlock host;
        host.hasHost = true;
        host.bpm = 120;
        host.sampleRate = 48000;
        host.ppq = f->ppq;
        host.barStartPpq = f->barStartPpq;
        std::vector<float> l (512), r (512);
        player.render (l.data(), r.data(), 512, host);   // stopped: silence
        CHECK_EQ (l[0], 0.0f);
        host.playing = true;
        player.render (l.data(), r.data(), 512, host);
        const double heard = player.report.songBeat.load() - 511 / 24000.0;   // at the block's first sample
        bool same = std::abs (heard - want) <= 1e-9;
        // Its file sample: at once on a whole beat, after the 5 ms entry otherwise.
        const bool whole = std::abs (want - std::round (want)) < 1e-9;
        same = same && (! whole || std::abs (l[0] - 192001e-6f) < 1e-7f) && std::abs (l[300] - 192301e-6f) < 1e-7f;
        if (! same)
            sttest::fail (__FILE__, __LINE__, where + ": heard song beat " + std::to_string (heard) + " (file sample " + std::to_string (l[300] / 1e-6 - 301)
                                                  + "), expected " + show (c["output"]));
        ++run;
    }
    CHECK_EQ (run, cases->size());
}

namespace
{
    /** A followPosition case's input: startPpq, barStartPpq, fromBeat, hostBeat, and a loop or none. */
    struct FollowPositionCase
    {
        double startPpq = 0, barStartPpq = 0, fromBeat = 0, hostBeat = 0;
        std::optional<LoopRegion> loop;
    };

    std::optional<FollowPositionCase> followPositionCase (const juce::var& c, const std::string& where)
    {
        const auto& in = c["input"];
        expectFields (c, { "input", "output" }, where);
        auto fields = fieldsOf (in);
        fields.erase ("loop");
        if (fields != std::set<std::string> { "startPpq", "barStartPpq", "fromBeat", "hostBeat" })
            sttest::fail (__FILE__, __LINE__, where + ": fields " + show (in) + " are not the ones this runner reads");
        if (! (isNumber (in["startPpq"]) && isNumber (in["barStartPpq"]) && isNumber (in["fromBeat"]) && isNumber (in["hostBeat"]) && isNumber (c["output"])))
        {
            sttest::fail (__FILE__, __LINE__, where + ": not numbers");
            return std::nullopt;
        }
        FollowPositionCase f { (double) in["startPpq"], (double) in["barStartPpq"], (double) in["fromBeat"], (double) in["hostBeat"], std::nullopt };
        if (const auto& l = in["loop"]; l.isObject())
        {
            expectFields (l, { "startBeat", "endBeat" }, where);
            f.loop = LoopRegion { (double) l["startBeat"], (double) l["endBeat"] };
        }
        else
        {
            CHECK (l.isVoid());
        }
        return f;
    }
}

TEST_CASE ("golden: followPosition, every case: after a follow start, any host beat plays fromBeat + (hostBeat - bar start), before the start point too")
{
    const auto fixture = juce::JSON::parse (goldenFile());
    const auto* cases = section (fixture, "followPosition");
    if (cases == nullptr)
        return;
    int run = 0;
    for (const auto& c : *cases)
    {
        const auto where = "followPosition " + show (c["input"]);
        const auto f = followPositionCase (c, where);
        if (! f)
            continue;
        const double got = launch::followPosition (f->hostBeat, f->barStartPpq, f->fromBeat, f->loop);
        if (std::abs (got - (double) c["output"]) > 1e-9)
            sttest::fail (__FILE__, __LINE__, where + ": got " + std::to_string (got) + ", expected " + show (c["output"]));
        ++run;
    }
    CHECK_EQ (run, cases->size());
}

TEST_CASE ("golden: the followPosition cases hold through StemPlayer too: Live starts at startPpq, then goes to hostBeat, which plays the case's song beat on its file sample")
{
    // At 48 kHz and 120 BPM (24000 samples a beat): Live stopped at startPpq, FOLLOW LIVE on, Live
    // plays a block, then jumps to hostBeat (a seek, or its loop brace going back). The render's
    // value says which file sample plays; the case's song beat is file sample 192000.
    const auto fixture = juce::JSON::parse (goldenFile());
    const auto* cases = section (fixture, "followPosition");
    if (cases == nullptr)
        return;
    int run = 0;
    for (const auto& c : *cases)
    {
        const auto where = "followPosition " + show (c["input"]) + " through StemPlayer";
        const auto f = followPositionCase (c, where);
        if (! f)
            continue;
        const double want = (double) c["output"];
        StemPlayer player;
        player.prepare (48000);
        auto render = std::make_shared<Render>();
        render->serial = 1;
        render->sampleRate = 48000;
        render->bpm = 120;
        render->firstBeat = want - 8;
        render->slot[0] = 0;
        render->length = 48000 * 40;
        render->audio.emplace_back (2, (int) render->length);
        for (int i = 0; i < (int) render->length; ++i)
            render->audio[0].setSample (0, i, (float) (i + 1) * 1e-6f), render->audio[0].setSample (1, i, 0.0f);
        player.handoff.publish (render);
        if (f->loop)
            player.controls.loop.write ({ true, f->loop->startBeat, f->loop->endBeat });
        player.controls.follow.write ({ true, f->fromBeat });

        HostBlock host;
        host.hasHost = true;
        host.bpm = 120;
        host.sampleRate = 48000;
        host.ppq = f->startPpq;
        host.barStartPpq = f->barStartPpq;
        std::vector<float> l (512), r (512);
        player.render (l.data(), r.data(), 512, host);   // stopped
        host.playing = true;
        player.render (l.data(), r.data(), 512, host);   // Live's play at startPpq
        host.ppq = f->hostBeat;                          // then Live goes to hostBeat
        host.barStartPpq = std::floor (f->hostBeat / 4) * 4;
        player.render (l.data(), r.data(), 512, host);
        const double heard = player.report.songBeat.load() - 511 / 24000.0;   // at the block's first sample
        // A jump: the place it played fades out in 5 ms as this one comes in, on its file sample.
        const bool same = std::abs (heard - want) <= 1e-9 && std::abs (l[300] - 192301e-6f) < 1e-7f;
        if (! same)
            sttest::fail (__FILE__, __LINE__, where + ": heard song beat " + std::to_string (heard) + " (file sample " + std::to_string (l[300] / 1e-6 - 301)
                                                  + "), expected " + show (c["output"]));
        ++run;
    }
    CHECK_EQ (run, cases->size());
}
