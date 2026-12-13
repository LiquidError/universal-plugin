#pragma once

#include <cstdint>
#include <filesystem>
#include <functional>
#include <mutex>
#include <optional>
#include <string>
#include <unordered_map>
#include <vector>

#include "UPMediaCodec.h"
#include "json.hpp"

namespace up {

struct LibraryRef {
    std::string id;   // "default" or strict lowercase uuid
    std::string fp;   // 12-hex fingerprint or empty (follow)

    bool empty() const { return id.empty(); }
    nlohmann::json toJson(const std::string& name = "") const;
    static LibraryRef fromJson(const nlohmann::json& j);
};

struct ResolvedLibrary {
    LibraryRef ref;
    std::filesystem::path folder;
    std::string name;
    bool yours = false;
    bool editable = false;
    std::string origin;
    std::string note;

    std::filesystem::path codePath() const { return folder / "library.js"; }
    std::filesystem::path examplesPath() const { return folder / "examples"; }
    bool sameAs(const ResolvedLibrary& other) const { return folder == other.folder; }
};

class FileSyncWin {
public:
    FileSyncWin(const std::filesystem::path& bundledDefaultDir,
                const std::filesystem::path& emptyLibraryDir,
                const std::filesystem::path& rootOverride = {});

    bool available() const;
    std::filesystem::path folderPath() const;
    std::filesystem::path patchesPath() const;
    std::filesystem::path mediaPath() const;
    std::vector<std::string> notes() const;

    // Current library state (thread-safe value copies)
    ResolvedLibrary library() const;
    LibraryRef libraryRef() const;
    void setLibraryRef(const LibraryRef& ref);
    std::string libraryStampLine() const;
    std::string readLibrary() const;
    bool writeLibrarySource(const std::string& source);

    // Library management
    nlohmann::json libraryListing() const;
    LibraryRef refForPicking(const std::string& id) const;
    std::string createLibraryNamed(const std::string& name);
    std::string copyLibraryNamed(const std::string& name);
    bool renameLibrary(const std::string& id, const std::string& newName);
    bool deleteLibrary(const std::string& id);

    // @library stamp helpers
    static LibraryRef parseLibraryStamp(const std::string& source);
    static std::string stampLineFor(const ResolvedLibrary& lib);
    static std::string sourceWithStampLine(const std::string& source, const std::string& line);
    static std::string cleanLibraryName(const std::string& raw);

    // Linked patch
    std::string linkedPatch() const;
    void setLinkedPatch(const std::string& name);
    // `known` is the text the caller already read and applies, so an edit made since then is reported.
    // Without one (the file couldn't be read) the first poll that can read the file reports it.
    void setLinkedPatch(const std::string& name, const std::optional<std::string>& known);
    // The link and the text it was last read or written with (none: not read yet), to put back as it was
    // with setLinkedPatch(name, known): an edit made in between is then still reported.
    struct LinkedPatchState {
        std::string name;
        std::optional<std::string> known;
    };
    LinkedPatchState linkedPatchState() const;
    // Whether `text` is the linked file's as last read or written: false once another file is linked, or
    // the file was saved since, so a change reported before that is not applied over it.
    bool linkedTextIs(const std::string& text) const;
    // +1 whenever another file is linked (or none), or the linked file is saved or removed.
    uint64_t linkRevision() const;
    // For onLinkedPatchChanged: whether `text`, reported by the last poll, is still the linked file's. Unlike
    // linkedTextIs, false once another file is linked or the file saved since that poll, even with equal text.
    bool reportedLinkedTextIs(const std::string& text) const;

    // Patches & examples
    std::vector<std::string> patchNames() const;
    bool readPatch(const std::string& name, std::string& out) const;
    bool patchIsMissing(const std::string& name) const;  // gone, and not only locked for a moment
    bool writePatch(const std::string& name, const std::string& source);
    bool createPatch(const std::string& name, const std::string& source);
    bool deletePatch(const std::string& name);  // false, and the file stays, if its copy in history/ fails
    // Saves `source` as a new file named after its title and returns the name, or "" if it couldn't.
    // A file that already holds the same code is used as it is.
    std::string keepPatch(const std::string& source);
    // Makes room for another patch without losing this one: it stays in the linked file if that holds
    // the same code, else it is kept in a new one, and nothing is linked afterwards, so the next save
    // can't reach it. Returns the file's name, or "" (and changes nothing) if it couldn't be saved.
    std::string setPatchAside(const std::string& source);

