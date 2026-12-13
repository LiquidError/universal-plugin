#ifndef _CRT_SECURE_NO_WARNINGS
#define _CRT_SECURE_NO_WARNINGS
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif

#include "UPFileSyncWin.h"
#include "UPFingerprint.h"
#include "UPWinUtils.h"

#include <windows.h>
#include <shlobj.h>
#include <rpc.h>

#pragma comment(lib, "rpcrt4.lib")

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <iomanip>
#include <regex>
#include <set>
#include <sstream>

namespace fs = std::filesystem;
using json = nlohmann::json;

namespace up {

static std::string makeUuidLower() {
    UUID uuid{};
    UuidCreate(&uuid);
    RPC_CSTR str = nullptr;
    UuidToStringA(&uuid, &str);
    std::string out = str ? reinterpret_cast<const char*>(str) : "00000000-0000-0000-0000-000000000000";
    if (str) RpcStringFreeA(&str);
    for (auto& c : out) if (c >= 'A' && c <= 'Z') c = char(c - 'A' + 'a');
    return out;
}

static fs::path userMusicUniversalPluginDir() {
    PWSTR musicPath = nullptr;
    if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_Music, KF_FLAG_CREATE, nullptr, &musicPath)) && musicPath) {
        fs::path p(musicPath);
        CoTaskMemFree(musicPath);
        return p / "Universal Plug-In";
    }
    const char* up = std::getenv("USERPROFILE");
    if (up && *up) return fs::path(up) / "Music" / "Universal Plug-In";
    return {};
}

static std::string sanitizeBackupSlug(const std::string& raw) {
    std::string out;
    out.reserve(32);
    for (unsigned char c : raw) {
        if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == ' ') {
            out.push_back((char)c);
            if (out.size() >= 32) break;
        }
    }
    out = trimStr(out);
    return out.empty() ? "library" : out;
}

json LibraryRef::toJson(const std::string& name) const {
    json j = json::object();
    j["id"] = isValidLibraryId(id) ? id : "default";
    if (isHex12(fp)) j["fp"] = fp;
    if (!name.empty()) j["name"] = name;
    return j;
}

LibraryRef LibraryRef::fromJson(const json& j) {
    LibraryRef r;
    if (!j.is_object()) return r;
    if (j.contains("id") && j["id"].is_string()) {
        std::string cand = j["id"].get<std::string>();
        if (isValidLibraryId(cand)) r.id = std::move(cand);
    }
    if (j.contains("fp") && j["fp"].is_string()) {
        std::string cand = j["fp"].get<std::string>();
        if (isHex12(cand)) r.fp = std::move(cand);
    }
    return r;
}

bool FileSyncWin::readTextFile(const fs::path& p, std::string& out) {
    std::string raw;
    if (!readWholeFile(p, raw)) return false;
    out = normalizeLF(ensureUtf8(raw));
    return true;
}

// Whether the file is gone, and not only locked by another program for a moment.
static bool isMissing(const fs::path& p) {
    std::error_code ec;
    return !fs::exists(p, ec) && !ec;
}

bool FileSyncWin::writeTextFile(const fs::path& p, const std::string& text, bool replace) {
    std::error_code ec;
    fs::create_directories(p.parent_path(), ec);
    fs::path tmp = stagingPathFor(p);
    {
        std::ofstream f(tmp, std::ios::binary | std::ios::trunc);
        if (!f) return false;
        f.write(text.data(), (std::streamsize)text.size());
        f.close();
        if (!f) {
            fs::remove(tmp, ec);
            return false;
        }
    }
    if (moveIntoPlace(tmp, p, replace)) return true;
    fs::remove(tmp, ec);
    return false;
}

std::string FileSyncWin::fingerprintShort(const fs::path& dir) {
    char hex[65] = {0};
    if (UPFingerprintFolder(pathToUtf8(dir).c_str(), hex) != 0) return {};
    return std::string(hex, UP_FINGERPRINT_SHORT);
}

static bool copyDirRecursive(const fs::path& src, const fs::path& dst, bool skipMeta = false,
                             fs::copy_options existing = fs::copy_options::overwrite_existing) {
    std::error_code ec;
    if (!fs::exists(src, ec)) return false;
    fs::create_directories(dst, ec);
    if (ec) return false;
    fs::directory_iterator entries(src, ec);
    if (ec) return false;
    for (auto& ent : entries) {
        auto name = pathToUtf8(ent.path().filename());
        if (!name.empty() && name[0] == '.') continue;
        if (skipMeta && (name == "name.txt" || name == "origin.txt")) continue;
        if (ent.is_symlink(ec)) continue;
        auto target = dst / ent.path().filename();
        if (ent.is_directory(ec)) {
            if (!copyDirRecursive(ent.path(), target, false, existing)) return false;
        } else if (ent.is_regular_file(ec)) {
            fs::copy_file(ent.path(), target, existing, ec);
            if (ec) return false;
        }
    }
    return true;
}

static std::string readNameTxt(const fs::path& dir, const std::string& fallback) {
    std::string s;
    if (FileSyncWin::readTextFile(dir / "name.txt", s)) {
        s = trimStr(s);
        if (!s.empty()) return s;
    }
    return fallback;
}

static fs::path newestVersionDir(const fs::path& versionsBase) {
    std::error_code ec;
    if (!fs::exists(versionsBase, ec)) return {};
    fs::path best;
    fs::file_time_type bestTime{};
    bool hasBest = false;
    for (auto& ent : fs::directory_iterator(versionsBase, ec)) {
        if (!ent.is_directory(ec) || ent.is_symlink(ec)) continue;
        auto fn = pathToUtf8(ent.path().filename());
        if (!isHex12(fn)) continue;
        auto t = ent.last_write_time(ec);
        if (!hasBest || t > bestTime) {
            best = ent.path();
            bestTime = t;
            hasBest = true;
        }
    }
    return best;
}

