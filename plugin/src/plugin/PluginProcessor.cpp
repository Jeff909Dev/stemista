#include "PluginProcessor.h"

#include "../audio/RenderLoader.h"
#include "PluginEditor.h"

#include <cmath>

namespace
{
    /** ~/Library/Logs/Stemista, or <home>\AppData\Local\Stemista\Logs (Paths.h). */
    juce::File logDirectory() { return st::paths::logs (st::paths::home()); }

    st::RenderSource sourceOf (const st::cmd::StemsLoad& load)
    {
        st::RenderSource source;
        source.bpm = load.bpm;
        source.firstBeat = load.firstBeat;
        for (const auto& f : load.files)
            source.files.push_back ({ f.stem, f.file });
        return source;
    }

    /** gainDb as a gain: at most +24 dB, and anything under -120 dB is silence. */
    float gainOf (double gainDb)
    {
        if (gainDb <= -120.0)
            return 0.0f;
        return (float) std::pow (10.0, std::min (24.0, gainDb) / 20.0);
    }
}

StemistaProcessor::SharedEngine::SharedEngine()
    : logger (std::make_unique<juce::FileLogger> (logDirectory().getChildFile ("stemista.log"), STEMISTA_NAME " engine client", 512 * 1024)),
      client (st::engine::EngineClient::Options {})
{
    client.log = [this] (const juce::String& line) { logger->logMessage (line); };
}

juce::String StemistaProcessor::buildLabel()
{
    return juce::String (JucePlugin_VersionString) + " (" + juce::String (STEMISTA_BUILD_NUMBER) + ")" + juce::String::fromUTF8 (" \xc2\xb7 ")
         + STEMISTA_COMMIT;
}

juce::AudioProcessor::BusesProperties StemistaProcessor::buses()
{
    return BusesProperties().withOutput ("Output", juce::AudioChannelSet::stereo(), true);
}

StemistaProcessor::StemistaProcessor()
    : AudioProcessor (buses())
{
    const auto logDir = logDirectory();
    logDir.createDirectory();
    // The build id: the log says which build wrote it.
    logger = std::make_unique<juce::FileLogger> (logDir.getChildFile ("stemista.log"), STEMISTA_NAME " " + buildLabel(), 512 * 1024);
    log (juce::String ("instance: ") + getWrapperTypeDescription (wrapperType) + " in " + juce::PluginHostType().getHostDescription());
    stems.prepare (44100);
    startTimerHz (30);
}

StemistaProcessor::~StemistaProcessor()
{
    *alive = false;
    closing = true;
    stopDeviceless = true;
    if (deviceless.joinable())
        deviceless.join();
    stopTimer();
    engineCalls.removeAllJobs (true, 5000);
    fileWork.removeAllJobs (true, 5000);
}

bool StemistaProcessor::playWithoutDevice (double seconds, std::function<void()> done)
{
    if (devicelessPlays.exchange (true))
        return false;
    if (deviceless.joinable())
        deviceless.join();
    constexpr double kRate = 44100;
    constexpr int kBlock = 512;
    // prepareToPlay without its "prepare: " line, which is how a run tells that an audio device opened.
    rate = kRate;
    deviceRate = kRate;
    lastHostPpq = -1;
    log ("steps: " + juce::String (seconds) + " s of audio without a device");
    deviceless = std::thread ([this, seconds, done = std::move (done), weak = std::weak_ptr<bool> (alive)]
    {
        juce::AudioBuffer<float> buffer (2, kBlock);
        juce::MidiBuffer midi;
        const auto start = std::chrono::steady_clock::now();
        const auto blocks = (int) std::ceil (seconds * kRate / kBlock);
        for (int i = 0; i < blocks && ! stopDeviceless; ++i)
        {
            processBlock (buffer, midi);
            std::this_thread::sleep_until (start + std::chrono::duration_cast<std::chrono::steady_clock::duration> (
                                                       std::chrono::duration<double> ((i + 1) * kBlock / kRate)));
        }
        devicelessPlays = false;
        juce::MessageManager::callAsync ([weak, done]
        {
            if (auto a = weak.lock(); a && *a)
                done();
        });
    });
    return true;
}