    nlohmann::json examples() const;
    nlohmann::json otherExamples() const;
    nlohmann::json starterKinds() const;
    bool readExample(const std::string& name, const std::string& libraryId, std::string& out, LibraryRef* switchTo = nullptr) const;
    bool readStarter(const std::string& kind, std::string& out) const;
    // Whether the code is one of the current library's examples, unchanged.
    bool isExample(const std::string& source) const;
    static std::string titleOfExample(const std::string& source, const std::string& fileName);
    static std::string needsOfSource(const std::string& source);
    static bool isValidFileName(const std::string& name);
    static bool isValidPatchPath(const std::string& path);
    static bool isValidMediaName(const std::string& name);

    // History snapshots
    std::string snapshotPatch(const std::string& name) const;
    std::string snapshotLibrary() const;
    std::vector<std::string> versionsForFile(const std::string& file) const;
    bool readVersion(const std::string& file, const std::string& versionName, std::string& out) const;

    // Media audio decoding/encoding (thread-safe)
    std::vector<std::string> mediaNames() const;
    bool readMedia(const std::string& name, MediaBuffer& out, std::string& err) const;
    bool writeMedia(const std::string& name, const std::vector<std::vector<float>>& channels,
                    uint32_t frames, double sampleRate, std::string& err);

    // From a timer on the main thread: looks for edits made outside.
    void pollChanges(uint64_t everyMs = 1500);  // does nothing when the last one was less than that ago

    // Callbacks (invoked outside mu_ lock during pollChanges)
    std::function<void(const std::string& source)> onLibraryChanged;
    std::function<void()> onLibraryListChanged;
    // `removed`: the file is gone, and was unlinked by the poll that saw it; `text` is then the file's name.
    // Else `text` is the file's new content.
    std::function<void(const std::string& text, bool removed)> onLinkedPatchChanged;
    std::function<void()> onPatchListChanged;
    std::function<void(const std::vector<std::string>& names, const std::vector<std::string>& changed)> onMediaChanged;

    // Utilities
    static bool readTextFile(const std::filesystem::path& p, std::string& out);
    // `replace` false: fails if the file exists, also when another instance makes it at the same moment.
    static bool writeTextFile(const std::filesystem::path& p, const std::string& text, bool replace = true);
    static std::string fingerprintShort(const std::filesystem::path& dir);

private:
    ResolvedLibrary resolveLibraryLocked(const LibraryRef& ref) const;
    ResolvedLibrary makeFrozenResolved(const std::string& id, const std::string& fp,
                                       const std::filesystem::path& folder,
                                       const std::string& fallbackName,
                                       const std::string& note) const;
    void installBundledDefaultLocked();
    std::string addLibraryLocked(const std::string& name, const std::filesystem::path& from);
    void refreshSnapshotsLocked();
    std::filesystem::path patchPathForLocked(const std::string& name) const;
    std::string stemForFileLocked(const std::string& file) const;
    std::string saveSnapshotLocked(const std::string& stem, const std::string& content) const;
    std::vector<std::string> cachedTopLevelNamesLocked(const std::filesystem::path& libraryJs) const;
    std::vector<std::string> exampleFileNamesLocked() const;
    std::string libraryDirsSignatureLocked() const;

    mutable std::recursive_mutex mu_;
    std::filesystem::path root_;
    std::filesystem::path bundledDefault_;
    std::filesystem::path emptyLibrary_;
    bool available_ = false;
    std::string defaultFp_;
    std::vector<std::string> notes_;

    LibraryRef libraryRef_;
    ResolvedLibrary library_;
    std::string linkedPatch_;

    // Change detection caches
    std::string lastLibraryContent_;
    std::optional<std::string> lastLinkedContent_;  // none: not read yet
    uint64_t linkRev_ = 0;
    uint64_t reportedLinkRev_ = UINT64_MAX;  // linkRev_ when the poll last reported an edit
    std::vector<std::string> lastPatchNames_;
    std::vector<std::string> lastExampleNames_;
    std::string lastLibraryListSig_;
    std::unordered_map<std::string, std::string> lastMediaStamps_;
    uint64_t lastPollMs_ = 0;

    struct CachedNames {
        std::string stamp;
        std::vector<std::string> names;
    };
    mutable std::unordered_map<std::string, CachedNames> nameCache_;
};

} // namespace up
