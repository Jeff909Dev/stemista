#pragma once

#include <algorithm>
#include <array>
#include <atomic>
#include <memory>
#include <vector>

namespace st
{

/** Lock-free handoff of buffers from the message thread to one reader on the audio thread: a
    Render to the StemPlayer. The message thread keeps every published buffer alive (shared_ptr)
    until the audio thread hands its pointer back through the retire ring, so nothing is ever
    freed on the audio thread. */
template <typename T>
class Handoff
{
public:
    static constexpr int kRing = 16;

    // Message thread
    void publish (std::shared_ptr<const T> item)
    {
        const auto* raw = item.get();
        alive.push_back (std::move (item));
        // A buffer the audio thread never took is ours again.
        if (const auto* unused = pending.exchange (raw, std::memory_order_acq_rel))
            forget (unused);
    }

    /** Drops the buffers the audio thread retired. Returns how many. */
    int collect()
    {
        int n = 0;
        const int h = head.load (std::memory_order_acquire);
        for (int t = tail.load (std::memory_order_relaxed); t != h; ++t, ++n)
            forget (ring[(size_t) (t % kRing)].load (std::memory_order_relaxed));
        tail.store (h, std::memory_order_release);
        return n;
    }

    size_t aliveCount() const { return alive.size(); }

    // Audio thread
    /** The newest published buffer, or null. Only hands one out when the retire ring has room
        for the two pointers a swap can release. */
    const T* take()
    {
        if (pending.load (std::memory_order_relaxed) == nullptr || ! canRetire())
            return nullptr;
        return pending.exchange (nullptr, std::memory_order_acq_rel);
    }

    void retire (const T* item)
    {
        const int h = head.load (std::memory_order_relaxed);
        ring[(size_t) (h % kRing)].store (item, std::memory_order_relaxed);
        head.store (h + 1, std::memory_order_release);
    }

    bool canRetire() const
    {
        return room() >= 2;
    }

    /** How many more buffers retire() can take before the message thread collects. */
    int room() const
    {
        return kRing - (head.load (std::memory_order_relaxed) - tail.load (std::memory_order_acquire));
    }

private:
    void forget (const T* item)
    {
        auto it = std::find_if (alive.begin(), alive.end(), [item] (const auto& p) { return p.get() == item; });
        if (it != alive.end())
            alive.erase (it);
    }

    std::atomic<const T*> pending { nullptr };
    std::array<std::atomic<const T*>, kRing> ring {};
    std::atomic<int> head { 0 }, tail { 0 };
    std::vector<std::shared_ptr<const T>> alive;   // message thread only
};

} // namespace st
