#pragma once

#include <optional>
#include <string>

namespace up {

// What the user has typed into the patch or the library and not saved. The plug-in holds it because the
// page they typed it in goes away when the window closes or changes between Classic and Studio. It isn't
// saved with the project.
class UnsavedEdits {
public:
    enum Reader { Chat, Mcp };

    // `base` is the saved code the page made the edit from, `current` the saved code now. They differ when
    // other code was loaded while the edit was on its way, and the edit then belongs to code that is gone.
    void set(const std::string& code, const std::string& base, const std::string& current) {
        if (base != current) return;
        if (base_ != base) forgetReads();
        base_ = base;
        code_ = code == base ? std::nullopt : std::optional<std::string>(code);
    }
    void clear() {
        code_.reset();
        forgetReads();
    }
    std::optional<std::string> get(const std::string& current) const { return base_ == current ? code_ : std::nullopt; }

    // An agent that replaces the whole file has to have read these edits, or they would be lost.
    void noteRead(Reader who, const std::string& code) { read_[who] = code; }
    void forgetRead(Reader who) { read_[who].reset(); }
    bool unreadBy(Reader who, const std::string& current) const {
        const auto edits = get(current);
        return edits && read_[who] != edits;
    }

private:
    void forgetReads() { for (auto& r : read_) r.reset(); }  // they were of edits to other code

    std::string base_;
    std::optional<std::string> code_;
    std::optional<std::string> read_[2];
};

} // namespace up