FileSyncWin::FileSyncWin(const fs::path& bundledDefaultDir,
                         const fs::path& emptyLibraryDir,
                         const fs::path& rootOverride)
    : bundledDefault_(bundledDefaultDir), emptyLibrary_(emptyLibraryDir) {
    root_ = rootOverride.empty() ? userMusicUniversalPluginDir() : rootOverride;
    if (root_.empty()) {
        available_ = false;
        return;
    }
    std::error_code ec;
    fs::create_directories(root_ / "libraries", ec);
    fs::create_directories(root_ / "library-versions", ec);
    fs::create_directories(root_ / "patches", ec);
    fs::create_directories(root_ / "media", ec);
    fs::create_directories(root_ / "history", ec);
    fs::create_directories(root_ / "backups", ec);
    available_ = fs::exists(root_, ec);

    if (available_) {
        installBundledDefaultLocked();
        libraryRef_ = LibraryRef{"default", ""};
        library_ = resolveLibraryLocked(libraryRef_);
        refreshSnapshotsLocked();
    }
}

bool FileSyncWin::available() const { std::lock_guard<std::recursive_mutex> lk(mu_); return available_; }
fs::path FileSyncWin::folderPath() const { std::lock_guard<std::recursive_mutex> lk(mu_); return root_; }
fs::path FileSyncWin::patchesPath() const { std::lock_guard<std::recursive_mutex> lk(mu_); return root_ / "patches"; }
fs::path FileSyncWin::mediaPath() const { std::lock_guard<std::recursive_mutex> lk(mu_); return root_ / "media"; }
std::vector<std::string> FileSyncWin::notes() const { std::lock_guard<std::recursive_mutex> lk(mu_); return notes_; }
ResolvedLibrary FileSyncWin::library() const { std::lock_guard<std::recursive_mutex> lk(mu_); return library_; }
LibraryRef FileSyncWin::libraryRef() const { std::lock_guard<std::recursive_mutex> lk(mu_); return libraryRef_; }
std::string FileSyncWin::linkedPatch() const { std::lock_guard<std::recursive_mutex> lk(mu_); return linkedPatch_; }

void FileSyncWin::installBundledDefaultLocked() {
    std::error_code ec;
    if (!fs::exists(bundledDefault_, ec)) return;
    defaultFp_ = fingerprintShort(bundledDefault_);
    if (defaultFp_.empty()) return;

    const fs::path versions = root_ / "library-versions" / "default", dst = versions / defaultFp_;
    if (fs::exists(dst, ec)) {
        // An earlier version copied straight into place, so a copy that stopped halfway can be there.
        if (fingerprintShort(dst) != defaultFp_) copyDirRecursive(bundledDefault_, dst, false, fs::copy_options::skip_existing);
        return;
    }
    const fs::path staging = stagingPathFor(dst);
    if (copyDirRecursive(bundledDefault_, staging, false) &&
        writeTextFile(staging / "name.txt", "Default\n") &&
        writeTextFile(staging / "origin.txt", "shipped with Universal Plug-In (Windows)\n")) {
        if (moveIntoPlace(staging, dst, false)) notes_.push_back("installed default library version " + defaultFp_);
    }
    fs::remove_all(staging, ec);  // what is left if it failed, or another instance was first
}

ResolvedLibrary FileSyncWin::makeFrozenResolved(const std::string& id, const std::string& fp,
                                                const fs::path& folder,
                                                const std::string& fallbackName,
                                                const std::string& note) const {
    ResolvedLibrary r;
    r.ref = LibraryRef{id, fp};
    r.folder = folder;
    r.name = readNameTxt(folder, fallbackName);
    r.yours = false;
    r.editable = false;
    readTextFile(folder / "origin.txt", r.origin);
    r.origin = trimStr(r.origin);
    r.note = note;
    return r;
}

ResolvedLibrary FileSyncWin::resolveLibraryLocked(const LibraryRef& ref) const {
    std::error_code ec;
    auto resolveDefault = [&](const std::string& note) {
        fs::path folder;
        std::string fp = defaultFp_;
        if (!fp.empty()) folder = root_ / "library-versions" / "default" / fp;
        if (folder.empty() || !fs::exists(folder, ec)) {
            folder = newestVersionDir(root_ / "library-versions" / "default");
            if (!folder.empty()) fp = pathToUtf8(folder.filename());
        }
        if (folder.empty() || !fs::exists(folder, ec)) {
            folder = bundledDefault_;
            fp = defaultFp_;
        }
        return makeFrozenResolved("default", fp, folder, "Default", note);
    };

    if (ref.id.empty() || ref.id == "default") {
        if (isHex12(ref.fp)) {
            fs::path vf = root_ / "library-versions" / "default" / ref.fp;
            if (fs::exists(vf, ec)) return makeFrozenResolved("default", ref.fp, vf, "Default", "");
            return resolveDefault("asks for a version of the default library this plug-in doesn't have \u2014 using the current one");
        }
        return resolveDefault("");
    }

    // Strict UUID validation: blocks path traversal ("../"), UNC paths ("\\host\share"), drive prefixes
    if (!isStrictUuidLower(ref.id)) {
        return resolveDefault("ignored invalid library identifier \u2014 using Default");
    }

    fs::path liveDir = root_ / "libraries" / ref.id;
    if (fs::exists(liveDir, ec) && fs::is_directory(liveDir, ec) && !fs::is_symlink(liveDir, ec)) {
        if (isHex12(ref.fp) && fingerprintShort(liveDir) != ref.fp) {
            fs::path vf = root_ / "library-versions" / ref.id / ref.fp;
            if (fs::exists(vf, ec)) return makeFrozenResolved(ref.id, ref.fp, vf, ref.id, "");
        }
        ResolvedLibrary r;
        r.ref = LibraryRef{ref.id, ""};
        r.folder = liveDir;
        r.name = readNameTxt(liveDir, "My library");
        r.yours = true;
        r.editable = true;
        return r;
    }

    if (isHex12(ref.fp)) {
        fs::path vf = root_ / "library-versions" / ref.id / ref.fp;
        if (fs::exists(vf, ec)) return makeFrozenResolved(ref.id, ref.fp, vf, ref.id, "");
    }
    fs::path nv = newestVersionDir(root_ / "library-versions" / ref.id);
    if (!nv.empty()) {
        return makeFrozenResolved(ref.id, pathToUtf8(nv.filename()), nv, ref.id,
                                  "using newest installed version of this library");
    }

    return resolveDefault("could not find requested library \u2014 using Default");
}

