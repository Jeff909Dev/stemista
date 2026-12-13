#pragma once

// The stems a render can hold (STEM_IDS of shared/contract.ts), in that order.

#include <array>
#include <optional>
#include <string_view>

namespace st
{

enum class StemId : int { vocals = 0, drums, bass, piano, guitar, other };

constexpr int kStemCount = 6;

constexpr std::array<std::string_view, kStemCount> kStemNames { "vocals", "drums", "bass", "piano", "guitar", "other" };

constexpr std::string_view stemName (StemId id) noexcept { return kStemNames[(size_t) id]; }

inline std::optional<StemId> stemFromName (std::string_view name) noexcept
{
    for (int i = 0; i < kStemCount; ++i)
        if (kStemNames[(size_t) i] == name)
            return (StemId) i;
    return std::nullopt;
}

} // namespace st
