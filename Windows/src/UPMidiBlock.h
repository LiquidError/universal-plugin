#pragma once

#include <algorithm>
#include <cstddef>
#include <cstdint>

namespace up {

// The MIDI of one audio block. VST3 gives controllers and notes in separate lists, and runtime.js stops
// at the first event that isn't due, so a controller late in the block would hold back an earlier note.
// No allocation: it's filled on the audio thread.
class MidiBlock {
public:
    void clear() { count_ = 0; }

    void add(uint32_t offset, const uint8_t* bytes, uint32_t length) {
        if (count_ == kMax || length == 0 || length > 3) return;
        Event& e = events_[count_];
        e.offset = offset;
        e.order = static_cast<uint32_t>(count_++);
        e.length = length;
        std::copy(bytes, bytes + length, e.bytes);
    }

    // Calls push(offset, bytes, length) in time order. Events at the same time keep the order they came in.
    template <class Push>
    void flush(Push push) {
        std::sort(events_, events_ + count_, [](const Event& a, const Event& b) {
            return a.offset != b.offset ? a.offset < b.offset : a.order < b.order;
        });
        for (size_t i = 0; i < count_; i++) push(events_[i].offset, events_[i].bytes, events_[i].length);
        count_ = 0;
    }

private:
    static constexpr size_t kMax = 512;
    struct Event {
        uint32_t offset, order, length;
        uint8_t bytes[3];
    };
    Event events_[kMax];
    size_t count_ = 0;
};

} // namespace up