void StemistaProcessor::log (const juce::String& line)
{
    if (logger != nullptr)
        logger->logMessage (line);   // FileLogger locks internally; never called from audio
}

void StemistaProcessor::timerCallback()
{
    // The renders the audio thread let go of are freed here, never on the audio thread.
    stems.handoff.collect();

    // A render read before the host said its rate, or at the rate it had before: again at this one.
    // It plays meanwhile, at the right speed, through the player's interpolation.
    const double hostRate = deviceRate.load();
    if (held && ! reloading && (! asked || ! asked->loading) && hostRate > 0 && held->sampleRate != hostRate && hostRate != reloadFailedAt)
    {
        reloading = true;
        log ("stems: " + juce::String (held->load.renderId) + " again at " + juce::String (hostRate) + " Hz");
        startLoad (held->load, ++loadSerial, [this, hostRate] (const juce::var& result)
        {
            if ((bool) result["ok"] || result["error"].toString() == "A later stems.load replaced this one")
                return;
            // Tried once at this rate: not again until the rate or the render changes.
            reloadFailedAt = hostRate;
            const auto why = "Could not read the render again at " + juce::String (hostRate) + " Hz: " + result["error"].toString();
            log ("stems: " + why);
            if (asked && held && asked->load == held->load)
                asked->error = why;
        });
    }
}

void StemistaProcessor::engineRequest (const st::cmd::Engine& request, Reply reply)
{
    engineCalls.addJob ([this, request, reply, weak = std::weak_ptr<bool> (alive)]
    {
        auto answer = engine->client.call (request.method, request.path, request.body, [this] { return closing.load(); });
        juce::MessageManager::callAsync ([weak, reply, result = std::move (answer)]
        {
            if (auto a = weak.lock(); ! a || ! *a)
                return;
            if (const auto* problem = std::get_if<std::string> (&result))
                return reply (st::bridge::failure (*problem));
            const auto& r = std::get<st::engine::EngineClient::Reply> (result);
            auto* fields = new juce::DynamicObject();
            fields->setProperty ("status", r.status);
            fields->setProperty ("json", r.json);
            reply (st::bridge::ok (juce::var (fields)));
        });
    });
}

void StemistaProcessor::loadStems (const st::cmd::StemsLoad& load, Reply reply)
{
    const int serial = ++loadSerial;
    reloading = false;
    reloadFailedAt = 0;
    asked = Asked { load, serial, true, std::nullopt };
    // The player's own clock runs at the render's tempo until a host says one.
    stems.controls.fallbackBpm.store (load.bpm);
    log ("stems: load " + juce::String (load.renderId) + " of " + juce::String (load.songId) + ", " + juce::String ((int) load.files.size())
         + " stems at " + juce::String (load.bpm) + " BPM from beat " + juce::String (load.firstBeat));
    startLoad (load, serial, [this, reply] (const juce::var& result)
    {
        if ((bool) result["ok"])
            updateSession (true);
        reply (result);
    });
}

void StemistaProcessor::startLoad (const st::cmd::StemsLoad& load, int serial, Reply reply)
{
    const double hostRate = deviceRate.load();
    fileWork.addJob ([this, load, serial, hostRate, reply, weak = std::weak_ptr<bool> (alive)]
    {
        const auto started = juce::Time::getMillisecondCounterHiRes();
        auto loaded = st::loadRender (sourceOf (load), serial, hostRate, [this] { return closing.load(); });
        const auto ms = juce::Time::getMillisecondCounterHiRes() - started;
        juce::MessageManager::callAsync ([this, weak, load, serial, reply, ms, result = std::move (loaded)]
        {
            if (auto a = weak.lock(); ! a || ! *a)
                return;
            if (serial != loadSerial)
                return reply (st::bridge::failure ("A later stems.load replaced this one"));
            reloading = false;
            const bool askedOne = asked && asked->serial == serial;
            if (const auto* problem = std::get_if<std::string> (&result))
            {
                if (askedOne)
                {
                    asked->loading = false;
                    asked->error = juce::String (*problem);
                }
                log ("stems: " + juce::String (load.renderId) + " failed: " + juce::String (*problem));
                return reply (st::bridge::failure (*problem));
            }
            const auto& render = std::get<std::shared_ptr<const st::Render>> (result);
            stems.handoff.publish (render);
            held = Held { load, serial, render->sampleRate };
            if (askedOne)
            {
                asked->loading = false;
                asked->error.reset();
            }
            log ("stems: " + juce::String (load.renderId) + " loaded in " + juce::String (ms / 1000.0, 2) + " s, " + juce::String ((int) render->audio.size())
                 + " stems of " + juce::String (render->length) + " samples at " + juce::String (render->sampleRate) + " Hz");
            reply (st::bridge::ok());
        });
    });
}

