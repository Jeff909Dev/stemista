#pragma once

#include <cmath>
#include <functional>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

namespace sttest
{

struct Case
{
    const char* name;
    std::function<void()> fn;
};

inline std::vector<Case>& cases()
{
    static std::vector<Case> all;
    return all;
}

inline int& failures()
{
    static int n = 0;
    return n;
}

inline bool registerCase (const char* name, std::function<void()> fn)
{
    cases().push_back ({ name, std::move (fn) });
    return true;
}

inline void fail (const char* file, int line, const std::string& what)
{
    ++failures();
    std::cerr << "  FAIL " << file << ":" << line << "  " << what << "\n";
}

/** Where a test's absolute paths start on this OS: "" on macOS, the drive "C:" on Windows (JUCE and
    the page take forward slashes there too, and those need no escaping in JSON). */
#ifdef _WIN32
inline const std::string kRoot = "C:";
#else
inline const std::string kRoot;
#endif

/** A POSIX test path as an absolute path of this OS: "/m/v.wav", or "C:/m/v.wav". */
inline std::string onDisk (const std::string& posix) { return kRoot + posix; }

/** A command's text with each "{root}" made kRoot: its absolute paths, on this OS. */
inline std::string rooted (std::string text)
{
    for (size_t at; (at = text.find ("{root}")) != std::string::npos;)
        text.replace (at, 6, kRoot);
    return text;
}

template <typename A, typename B>
std::string describe (const A& a, const B& b)
{
    std::ostringstream s;
    s << "got [" << a << "] expected [" << b << "]";
    return s.str();
}

} // namespace sttest

#define ST_CAT2(a, b) a##b
#define ST_CAT(a, b) ST_CAT2 (a, b)

#define TEST_CASE(name)                                                                     \
    static void ST_CAT (test_, __LINE__)();                                                 \
    static const bool ST_CAT (reg_, __LINE__) = sttest::registerCase (name, ST_CAT (test_, __LINE__)); \
    static void ST_CAT (test_, __LINE__)()

#define CHECK(cond)                                                                         \
    do { if (! (cond)) sttest::fail (__FILE__, __LINE__, #cond); } while (0)

#define CHECK_EQ(a, b)                                                                      \
    do { const auto& va_ = (a); const auto& vb_ = (b);                                      \
         if (! (va_ == vb_)) sttest::fail (__FILE__, __LINE__, std::string (#a " == " #b "  ") + sttest::describe (va_, vb_)); } while (0)

#define CHECK_NEAR(a, b, tol)                                                               \
    do { const double va_ = (a), vb_ = (b);                                                 \
         if (! (std::abs (va_ - vb_) <= (tol))) sttest::fail (__FILE__, __LINE__, std::string (#a " ~= " #b "  ") + sttest::describe (va_, vb_)); } while (0)