void FileSyncWin::setLibraryRef(const LibraryRef& ref) {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    LibraryRef clean;
    clean.id = isValidLibraryId(ref.id) ? ref.id : "default";
    if (isHex12(ref.fp)) clean.fp = ref.fp;
    libraryRef_ = clean;
    library_ = resolveLibraryLocked(libraryRef_);
    lastLibraryContent_.clear();  // the previous library's
    lastLibraryContent_ = readLibrary();
    lastExampleNames_ = exampleFileNamesLocked();
}

std::string FileSyncWin::stampLineFor(const ResolvedLibrary& lib) {
    if (lib.ref.fp.empty()) return "// @library: " + lib.ref.id + " (" + lib.name + ")";
    return "// @library: " + lib.ref.id + " " + lib.ref.fp + " (" + lib.name + ")";
}

std::string FileSyncWin::libraryStampLine() const {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    if (library_.ref.id == libraryRef_.id) return stampLineFor(library_);
    // Its library isn't there now. The patch goes on asking for it, so it's used again once it's back.
    return "// @library: " + libraryRef_.id + (libraryRef_.fp.empty() ? "" : " " + libraryRef_.fp) + " (not found)";
}

LibraryRef FileSyncWin::parseLibraryStamp(const std::string& source) {
    std::istringstream ss(source);
    std::string line;
    int scanned = 0;
    while (std::getline(ss, line) && scanned < 20) {
        scanned++;
        std::string t = trimStr(line);
        if (t.empty()) continue;
        if (t.rfind("//", 0) != 0) break;
        std::smatch m;
        static const std::regex re(R"(^//\s*@library:\s*([a-z0-9-]+)(?:\s+([0-9a-f]{12}))?(?:\s*\(.*\))?\s*$)");
        if (std::regex_match(t, m, re)) {
            LibraryRef r;
            std::string candId = m[1].str();
            if (!isValidLibraryId(candId)) return {};
            r.id = std::move(candId);
            if (m[2].matched && isHex12(m[2].str())) r.fp = m[2].str();
            return r;
        }
    }
    return {};
}

std::string FileSyncWin::sourceWithStampLine(const std::string& source, const std::string& line) {
    if (line.empty()) return source;
    std::string norm = normalizeLF(source);
    std::istringstream ss(norm);
    std::vector<std::string> lines;
    std::string l;
    while (std::getline(ss, l)) lines.push_back(l);

    static const std::regex re(R"(^\s*//\s*@library:.*$)");
    std::vector<std::string> out;
    out.push_back(line);
    bool inLeading = true;
    for (const auto& cur : lines) {
        std::string t = trimStr(cur);
        if (inLeading) {
            if (std::regex_match(cur, re)) continue;
            if (!t.empty() && t.rfind("//", 0) != 0) inLeading = false;
        }
        out.push_back(cur);
    }
    std::ostringstream res;
    for (const auto& o : out) res << o << '\n';
    return res.str();
}

std::string FileSyncWin::cleanLibraryName(const std::string& raw) {
    std::string s = trimStr(raw);
    if (s.empty() || s.size() > 60) return {};
    for (unsigned char c : s) {
        if (c < 0x20 || c == 0x7f || c == '/' || c == '\\' || c == ':' || c == '*' || c == '?' || c == '"' || c == '<' || c == '>' || c == '|')
            return {};
    }
    if (s == "." || s == ".." || s.find("..") != std::string::npos) return {};
    return s;
}

std::string FileSyncWin::readLibrary() const {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    std::string s;
    return readTextFile(library_.codePath(), s) ? s : lastLibraryContent_;
}

bool FileSyncWin::writeLibrarySource(const std::string& source) {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    if (!available_ || !library_.editable) return false;
    std::string norm = normalizeLF(source);
    if (!writeTextFile(library_.codePath(), norm)) return false;
    lastLibraryContent_ = norm;
    return true;
}

std::vector<std::string> FileSyncWin::cachedTopLevelNamesLocked(const fs::path& libraryJs) const {
    std::error_code ec;
    auto sz = fs::file_size(libraryJs, ec);
    if (ec) return {};
    auto mt = fs::last_write_time(libraryJs, ec).time_since_epoch().count();
    std::string key = pathToUtf8(libraryJs);
    std::string stamp = std::to_string(sz) + ":" + std::to_string(mt);
    auto it = nameCache_.find(key);
    if (it != nameCache_.end() && it->second.stamp == stamp) return it->second.names;

    std::string src;
    if (!readTextFile(libraryJs, src)) return {};
    static const std::regex re(R"((?:^|\n)(?:class|const|let|var|function\*?|async\s+function)\s+([A-Za-z_$][\w$]*))");
    std::vector<std::string> out;
    std::set<std::string> seen;
    for (auto m = std::sregex_iterator(src.begin(), src.end(), re); m != std::sregex_iterator(); ++m) {
        auto name = (*m)[1].str();
        if (seen.insert(name).second) out.push_back(name);
    }
    nameCache_[key] = CachedNames{stamp, out};
    return out;
}