void StemistaProcessor::unloadStems()
{
    asked.reset();
    held.reset();
    reloading = false;
    auto silence = std::make_shared<st::Render>();
    silence->serial = ++loadSerial;
    stems.handoff.publish (silence);
    stems.controls.transport.write ({ false, launch, 0 });
    askedStatus = st::PlayerStatus::stopped;
    log ("stems: unloaded");
    updateSession (true);
}

std::optional<std::string> StemistaProcessor::playStems (const st::cmd::StemsPlay& play)
{
    if (! asked)
        return std::string ("No render loaded: stems.load one first");
    launch = play.launch;
    stems.controls.transport.write ({ true, play.launch, play.fromBeat });
    askedStatus = st::PlayerStatus::armed;
    updateSession (false);
    return std::nullopt;
}

void StemistaProcessor::stopStems()
{
    stems.controls.transport.write ({ false, launch, 0 });
    askedStatus = st::PlayerStatus::stopped;
}

void StemistaProcessor::mixStem (const st::cmd::StemsMix& change)
{
    auto m = mix[(size_t) change.stem].value_or (st::StemMix {});
    if (change.mute)
        m.mute = *change.mute;
    if (change.solo)
        m.solo = *change.solo;
    if (change.gainDb)
        m.gainDb = *change.gainDb;
    mix[(size_t) change.stem] = m;
    applyGains();
    updateSession (true);
}

void StemistaProcessor::applyGains()
{
    // Solo wins over the rest; a muted stem stays silent, soloed or not.
    bool anySolo = false;
    for (const auto& m : mix)
        anySolo = anySolo || (m && m->solo);
    for (int s = 0; s < st::kStemCount; ++s)
    {
        const auto m = mix[(size_t) s].value_or (st::StemMix {});
        const bool audible = ! m.mute && (! anySolo || m.solo);
        stems.controls.gain[(size_t) s].store (audible ? gainOf (m.gainDb) : 0.0f);
    }
}

void StemistaProcessor::setLoop (const std::optional<st::LoopRegion>& region)
{
    loop = region;
    stems.controls.loop.write ({ region.has_value(), region ? region->startBeat : 0.0, region ? region->endBeat : 0.0 });
    updateSession (true);
}

void StemistaProcessor::setFollow (const std::optional<st::Follow>& f)
{
    follow = f;
    stems.controls.follow.write ({ follow.has_value(), follow ? follow->fromBeat : 0.0 });
    updateSession (true);
}

void StemistaProcessor::restore (const st::SavedPlayer& saved)
{
    launch = saved.launch;
    loop = saved.loop;
    stems.controls.loop.write ({ loop.has_value(), loop ? loop->startBeat : 0.0, loop ? loop->endBeat : 0.0 });
    // FOLLOW LIVE at once, before the render is read: Live's play drives the stems with no editor open.
    follow = saved.follow;
    stems.controls.follow.write ({ follow.has_value(), follow ? follow->fromBeat : 0.0 });
    mix = saved.mix;
    applyGains();
    const int serial = ++loadSerial;
    asked = Asked { saved.load, serial, true, std::nullopt };
    stems.controls.fallbackBpm.store (saved.load.bpm);
    log ("state: reloading " + juce::String (saved.load.renderId) + " of the saved set");
    startLoad (saved.load, serial, [this] (const juce::var& result)
    {
        if (! (bool) result["ok"])
            log ("state: the saved render did not load: " + result["error"].toString());
        updateSession (false);
    });
    updateSession (false);
}

