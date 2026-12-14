// Every operator new and delete of the test binary, counted while a scope asks (Allocations.h): the
// audio thread tests run StemPlayer::render and processBlock inside one and fail on any heap call.

#include "Allocations.h"

#include <algorithm>
#include <cstdlib>
#include <new>

#ifdef _WIN32
 #include <malloc.h>
#endif

namespace sttest
{
    namespace
    {
        thread_local bool counting = false;
        thread_local long counted = 0;
    }

    CountAllocations::CountAllocations() { counting = true; counted = 0; }
    CountAllocations::~CountAllocations() { counting = false; }
    long CountAllocations::count() const { return counted; }
}

namespace
{
    void note()
    {
        if (sttest::counting)
            ++sttest::counted;
    }

    void* allocate (std::size_t size)
    {
        note();
        if (void* p = std::malloc (size == 0 ? 1 : size))
            return p;
        throw std::bad_alloc();
    }

    void* allocateAligned (std::size_t size, std::align_val_t align)
    {
        note();
       #ifdef _WIN32
        if (void* p = _aligned_malloc (size == 0 ? 1 : size, std::max (sizeof (void*), (std::size_t) align)))
            return p;
       #else
        void* p = nullptr;
        if (posix_memalign (&p, std::max (sizeof (void*), (std::size_t) align), size == 0 ? 1 : size) == 0)
            return p;
       #endif
        throw std::bad_alloc();
    }

    void release (void* p) noexcept
    {
        if (p != nullptr)
            note();
        std::free (p);
    }

    /** What allocateAligned gave: Windows frees it with _aligned_free, not free. */
    void releaseAligned (void* p) noexcept
    {
       #ifdef _WIN32
        if (p != nullptr)
            note();
        _aligned_free (p);
       #else
        release (p);
       #endif
    }
}

void* operator new (std::size_t size) { return allocate (size); }
void* operator new[] (std::size_t size) { return allocate (size); }
void* operator new (std::size_t size, const std::nothrow_t&) noexcept { try { return allocate (size); } catch (...) { return nullptr; } }
void* operator new[] (std::size_t size, const std::nothrow_t&) noexcept { try { return allocate (size); } catch (...) { return nullptr; } }
void* operator new (std::size_t size, std::align_val_t align) { return allocateAligned (size, align); }
void* operator new[] (std::size_t size, std::align_val_t align) { return allocateAligned (size, align); }
void operator delete (void* p) noexcept { release (p); }
void operator delete[] (void* p) noexcept { release (p); }
void operator delete (void* p, std::size_t) noexcept { release (p); }
void operator delete[] (void* p, std::size_t) noexcept { release (p); }
void operator delete (void* p, std::align_val_t) noexcept { releaseAligned (p); }
void operator delete[] (void* p, std::align_val_t) noexcept { releaseAligned (p); }
void operator delete (void* p, std::size_t, std::align_val_t) noexcept { releaseAligned (p); }
void operator delete[] (void* p, std::size_t, std::align_val_t) noexcept { releaseAligned (p); }