json FileSyncWin::libraryListing() const {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    json list = json::array();
    if (!available_) return list;
    std::error_code ec;

    struct Entry { std::string id, name; bool yours; fs::path folder; };
    std::vector<Entry> yoursList;
    for (auto& ent : fs::directory_iterator(root_ / "libraries", ec)) {
        if (!ent.is_directory(ec) || ent.is_symlink(ec)) continue;
        auto id = pathToUtf8(ent.path().filename());
        if (!isStrictUuidLower(id)) continue;
        yoursList.push_back({id, readNameTxt(ent.path(), id), true, ent.path()});
    }
    std::sort(yoursList.begin(), yoursList.end(), [](const Entry& a, const Entry& b) {
        return a.name < b.name;
    });

    auto pushEntry = [&](const Entry& e) {
        list.push_back({
            {"id", e.id},
            {"name", e.name},
            {"yours", e.yours},
            {"names", cachedTopLevelNamesLocked(e.folder / "library.js")}
        });
    };

    for (const auto& e : yoursList) pushEntry(e);

    ResolvedLibrary def = resolveLibraryLocked(LibraryRef{"default", ""});
    if (!def.folder.empty()) pushEntry({"default", def.name, false, def.folder});

    std::vector<Entry> otherFrozen;
    for (auto& ent : fs::directory_iterator(root_ / "library-versions", ec)) {
        if (!ent.is_directory(ec) || ent.is_symlink(ec)) continue;
        auto id = pathToUtf8(ent.path().filename());
        if (!isStrictUuidLower(id)) continue;
        if (fs::exists(root_ / "libraries" / id, ec)) continue;
        auto nv = newestVersionDir(ent.path());
        if (!nv.empty()) otherFrozen.push_back({id, readNameTxt(nv, id), false, nv});
    }
    std::sort(otherFrozen.begin(), otherFrozen.end(), [](const Entry& a, const Entry& b) {
        return a.name < b.name;
    });
    for (const auto& e : otherFrozen) pushEntry(e);
    return list;
}

LibraryRef FileSyncWin::refForPicking(const std::string& id) const {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    if (id == "default") return LibraryRef{"default", ""};
    if (!isStrictUuidLower(id)) return {};
    std::error_code ec;
    if (fs::exists(root_ / "libraries" / id, ec)) return LibraryRef{id, ""};
    auto nv = newestVersionDir(root_ / "library-versions" / id);
    if (!nv.empty()) return LibraryRef{id, pathToUtf8(nv.filename())};
    return {};
}

std::string FileSyncWin::createLibraryNamed(const std::string& rawName) {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    if (!available_) return {};
    std::string name = cleanLibraryName(rawName);
    if (name.empty()) return {};
    std::error_code ec;
    return addLibraryLocked(name, fs::exists(emptyLibrary_, ec) ? emptyLibrary_ : fs::path());
}

// The folder gets its place only when everything is in it. `from` empty: a library with nothing in it.
std::string FileSyncWin::addLibraryLocked(const std::string& name, const fs::path& from) {
    const std::string id = makeUuidLower();
    const fs::path dst = root_ / "libraries" / id, staging = stagingPathFor(dst);
    std::error_code ec;
    bool ok = from.empty() ? writeTextFile(staging / "library.js", "// " + name + "\n") : copyDirRecursive(from, staging, true);
    ok = ok && writeTextFile(staging / "name.txt", name + "\n");
    if (ok) {
        fs::create_directories(staging / "examples", ec);
        ok = moveIntoPlace(staging, dst, false);
    }
    if (!ok) fs::remove_all(staging, ec);
    return ok ? id : "";
}

std::string FileSyncWin::copyLibraryNamed(const std::string& rawName) {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    if (!available_) return {};
    std::string name = cleanLibraryName(rawName);
    if (name.empty()) return {};
    return addLibraryLocked(name, library_.folder);
}

bool FileSyncWin::renameLibrary(const std::string& id, const std::string& rawName) {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    if (!available_ || !isStrictUuidLower(id)) return false;
    std::string name = cleanLibraryName(rawName);
    if (name.empty()) return false;
    fs::path dir = root_ / "libraries" / id;
    std::error_code ec;
    if (!fs::exists(dir, ec) || fs::is_symlink(dir, ec)) return false;
    if (!writeTextFile(dir / "name.txt", name + "\n")) return false;
    if (library_.ref.id == id && library_.yours) library_.name = name;
    return true;
}

bool FileSyncWin::deleteLibrary(const std::string& id) {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    if (!available_ || !isStrictUuidLower(id)) return false;
    fs::path dir = root_ / "libraries" / id;
    std::error_code ec;
    if (!fs::exists(dir, ec) || fs::is_symlink(dir, ec)) return false;

    fs::path backupDir = root_ / "backups" / "deleted libraries";
    fs::create_directories(backupDir, ec);
    std::string slug = sanitizeBackupSlug(readNameTxt(dir, id));
    fs::path dst = backupDir / (slug + "-" + id.substr(0, 8));
    if (fs::exists(dst, ec)) {
        dst = backupDir / (slug + "-" + id);
    }

    // Moved whole or left alone: copying and then deleting could stop halfway at a file that's in use.
    if (!moveIntoPlace(dir, dst, false)) return false;
    if (library_.ref.id == id) {
        setLibraryRef(LibraryRef{"default", ""});
    }
    return true;
}