void StemistaProcessor::updateSession (bool tellHost)
{
    std::optional<st::SavedPlayer> player;
    // What plays; while the first load of a set is under way, what it reads.
    const auto* load = held ? &held->load : (asked && asked->loading ? &asked->load : nullptr);
    if (load != nullptr)
        player = st::SavedPlayer { *load, launch, loop, follow, mix };
    {
        const std::lock_guard<std::mutex> g (sessionLock);
        if (session.player == player)
            return;
        session.player = std::move (player);
    }
    if (tellHost)
        updateHostDisplay (ChangeDetails().withNonParameterStateChanged (true));
}

bool StemistaProcessor::isBusesLayoutSupported (const BusesLayout& layouts) const
{
    return layouts.getMainOutputChannelSet() == juce::AudioChannelSet::stereo() && layouts.getMainInputChannelSet().isDisabled();
}

void StemistaProcessor::prepareToPlay (double sampleRate, int samplesPerBlock)
{
    rate = sampleRate;
    log ("prepare: " + juce::String (sampleRate) + " Hz, " + juce::String (samplesPerBlock) + " samples");
    stems.prepare (sampleRate);
    deviceRate = sampleRate;
    lastHostPpq = -1;
}

st::HostBlock StemistaProcessor::readHost (int n)
{
    st::HostBlock host;
    host.sampleRate = rate;
    if (auto* head = getPlayHead())
        if (auto pos = head->getPosition())
            if (auto p = pos->getPpqPosition())
                if (auto b = pos->getBpm(); b && *b > 0)
                {
                    host.hasHost = true;
                    host.ppq = *p;
                    host.bpm = *b;
                    host.playing = pos->getIsPlaying();
                    if (auto sig = pos->getTimeSignature(); sig && sig->numerator > 0 && sig->denominator > 0)
                    {
                        host.sigNumerator = sig->numerator;
                        host.sigDenominator = sig->denominator;
                    }
                    if (auto bar = pos->getPpqPositionOfLastBarStart())
                        host.barStartPpq = *bar;
                    if (auto loopPoints = pos->getLoopPoints(); loopPoints && pos->getIsLooping())
                    {
                        host.looping = true;
                        host.loopStart = loopPoints->ppqStart;
                        host.loopEnd = loopPoints->ppqEnd;
                    }
                }

    if (host.hasHost)
    {
        // Some hosts (Live as AU) never say isPlaying: a ppq that moves on by one block plays, and
        // goes on playing through loop wraps and seeks while it keeps moving. The block it is first
        // seen playing, it had started a block before. A host that ever said it plays (Live as
        // VST3) is taken at its word: its stop is the block that says so, not the one after (its
        // ppq moved on by that block too).
        const bool oneBlock = lastHostPpq >= 0 && host.ppq != lastHostPpq && std::abs (host.ppq - (lastHostPpq + lastBlockBeats)) < 1e-3;
        if (host.playing)
        {
            saysPlaying = true;
            guessedPlaying = false;
        }
        else if (! saysPlaying)
        {
            if (oneBlock && ! guessedPlaying)
                host.startedAtPpq = lastHostPpq;
            guessedPlaying = oneBlock || (guessedPlaying && host.ppq != lastHostPpq);
            host.playing = guessedPlaying;
        }
        lastHostPpq = host.ppq;
        lastBlockBeats = n * host.bpm / (60.0 * rate);
        sigNumerator.store (host.sigNumerator, std::memory_order_relaxed);
        sigDenominator.store (host.sigDenominator, std::memory_order_relaxed);
    }
    return host;
}

void StemistaProcessor::processBlock (juce::AudioBuffer<float>& buffer, juce::MidiBuffer& midi)
{
    juce::ScopedNoDenormals noDenormals;
    midi.clear();
    const int n = buffer.getNumSamples();
    const auto host = readHost (n);
    if (buffer.getNumChannels() < 2)
    {
        buffer.clear();
        return;
    }
    for (int c = 2; c < buffer.getNumChannels(); ++c)
        buffer.clear (c, 0, n);
    stems.render (buffer.getWritePointer (0), buffer.getWritePointer (1), n, host);
}

void StemistaProcessor::getStateInformation (juce::MemoryBlock& destData)
{
    juce::String json;
    {
        const std::lock_guard<std::mutex> g (sessionLock);
        json = st::bridge::sessionToJson (session);
    }
    destData.replaceAll (json.toRawUTF8(), json.getNumBytesAsUTF8());
}

