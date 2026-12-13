#pragma once

// Counts the heap calls (every form of operator new and delete, which Allocations.cpp replaces for
// the whole test binary) made on this thread while a CountAllocations lives.

namespace sttest
{

class CountAllocations
{
public:
    CountAllocations();
    ~CountAllocations();
    long count() const;
};

} // namespace sttest