void FileSyncWin::setLinkedPatch(const std::string& name) {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    std::string now;
    const bool read = readPatch(name, now);
    setLinkedPatch(name, read ? std::optional<std::string>(std::move(now)) : std::nullopt);
}

void FileSyncWin::setLinkedPatch(const std::string& name, const std::optional<std::string>& known) {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    linkedPatch_ = name;
    linkRev_++;
    lastLinkedContent_.reset();
    if (known) lastLinkedContent_ = normalizeLF(ensureUtf8(*known));  // as readPatch returns it
}

FileSyncWin::LinkedPatchState FileSyncWin::linkedPatchState() const {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    return {linkedPatch_, lastLinkedContent_};
}

bool FileSyncWin::linkedTextIs(const std::string& text) const {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    return !linkedPatch_.empty() && lastLinkedContent_ == text;
}

uint64_t FileSyncWin::linkRevision() const {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    return linkRev_;
}

bool FileSyncWin::reportedLinkedTextIs(const std::string& text) const {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    return reportedLinkRev_ == linkRev_ && linkedTextIs(text);
}

bool FileSyncWin::isValidFileName(const std::string& name) {
    if (name.size() < 4 || name.size() > 80) return false;
    if (name.rfind(".js") != name.size() - 3) return false;
    if (name[0] == '.') return false;
    for (unsigned char c : name) {
        if (c < 0x20 || c == '/' || c == '\\' || c == ':' || c == '*' || c == '?' || c == '"' || c == '<' || c == '>' || c == '|')
            return false;
    }
    return true;
}

bool FileSyncWin::isValidPatchPath(const std::string& path) {
    if (path.rfind("examples/", 0) == 0) return isValidFileName(path.substr(9));
    return isValidFileName(path);
}

bool FileSyncWin::isValidMediaName(const std::string& name) {
    if (name.empty() || name.size() > 120 || name[0] == '.') return false;
    if (name.find("..") != std::string::npos) return false;
    for (unsigned char c : name) {
        if (c < 0x20 || c == '/' || c == '\\' || c == ':' || c == '*' || c == '?' || c == '"' || c == '<' || c == '>' || c == '|')
            return false;
    }
    return true;
}

fs::path FileSyncWin::patchPathForLocked(const std::string& name) const {
    if (name.rfind("examples/", 0) == 0) {
        return library_.examplesPath() / pathFromUtf8(name.substr(9));
    }
    return root_ / "patches" / pathFromUtf8(name);
}

std::vector<std::string> FileSyncWin::patchNames() const {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    std::vector<std::string> out;
    if (!available_) return out;
    std::error_code ec;
    for (auto& ent : fs::directory_iterator(root_ / "patches", ec)) {
        if (!ent.is_regular_file(ec) || ent.is_symlink(ec)) continue;
        auto fn = pathToUtf8(ent.path().filename());
        if (isValidFileName(fn)) out.push_back(fn);
    }
    std::sort(out.begin(), out.end());
    return out;
}

bool FileSyncWin::patchIsMissing(const std::string& name) const {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    return !available_ || !isValidPatchPath(name) || isMissing(patchPathForLocked(name));
}

bool FileSyncWin::readPatch(const std::string& name, std::string& out) const {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    if (!available_ || !isValidPatchPath(name)) return false;
    return readTextFile(patchPathForLocked(name), out);
}

bool FileSyncWin::writePatch(const std::string& name, const std::string& source) {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    if (!available_ || !isValidPatchPath(name)) return false;
    // Block writing into frozen library examples/
    if (name.rfind("examples/", 0) == 0 && !library_.editable) return false;
    std::string norm = normalizeLF(source);
    if (!writeTextFile(patchPathForLocked(name), norm)) return false;
    if (name == linkedPatch_) {
        lastLinkedContent_ = norm;
        linkRev_++;
    }
    return true;
}

bool FileSyncWin::createPatch(const std::string& name, const std::string& source) {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    if (!available_ || !isValidFileName(name)) return false;
    fs::path p = root_ / "patches" / pathFromUtf8(name);
    std::error_code ec;
    if (fs::exists(p, ec)) return false;
    std::string norm = normalizeLF(source);
    if (!writeTextFile(p, norm, false)) return false;  // another instance may have made it since
    if (name == linkedPatch_) {
        lastLinkedContent_ = norm;
        linkRev_++;
    }
    return true;
}

std::string FileSyncWin::keepPatch(const std::string& source) {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    if (!available_) return {};
    std::string title;
    for (char c : titleOfExample(source, "My patch.js")) {
        bool bad = static_cast<unsigned char>(c) < 0x20 || std::strchr("/\\:*?\"<>|", c) != nullptr;
        title += bad ? ' ' : c;
    }
    // Leave room for a number and ".js" in the 80 bytes a name may have, without half a character.
    size_t len = std::min<size_t>(title.size(), 60);
    while (len > 0 && len < title.size() && (static_cast<unsigned char>(title[len]) & 0xC0) == 0x80) len--;
    title = trimStr(title.substr(0, len));
    if (title.empty() || title[0] == '.') title = "My patch";

    const std::string norm = normalizeLF(source);
    for (int n = 1; n < 1000; n++) {
        std::string name = title + (n > 1 ? " " + std::to_string(n) : "") + ".js", existing;
        if (createPatch(name, source)) return name;
        if (readPatch(name, existing) && normalizeLF(existing) == norm) return name;
        if (isMissing(root_ / "patches" / pathFromUtf8(name))) return {};  // can't write there at all
    }
    return {};
}

