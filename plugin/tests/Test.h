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
