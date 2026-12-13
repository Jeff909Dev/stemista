#pragma once

#include "../audio/StemPlayer.h"
#include "../bridge/Contract.h"
#include "../engine/EngineClient.h"

#include <juce_audio_processors/juce_audio_processors.h>

#include <atomic>
#include <functional>
#include <mutex>
#include <optional>
#include <thread>

/** An instrument with one stereo output and no audio input. It plays the StemPlayer's render
    locked to the host, reads the host's transport, sends the UI's engine requests, and keeps the
    page's state and the player's render, mix, loop and FOLLOW LIVE with the Live set. */
class StemistaProcessor final : public juce::AudioProcessor,
                                private juce::Timer
{
public:
    StemistaProcessor();
    ~StemistaProcessor() override;

    void prepareToPlay (double sampleRate, int samplesPerBlock) override;
    void releaseResources() override {}
    bool isBusesLayoutSupported (const BusesLayout& layouts) const override;
    void processBlock (juce::AudioBuffer<float>&, juce::MidiBuffer&) override;
    using juce::AudioProcessor::processBlock;

    juce::AudioProcessorEditor* createEditor() override;
    bool hasEditor() const override                            { return true; }

    const juce::String getName() const override                { return JucePlugin_Name; }
    bool acceptsMidi() const override                          { return true; }
    bool producesMidi() const override                         { return false; }
    bool isMidiEffect() const override                         { return false; }
    double getTailLengthSeconds() const override               { return 0.0; }

    int getNumPrograms() override                              { return 1; }
    int getCurrentProgram() override                           { return 0; }
    void setCurrentProgram (int) override                      {}
    const juce::String getProgramName (int) override           { return {}; }
    void changeProgramName (int, const juce::String&) override {}

    void getStateInformation (juce::MemoryBlock& destData) override;
    void setStateInformation (const void* data, int sizeInBytes) override;

    // The commands of st_command that need more than the editor. Message thread. A Reply is called
    // once, on the message thread, while the processor lives.
    using Reply = std::function<void (const juce::var& result)>;
    /** `engine`, on a background thread: {status, json} or why there is none. */
    void engineRequest (const st::cmd::Engine& request, Reply reply);
    /** stems.load, read and resampled on a background thread; the reply comes once it is handed
        to the player (or failed, or a later load replaced it). */
    void loadStems (const st::cmd::StemsLoad& load, Reply reply);
    void unloadStems();
    /** stems.play: nullopt, or why not. */
    std::optional<std::string> playStems (const st::cmd::StemsPlay& play);
    void stopStems();
    void mixStem (const st::cmd::StemsMix& mix);
    void setLoop (const std::optional<st::LoopRegion>& loop);
    /** stems.follow: FOLLOW LIVE from this start mark, or off. Kept with the Live set. */
    void setFollow (const std::optional<st::Follow>& follow);

    /** state.save's ui, as JSON text, saved with the host's project; empty: none. A ui that differs
        from the saved one tells the host its project changed. Message thread. */
    void saveUi (const juce::String& json);
    /** Any thread (hosts save and load state where they like), never the audio thread. */
    juce::String savedUi() const;

    /** st_state as it stands. Message thread. */
    st::PluginState pluginState() const;
    /** st_transport now: the clock that runs, the song beat and each stem's level since the last tick. Message thread. */
    st::TransportTick transportTick();

    /** drag.set's chips: the processor keeps them for the next editor. Message thread. */
    std::vector<st::DragItem> dragItems;

    /** Version, commit count and hash: "0.1.0 (12) · abc1234". */
    static juce::String buildLabel();

    st::StemPlayer& player() { return stems; }

    /** The STEMISTA_STEPS hook's audio thread (those runs open no device): audio blocks through
        processBlock on a thread of its own, in real time, for `seconds`, at 44.1 kHz. `done` runs on
        the message thread after. False while one plays. */
    bool playWithoutDevice (double seconds, std::function<void()> done);
    void log (const juce::String& line);

private:
    static BusesProperties buses();
    void timerCallback() override;
    /** The host's transport for this block. Audio thread. */
    st::HostBlock readHost (int numSamples);
    /** Loads `load` as load number `serial`; `reply` (may be empty) hears how it went. */
    void startLoad (const st::cmd::StemsLoad& load, int serial, Reply reply);
    void applyGains();
    void restore (const st::SavedPlayer& saved);
    /** Copies what getStateInformation saves; tells the host when it changed. Message thread. */
    void updateSession (bool tellHost);

    /** One engine client for every instance in the process, with a log of its own. */
    struct SharedEngine
    {
        SharedEngine();
        std::unique_ptr<juce::FileLogger> logger;
        st::engine::EngineClient client;
    };
    juce::SharedResourcePointer<SharedEngine> engine;

    st::StemPlayer stems;
    std::unique_ptr<juce::FileLogger> logger;
    std::shared_ptr<bool> alive = std::make_shared<bool> (true);

    // Message thread.
    /** What the UI asked last with stems.load, and how its load went. */
    struct Asked
    {
        st::cmd::StemsLoad load;
        int serial = 0;
        bool loading = true;
        std::optional<juce::String> error;
    };
    std::optional<Asked> asked;
    /** The render the player holds (the last load that succeeded) and the rate it was read at. */
    struct Held
    {
        st::cmd::StemsLoad load;
        int serial = 0;
        double sampleRate = 0;
    };
    std::optional<Held> held;
    /** Counts loads (stems.load, a reload at a new rate, stems.unload): the latest wins. */
    int loadSerial = 0;
    bool reloading = false;
    /** The host rate a reload of the held render failed at: not tried again at it. */
    double reloadFailedAt = 0;
    st::LaunchQuantize launch = st::LaunchQuantize::bar;
    std::optional<st::LoopRegion> loop;
    std::optional<st::Follow> follow;
    std::array<std::optional<st::StemMix>, st::kStemCount> mix {};
    /** The status stems.play or stems.stop asked, until the player says it took the request. */
    st::PlayerStatus askedStatus = st::PlayerStatus::stopped;

    /** What getStateInformation saves, copied from the message thread's state. */
    mutable std::mutex sessionLock;
    st::Session session;

    /** Set first in the destructor: background calls stop at their next check. */
    std::atomic<bool> closing { false };
    juce::ThreadPool engineCalls { juce::ThreadPoolOptions {}.withThreadName ("Stemista engine").withNumberOfThreads (4) };
    juce::ThreadPool fileWork { juce::ThreadPoolOptions {}.withThreadName ("Stemista files").withNumberOfThreads (1) };

    // Audio thread -> message thread.
    std::atomic<double> deviceRate { 0 };
    std::atomic<int> sigNumerator { 4 }, sigDenominator { 4 };

    // playWithoutDevice's thread.
    std::thread deviceless;
    std::atomic<bool> devicelessPlays { false }, stopDeviceless { false };

    // Audio thread only.
    double rate = 44100;
    double lastHostPpq = -1, lastBlockBeats = 0;
    /** The host never said it plays, but its ppq moves on (readHost). */
    bool guessedPlaying = false;
    /** The host said it plays at least once: it says when it stops too. */
    bool saysPlaying = false;

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (StemistaProcessor)
};