std::string FileSyncWin::setPatchAside(const std::string& source) {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    std::string onDisk;
    bool inFile = !linkedPatch_.empty() && readPatch(linkedPatch_, onDisk) && normalizeLF(onDisk) == normalizeLF(source);
    std::string kept = inFile ? linkedPatch_ : keepPatch(source);
    if (!kept.empty()) setLinkedPatch("");
    return kept;
}

bool FileSyncWin::deletePatch(const std::string& name) {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    if (!available_ || !isValidFileName(name)) return false;
    if (snapshotPatch(name).empty()) return false;  // it could not be brought back
    std::error_code ec;
    bool ok = fs::remove(root_ / "patches" / pathFromUtf8(name), ec);
    if (ok && linkedPatch_ == name) {
        linkedPatch_.clear();
        lastLinkedContent_.reset();
        linkRev_++;
    }
    return ok;
}

std::string FileSyncWin::titleOfExample(const std::string& source, const std::string& fileName) {
    std::istringstream ss(source);
    std::string line;
    while (std::getline(ss, line)) {
        std::string t = trimStr(line);
        if (t.empty()) continue;
        if (t.rfind("//", 0) != 0) break;
        if (t.find("@library:") != std::string::npos) continue;
        std::string body = trimStr(t.substr(2));
        auto dash = body.find(" \xE2\x80\x94 ");
        if (dash != std::string::npos) body = trimStr(body.substr(0, dash));
        if (!body.empty() && body.back() == '.') body.pop_back();
        if (!body.empty()) return body;
    }
    if (fileName.size() > 3 && fileName.rfind(".js") == fileName.size() - 3)
        return fileName.substr(0, fileName.size() - 3);
    return fileName;
}

std::string FileSyncWin::needsOfSource(const std::string& source) {
    bool needsMidi = source.find("onMidi") != std::string::npos ||
                     source.find("new Synth") != std::string::npos ||
                     source.find("midiCount") != std::string::npos;
    bool needsAudio = source.find("input(") != std::string::npos ||
                      source.find("inputs[") != std::string::npos;
    if (needsMidi && needsAudio) return "midi audio";
    if (needsMidi) return "midi";
    if (needsAudio) return "audio";
    return "";
}

static json listExamplesInDir(const fs::path& dir) {
    json arr = json::array();
    std::error_code ec;
    if (!fs::exists(dir, ec)) return arr;
    std::vector<fs::path> files;
    for (auto& ent : fs::directory_iterator(dir, ec)) {
        if (!ent.is_regular_file(ec) || ent.is_symlink(ec)) continue;
        auto fn = pathToUtf8(ent.path().filename());
        if (FileSyncWin::isValidFileName(fn)) files.push_back(ent.path());
    }
    std::sort(files.begin(), files.end(), [](const fs::path& a, const fs::path& b) {
        return pathToUtf8(a.filename()) < pathToUtf8(b.filename());
    });
    for (const auto& f : files) {
        auto fn = pathToUtf8(f.filename());
        std::string src;
        FileSyncWin::readTextFile(f, src);
        arr.push_back({
            {"name", fn},
            {"title", FileSyncWin::titleOfExample(src, fn)},
            {"needs", FileSyncWin::needsOfSource(src)}
        });
    }
    return arr;
}

std::vector<std::string> FileSyncWin::exampleFileNamesLocked() const {
    std::vector<std::string> out;
    std::error_code ec;
    auto dir = library_.examplesPath();
    if (!fs::exists(dir, ec)) return out;
    for (auto& ent : fs::directory_iterator(dir, ec)) {
        if (!ent.is_regular_file(ec) || ent.is_symlink(ec)) continue;
        auto fn = pathToUtf8(ent.path().filename());
        if (isValidFileName(fn)) out.push_back(fn);
    }
    std::sort(out.begin(), out.end());
    return out;
}

json FileSyncWin::examples() const {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    return listExamplesInDir(library_.examplesPath());
}

json FileSyncWin::otherExamples() const {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    json out = json::array();
    if (!available_) return out;
    auto listing = libraryListing();
    for (const auto& item : listing) {
        std::string id = item["id"].get<std::string>();
        if (id == library_.ref.id) continue;
        LibraryRef ref = refForPicking(id);
        ResolvedLibrary rl = resolveLibraryLocked(ref);
        json exs = listExamplesInDir(rl.examplesPath());
        if (!exs.empty()) {
            out.push_back({{"id", id}, {"name", rl.name}, {"examples", exs}});
        }
    }
    return out;
}

json FileSyncWin::starterKinds() const {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    std::error_code ec;
    return {
        {"sound", fs::exists(library_.folder / "new-sound.js", ec)},
        {"synth", fs::exists(library_.folder / "new-synth.js", ec)},
        {"effect", fs::exists(library_.folder / "new-effect.js", ec)}
    };
}

bool FileSyncWin::readExample(const std::string& name, const std::string& libraryId,
                              std::string& out, LibraryRef* switchTo) const {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    if (!isValidFileName(name)) return false;
    ResolvedLibrary rl = library_;
    if (!libraryId.empty() && libraryId != library_.ref.id) {
        if (!isValidLibraryId(libraryId)) return false;
        LibraryRef ref = refForPicking(libraryId);
        if (ref.empty()) return false;
        rl = resolveLibraryLocked(ref);
        if (switchTo) *switchTo = ref;
    }
    return readTextFile(rl.examplesPath() / pathFromUtf8(name), out);
}