void StemistaProcessor::setStateInformation (const void* data, int sizeInBytes)
{
    const auto restored = st::bridge::sessionFromJson (juce::String::fromUTF8 (static_cast<const char*> (data), sizeInBytes));
    if (! restored)
    {
        log ("state: not a " STEMISTA_NAME " session, ignored");
        return;
    }
    {
        const std::lock_guard<std::mutex> g (sessionLock);
        session.ui = restored->ui;
    }
    log ("state: session restored" + juce::String (restored->player ? ", with a render" : ""));
    if (! restored->player)
        return;
    // The player's state is the message thread's: hosts may load a set from another thread.
    auto* mm = juce::MessageManager::getInstanceWithoutCreating();
    if (mm != nullptr && mm->isThisTheMessageThread())
        restore (*restored->player);
    else
        juce::MessageManager::callAsync ([this, weak = std::weak_ptr<bool> (alive), saved = *restored->player]
        {
            if (auto a = weak.lock(); a && *a)
                restore (saved);
        });
}

st::PluginState StemistaProcessor::pluginState() const
{
    st::PluginState state;
    state.engineStarting = engine->client.starting();
    state.savedUi = savedUi();
    state.build = buildLabel();
    if (! asked)
        return state;

    const auto& report = stems.report;
    st::PlayerState p;
    p.songId = asked->load.songId;
    p.renderId = asked->load.renderId;
    p.bpm = asked->load.bpm;
    p.firstBeat = asked->load.firstBeat;
    for (const auto& f : asked->load.files)
        p.stems.push_back (f.stem);
    p.loading = asked->loading;
    // Until the audio thread takes stems.play or stems.stop, the state it asked for.
    const bool taken = report.transportSeen.load (std::memory_order_acquire) == stems.controls.transport.version();
    p.status = taken ? (st::PlayerStatus) report.status.load() : askedStatus;
    p.launch = launch;
    p.loop = loop;
    p.follow = follow;
    p.mix = mix;
    for (const auto s : p.stems)
        if (! p.mix[(size_t) s])
            p.mix[(size_t) s] = st::StemMix {};
    p.speed = std::round (report.speed.load() * 10000.0) / 10000.0;
    p.error = asked->error;
    state.player = std::move (p);
    return state;
}

st::TransportTick StemistaProcessor::transportTick()
{
    auto& report = stems.report;
    st::TransportTick tick;
    tick.bpm = report.bpm.load();
    if (tick.bpm <= 0)
        tick.bpm = stems.controls.fallbackBpm.load();
    tick.sigNumerator = sigNumerator.load();
    tick.sigDenominator = sigDenominator.load();
    tick.ppq = report.ppq.load();
    tick.barStartPpq = report.barStartPpq.load();
    tick.playing = report.playing.load();
    tick.sampleRate = deviceRate.load();
    tick.fromHost = ! report.internal.load();
    if (const double beat = report.songBeat.load(); std::isfinite (beat))
        tick.songBeat = beat;
    for (int s = 0; s < st::kStemCount; ++s)
    {
        const auto taken = report.levels[(size_t) s].take();
        const double peak = st::LevelMeter::db (taken.peak);
        if (taken.samples > 0 && peak > st::LevelMeter::kFloorDb)
            tick.levels[(size_t) s] = st::Level { peak, st::LevelMeter::db (std::sqrt (taken.meanSquare)) };
    }
    return tick;
}

void StemistaProcessor::saveUi (const juce::String& json)
{
    {
        const std::lock_guard<std::mutex> g (sessionLock);
        if (session.ui == json)
            return;
        session.ui = json;
    }
    // Hosts that keep a set's unsaved changes (Live) count this as one.
    updateHostDisplay (ChangeDetails().withNonParameterStateChanged (true));
}

juce::String StemistaProcessor::savedUi() const
{
    const std::lock_guard<std::mutex> g (sessionLock);
    return session.ui;
}

juce::AudioProcessorEditor* StemistaProcessor::createEditor()
{
    return new StemistaEditor (*this);
}

juce::AudioProcessor* JUCE_CALLTYPE createPluginFilter()
{
    return new StemistaProcessor();
}
