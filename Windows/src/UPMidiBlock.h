#pragma once

#include <algorithm>
#include <bitset>
#include <cstddef>
#include <cstdint>

namespace up {

// The MIDI of one audio block from the host. VST3 gives controllers and notes in separate lists, and
// runtime.js stops at the first event that isn't due, so a controller late in the block would hold back
// an earlier note. No allocation: it's filled on the audio thread.
class MidiBlock {
public:
    void clear() {
        count_ = next_ = 0;
        order_ = 0;
    }

    void add(uint32_t offset, const uint8_t* bytes, uint32_t length) {
        if (length == 0 || length > 3) return;
        size_t at = count_;
        if (count_ == kMax) {  // full: a note takes the place of the last controller point
            if (!isNote(bytes[0])) return;
            while (at > 0 && isNote(events_[at - 1].bytes[0])) at--;
            if (at == 0) {  // only notes: the end of one takes the place of the last that starts
                const bool ends = (bytes[0] & 0xF0) == 0x80 || length < 3 || bytes[2] == 0;  // as isNoteOff reads it once stored
                if (!ends) return;
                at = count_;
                while (at > 0 && isNoteOff(events_[at - 1])) at--;
                if (at == 0) return;
            }
            at--;
        } else {
            count_++;
        }
        Event& e = events_[at];
        e.offset = offset;
        e.order = order_++;
        e.length = length;
        std::fill(std::copy(bytes, bytes + length, e.bytes), e.bytes + 3, uint8_t(0));
    }

    // Once, when every event is in: time order. Events at the same time keep the order they came in.
    void sort() {
        std::sort(events_, events_ + count_, [](const Event& a, const Event& b) {
            return a.offset != b.offset ? a.offset < b.offset : a.order < b.order;
        });
        next_ = 0;
    }

    // Calls push(offset, bytes, length) for the events before `end` that haven't been taken. With more of
    // them than `room`, controller points go first: a note that isn't released would sound for ever.
    template <class Push>
    void take(uint32_t end, size_t room, Push push) {
        const size_t first = next_;
        while (next_ < count_ && events_[next_].offset < end) next_++;
        if (next_ - first > room) thin(first, next_, next_ - first - room);
        for (size_t i = first; i < next_; i++) {
            if (events_[i].length) push(events_[i].offset, events_[i].bytes, events_[i].length);
        }
    }

private:
    static constexpr size_t kMax = 2048;
    struct Event {
        uint32_t offset, order, length;  // length 0: dropped
        uint8_t bytes[3];
    };

    static bool isNote(uint8_t status) { return (status & 0xE0) == 0x80; }
    static bool isNoteOff(const Event& e) { return (e.bytes[0] & 0xF0) == 0x80 || ((e.bytes[0] & 0xF0) == 0x90 && e.bytes[2] == 0); }
    // Data entry and the parameter numbers it goes with only mean something together.
    static bool isParameterNumber(const Event& e) {
        return (e.bytes[0] & 0xF0) == 0xB0 && (e.bytes[1] == 6 || e.bytes[1] == 38 || (e.bytes[1] >= 98 && e.bytes[1] <= 101));
    }

    void thin(size_t first, size_t last, size_t extra) {
        const auto drop = [&](auto which) {
            for (size_t i = last; i-- > first && extra;) {
                if (events_[i].length && which(events_[i])) {
                    events_[i].length = 0;
                    extra--;
                }
            }
        };
        std::bitset<5 * 16 * 128> later;  // controllers that get another value further on
        drop([&](const Event& e) {
            if (isNote(e.bytes[0]) || isParameterNumber(e)) return false;
            const size_t kind = (e.bytes[0] >> 4) - 0xA;
            const size_t key = (kind * 16 + (e.bytes[0] & 0x0F)) * 128 + (kind < 2 ? e.bytes[1] & 0x7F : 0);
            if (later[key]) return true;
            later[key] = true;
            return false;
        });
        drop([](const Event& e) { return !isNote(e.bytes[0]); });
        drop([](const Event& e) { return !isNoteOff(e); });
        drop([](const Event&) { return true; });
    }

    Event events_[kMax];
    size_t count_ = 0, next_ = 0;
    uint32_t order_ = 0;
};

} // namespace up