bool FileSyncWin::readStarter(const std::string& kind, std::string& out) const {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    if (kind != "sound" && kind != "synth" && kind != "effect") return false;
    return readTextFile(library_.folder / ("new-" + kind + ".js"), out);
}

bool FileSyncWin::isExample(const std::string& source) const {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    const std::string line = libraryStampLine(), wanted = sourceWithStampLine(source, line);
    for (const auto& name : exampleFileNamesLocked()) {
        std::string code;
        if (readTextFile(library_.examplesPath() / pathFromUtf8(name), code) && sourceWithStampLine(code, line) == wanted)
            return true;
    }
    return false;
}

// The folder in history/ of a patch's versions. A library's are in "library-<id>", so a patch whose name
// would give the same folder (Windows ignores case, and spaces and dots at the end) gets one inside it
// instead, which the library's list doesn't show. An example's are in "examples/<library id>/<name>":
// a folder inside another is never listed as a version, and no patch's name has a slash.
static std::string historyStemForPatch(const std::string& name, const std::string& libraryId) {
    std::string n = name;
    const bool example = n.rfind("examples/", 0) == 0;
    if (example) n = n.substr(9);
    if (n.size() > 3 && n.rfind(".js") == n.size() - 3) n = n.substr(0, n.size() - 3);
    if (example) return "examples/" + libraryId + "/" + n;
    std::string folder = n.substr(0, n.find_last_not_of(" .") + 1);
    for (auto& c : folder) if (c >= 'A' && c <= 'Z') c = char(c - 'A' + 'a');
    if (folder.rfind("library-", 0) == 0 && isValidLibraryId(folder.substr(8))) return folder + "/patch";
    return n;
}

std::string FileSyncWin::stemForFileLocked(const std::string& file) const {
    if (file == "library") return "library-" + library_.ref.id;
    if (linkedPatch_.empty()) return {};
    return historyStemForPatch(linkedPatch_, library_.ref.id);
}

std::string FileSyncWin::saveSnapshotLocked(const std::string& stem, const std::string& content) const {
    if (!available_ || stem.empty()) return {};
    auto now = std::chrono::system_clock::now();
    auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()) % 1000;
    std::time_t tt = std::chrono::system_clock::to_time_t(now);
    std::tm tm{};
    localtime_s(&tm, &tt);
    std::ostringstream ts;
    ts << std::put_time(&tm, "%Y-%m-%dT%H-%M-%S") << '.' << std::setw(3) << std::setfill('0') << ms.count() << ".js";
    fs::path dir = root_ / "history" / pathFromUtf8(stem);
    fs::path dst = dir / ts.str();
    if (!writeTextFile(dst, content)) return {};

    std::error_code ec;
    std::vector<fs::path> entries;
    for (auto& ent : fs::directory_iterator(dir, ec)) {
        if (ent.is_regular_file(ec)) entries.push_back(ent.path());
    }
    if (entries.size() > 50) {
        std::sort(entries.begin(), entries.end());
        for (size_t i = 0; i + 50 < entries.size(); i++) fs::remove(entries[i], ec);
    }
    return pathToUtf8(dst);
}

std::string FileSyncWin::snapshotPatch(const std::string& name) const {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    std::string src;
    if (!readPatch(name, src)) return {};
    return saveSnapshotLocked(historyStemForPatch(name, library_.ref.id), src);
}

std::string FileSyncWin::snapshotLibrary() const {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    if (!library_.editable) return {};
    return saveSnapshotLocked("library-" + library_.ref.id, readLibrary());
}

std::vector<std::string> FileSyncWin::versionsForFile(const std::string& file) const {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    std::vector<std::string> out;
    std::string stem = stemForFileLocked(file);
    if (!available_ || stem.empty()) return out;
    std::error_code ec;
    fs::path dir = root_ / "history" / pathFromUtf8(stem);
    if (!fs::exists(dir, ec)) return out;
    for (auto& ent : fs::directory_iterator(dir, ec)) {
        if (ent.is_regular_file(ec)) out.push_back(pathToUtf8(ent.path().filename()));
    }
    std::sort(out.rbegin(), out.rend());
    return out;
}

bool FileSyncWin::readVersion(const std::string& file, const std::string& versionName, std::string& out) const {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    std::string stem = stemForFileLocked(file);
    if (!available_ || stem.empty() || !isValidFileName(versionName)) return false;
    return readTextFile(root_ / "history" / pathFromUtf8(stem) / pathFromUtf8(versionName), out);
}

std::vector<std::string> FileSyncWin::mediaNames() const {
    std::lock_guard<std::recursive_mutex> lk(mu_);
    std::vector<std::string> out;
    if (!available_) return out;
    std::error_code ec;
    for (auto& ent : fs::directory_iterator(root_ / "media", ec)) {
        if (!ent.is_regular_file(ec) || ent.is_symlink(ec)) continue;
        auto fn = pathToUtf8(ent.path().filename());
        if (isValidMediaName(fn)) out.push_back(fn);
    }
    std::sort(out.begin(), out.end());
    return out;
}

bool FileSyncWin::readMedia(const std::string& name, MediaBuffer& out, std::string& err) const {
    fs::path p;
    {
        std::lock_guard<std::recursive_mutex> lk(mu_);
        if (!available_ || !isValidMediaName(name)) {
            err = "invalid media file name";
            return false;
        }
        p = root_ / "media" / pathFromUtf8(name);
    }
    return decodeAudioFile(p, out, err);
}

bool FileSyncWin::writeMedia(const std::string& name, const std::vector<std::vector<float>>& channels,
                             uint32_t frames, double sampleRate, std::string& err) {
    fs::path p;
    {
        std::lock_guard<std::recursive_mutex> lk(mu_);
        if (!available_ || !isValidMediaName(name)) {
            err = "invalid media file name";
            return false;
        }
        p = root_ / "media" / pathFromUtf8(name);
    }
    return encodeFloatWavFile(p, channels, frames, sampleRate, err);
}

std::string FileSyncWin::libraryDirsSignatureLocked() const {
    // Cheap directory + name.txt mtime signature (no regex parsing on UI poll!)
    std::error_code ec;
    std::ostringstream sig;
    std::vector<std::string> ids;
    for (auto& ent : fs::directory_iterator(root_ / "libraries", ec)) {
        if (!ent.is_directory(ec)) continue;
        auto id = pathToUtf8(ent.path().filename());
        if (!isStrictUuidLower(id)) continue;
        auto mt = fs::last_write_time(ent.path() / "name.txt", ec).time_since_epoch().count();
        ids.push_back(id + ":" + std::to_string(mt));
    }
    std::sort(ids.begin(), ids.end());
    for (const auto& s : ids) sig << s << ';';
    return sig.str();
}

void FileSyncWin::refreshSnapshotsLocked() {
    lastLibraryContent_ = readLibrary();
    lastPatchNames_ = patchNames();
    lastExampleNames_ = exampleFileNamesLocked();
    lastLibraryListSig_ = libraryDirsSignatureLocked();
    lastMediaStamps_.clear();
    std::error_code ec;
    for (auto& fn : mediaNames()) {
        fs::path p = root_ / "media" / pathFromUtf8(fn);
        auto sz = fs::file_size(p, ec);
        auto mt = fs::last_write_time(p, ec).time_since_epoch().count();
        lastMediaStamps_[fn] = std::to_string(sz) + ":" + std::to_string(mt);
    }
}

void FileSyncWin::pollChanges(uint64_t everyMs) {
    bool fireLinked = false, linkedRemoved = false;
    std::string linkedSrc;
    bool fireLib = false;
    std::string libSrc;
    bool firePatches = false;
    bool fireLibList = false;
    bool fireMedia = false;
    std::vector<std::string> mediaList, mediaChanged;

    {
        std::lock_guard<std::recursive_mutex> lk(mu_);
        if (!available_) return;
        uint64_t now = GetTickCount64();
        if (now - lastPollMs_ < everyMs) return;
        lastPollMs_ = now;

        if (!linkedPatch_.empty()) {
            std::string cur;
            if (readPatch(linkedPatch_, cur)) {
                if (cur != lastLinkedContent_) {
                    lastLinkedContent_ = cur;
                    reportedLinkRev_ = linkRev_;
                    fireLinked = true;
                    linkedSrc = cur;
                }
            } else if (isMissing(patchPathForLocked(linkedPatch_))) {
                // Unlinked here, not by the callback: a patch linked by then is another's, and stays.
                linkedSrc = linkedPatch_;
                linkedPatch_.clear();
                lastLinkedContent_.reset();
                linkRev_++;
                fireLinked = true;
                linkedRemoved = true;
            }
        }

        // Deleted, maybe in another instance, or back again after that
        if (isMissing(library_.codePath()) || library_.ref.id != libraryRef_.id) {
            ResolvedLibrary now = resolveLibraryLocked(libraryRef_);
            if (!isMissing(now.codePath())) library_ = std::move(now);
        }
        std::string curLib = readLibrary();  // the content it last had, when it can't be read now
        if (curLib != lastLibraryContent_) {
            lastLibraryContent_ = curLib;
            fireLib = true;
            libSrc = curLib;
        }

        auto curPatches = patchNames();
        auto curExamples = exampleFileNamesLocked();
        if (curPatches != lastPatchNames_ || curExamples != lastExampleNames_) {
            lastPatchNames_ = std::move(curPatches);
            lastExampleNames_ = std::move(curExamples);
            firePatches = true;
        }

        std::string curLibSig = libraryDirsSignatureLocked();
        if (curLibSig != lastLibraryListSig_) {
            lastLibraryListSig_ = std::move(curLibSig);
            fireLibList = true;
        }

        std::error_code ec;
        auto curMedia = mediaNames();
        std::unordered_map<std::string, std::string> newStamps;
        bool listChanged = (curMedia.size() != lastMediaStamps_.size());
        for (const auto& fn : curMedia) {
            fs::path p = root_ / "media" / pathFromUtf8(fn);
            auto sz = fs::file_size(p, ec);
            auto mt = fs::last_write_time(p, ec).time_since_epoch().count();
            std::string stamp = std::to_string(sz) + ":" + std::to_string(mt);
            newStamps[fn] = stamp;
            auto it = lastMediaStamps_.find(fn);
            if (it == lastMediaStamps_.end()) {
                listChanged = true;
                mediaChanged.push_back(fn);
            } else if (it->second != stamp) {
                mediaChanged.push_back(fn);
            }
        }
        if (listChanged || !mediaChanged.empty()) {
            lastMediaStamps_ = std::move(newStamps);
            fireMedia = true;
            mediaList = std::move(curMedia);
        }
    }

    // Invoke callbacks outside mu_ to avoid deadlocks
    if (fireLinked && onLinkedPatchChanged) onLinkedPatchChanged(linkedSrc, linkedRemoved);
    if (fireLib && onLibraryChanged) onLibraryChanged(libSrc);
    if (firePatches && onPatchListChanged) onPatchListChanged();
    if (fireLibList && onLibraryListChanged) onLibraryListChanged();
    if (fireMedia && onMediaChanged) onMediaChanged(mediaList, mediaChanged);
}

} // namespace up
