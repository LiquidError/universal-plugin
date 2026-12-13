#ifndef _CRT_SECURE_NO_WARNINGS
#define _CRT_SECURE_NO_WARNINGS
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif

#include "UPAISession.h"
#include "UPFileSyncWin.h"
#include "UPWinUtils.h"

#include <windows.h>

#include <filesystem>
#include <fstream>
#include <map>
#include <sstream>
#include <unordered_map>

using json = nlohmann::json;
namespace fs = std::filesystem;

namespace up {

bool AISession::isGeminiModel(const std::string& model) {
    return model.rfind("gemini-", 0) == 0;
}

// Key files are read, moved to DPAPI, saved and deleted one at a time, by every DAW of this user (they share
// the files): a move from the old plain-text file that read the old key could otherwise put it back over a
// key saved meanwhile. The std::mutex orders this process's threads, the named one the processes.
static std::mutex gKeyFileMu;

class KeyFileLock {
public:
    KeyFileLock() : threads_(gKeyFileMu) {
        named_ = CreateMutexW(nullptr, FALSE, L"Local\\UniversalPlugin.apiKeyFiles");
        if (named_) {
            // Abandoned = a DAW quit holding it: ours now. After 5 s (a process hung holding it) the key files
            // are only read: nothing is written or deleted without it (held()), nor when the named mutex can't be made.
            const DWORD w = WaitForSingleObject(named_, 5000);
            held_ = w == WAIT_OBJECT_0 || w == WAIT_ABANDONED;
        }
    }
    ~KeyFileLock() {
        if (held_) ReleaseMutex(named_);
        if (named_) CloseHandle(named_);
    }
    bool held() const { return held_; }
    KeyFileLock(const KeyFileLock&) = delete;
    KeyFileLock& operator=(const KeyFileLock&) = delete;

private:
    std::lock_guard<std::mutex> threads_;
    HANDLE named_ = nullptr;
    bool held_ = false;
};

// The levels Classic offers, as on macOS. Above high the thinking budgets stay at high's: max_tokens is 16384.
static bool isEffortLevel(const std::string& e) {
    return e == "low" || e == "medium" || e == "high" || e == "xhigh" || e == "max";
}

static void scrubString(std::string& s) {
    if (!s.empty()) {
        SecureZeroMemory(s.data(), s.size());
        s.clear();
    }
}

std::string AISession::loadApiKey(bool gemini) {
    KeyFileLock lk;
    fs::path dir = localAppDataDir();
    if (dir.empty()) return {};
    fs::path p = dir / (gemini ? "gemini-api-key" : "anthropic-api-key");
    std::ifstream f(p, std::ios::binary);
    if (!f) return {};
    std::ostringstream ss;
    ss << f.rdbuf();
    f.close();  // Windows doesn't replace a file that is open, and an old key is replaced below
    std::string raw = trimStr(ss.str());
    if (raw.empty()) return {};

    std::string decrypted;
    if (dpapiDecryptFromBase64(raw, decrypted)) {
        std::string clean = stripCRLF(trimStr(decrypted));
        scrubString(decrypted);
        return clean;
    }
    // Backward-compatible migration: if a legacy plaintext key exists, atomically re-save encrypted via DPAPI
    if (raw.rfind("dpapi:", 0) != 0) {
        std::string clean = stripCRLF(raw);
        std::string enc;
        // The old file stays if this fails, or if another DAW holds the files: the move happens next time.
        if (lk.held() && dpapiEncryptToBase64(clean, enc)) FileSyncWin::writeTextFile(p, enc);
        scrubString(raw);
        return clean;
    }
    return {};
}

bool AISession::storeApiKey(const std::string& rawKey, const std::string& activeModel, bool* storedAsGemini) {
    std::string key = stripCRLF(trimStr(rawKey));
    if (key.empty()) return false;
    bool gemini = isGeminiModel(activeModel);
    if (key.rfind("AIza", 0) == 0) gemini = true;
    else if (key.rfind("sk-ant-", 0) == 0) gemini = false;
    if (storedAsGemini) *storedAsGemini = gemini;

    fs::path dir = localAppDataDir();
    if (dir.empty()) {
        scrubString(key);
        return false;
    }
    std::string enc;
    bool encOk = dpapiEncryptToBase64(key, enc);
    scrubString(key);
    if (!encOk) return false;

    KeyFileLock lk;
    if (!lk.held()) return false;
    return FileSyncWin::writeTextFile(dir / (gemini ? "gemini-api-key" : "anthropic-api-key"), enc);
}

bool AISession::deleteApiKey(bool gemini) {
    fs::path dir = localAppDataDir();
    if (dir.empty()) return false;
    fs::path p = dir / (gemini ? "gemini-api-key" : "anthropic-api-key");
    KeyFileLock lk;
    if (!lk.held()) return false;
    std::error_code ec;
    return fs::remove(p, ec) || !fs::exists(p, ec);
}

AISession::AISession(AISessionHost host, const std::string& guideText, const std::string& runtimeText)
    : host_(std::move(host)), guide_(guideText), runtime_(runtimeText) {
    // Every event of a turn goes through emitForTurn, so none of a turn of the project loaded before reaches
    // the chat that took its place.
    pageEvent_ = std::move(host_.emitEvent);
    if (pageEvent_) host_.emitEvent = [this](const json& ev) { emitForTurn(ev); };
    if (!loadApiKey(true).empty()) {
        model_ = "gemini-4-neon";
    } else if (!loadApiKey(false).empty()) {
        model_ = "claude-sonnet-5-5";
    }
}

AISession::~AISession() {
    stop();
}

void AISession::restoreState(const std::string& persistedJson) {
    cancelToken_.cancel();  // a turn under way is about the project that was loaded before
    std::lock_guard<std::mutex> turnEvents(emitMu_);  // its event being given now reaches the page before our history
    std::lock_guard<std::mutex> lk(mu_);
    conversation_++;
    messages_.clear();
    meta_ = json::object();
    if (persistedJson.empty()) return;
    try {
        json j = json::parse(persistedJson);
        if (j.contains("model") && j["model"].is_string()) {
            std::string m = j["model"].get<std::string>();
            if (m.rfind("gemini-2.", 0) == 0 || m.rfind("gemini-3", 0) == 0) m = "gemini-4-neon";
            else if (m.rfind("claude-", 0) == 0 && m.find("-4-") != std::string::npos) m = "claude-sonnet-5-5";
            if (isValidModelName(m)) model_ = std::move(m);
        }
        if (j.contains("effort") && j["effort"].is_string()) {
            std::string e = j["effort"].get<std::string>();
            if (isEffortLevel(e)) effort_ = std::move(e);
        }
        if (j.contains("showThinking") && j["showThinking"].is_boolean()) {
            showThinking_ = j["showThinking"].get<bool>();
        }
        if (j.contains("messages") && j["messages"].is_array()) {
            messages_ = j["messages"].get<std::vector<json>>();
        }
        if (j.contains("meta") && j["meta"].is_object()) {
            meta_ = j["meta"];
        }
    } catch (...) {}
}

void AISession::persistLocked() {
    if (!host_.persistState) return;
    json j = {
        {"model", model_},
        {"effort", effort_},
        {"showThinking", showThinking_},
        {"messages", messages_},
        {"meta", meta_}
    };
    host_.persistState(j.dump());
}

void AISession::setSettings(const std::string& model, const std::string& effort, bool showThinking) {
    std::lock_guard<std::mutex> lk(mu_);
    if (!model.empty() && isValidModelName(model)) model_ = model;
    if (isEffortLevel(effort)) effort_ = effort;
    showThinking_ = showThinking;
    persistLocked();
}

bool AISession::saveKeyAndSyncModel(const std::string& rawKey) {
    std::string curModel;
    {
        std::lock_guard<std::mutex> lk(mu_);
        curModel = model_;
    }
    bool savedGemini = false;
    if (!storeApiKey(rawKey, curModel, &savedGemini)) return false;

    // If user saved a key for the other provider while the current provider has no key, switch model cleanly
    std::lock_guard<std::mutex> lk(mu_);
    bool curIsGem = isGeminiModel(model_);
    if (savedGemini != curIsGem && loadApiKey(curIsGem).empty()) {
        model_ = savedGemini ? "gemini-4-neon" : "claude-sonnet-5-5";
        persistLocked();
    }
    return true;
}

json AISession::stateForPage() const {
    std::lock_guard<std::mutex> lk(mu_);
    bool gem = isGeminiModel(model_);
    return {
        {"ev", "state"},
        {"hasKey", !loadApiKey(gem).empty()},
        {"hasAnthropicKey", !loadApiKey(false).empty()},
        {"hasGeminiKey", !loadApiKey(true).empty()},
        {"model", model_},
        {"effort", effort_},
        {"showThinking", showThinking_},
        {"busy", busy_.load()}
    };
}

json AISession::historyForPage() const {
    std::lock_guard<std::mutex> lk(mu_);
    return {
        {"ev", "history"},
        {"messages", messages_},
        {"meta", meta_}
    };
}

void AISession::cancel() {
    cancelToken_.cancel();
}

void AISession::stop() {
    cancelToken_.cancel();
    if (worker_.joinable()) {
        worker_.join();
    }
    busy_.store(false);
}

void AISession::clear() {
    if (busy_.load()) return;
    std::lock_guard<std::mutex> lk(mu_);
    messages_.clear();
    meta_ = json::object();
    persistLocked();
}

void AISession::revertFile(const std::string& file, const std::string& code) {
    // Fast non-blocking revert safe to invoke directly on the UI thread
    if (host_.snapshotFile) host_.snapshotFile(file);
    std::string status = host_.quickRevert ? host_.quickRevert(file, code) : "";
    if (pageEvent_) pageEvent_({{"ev", "reverted"}, {"file", file}, {"status", status}});  // not a turn's
}

void AISession::sendPrompt(const std::string& userText) {
    if (busy_.load()) return;
    if (worker_.joinable()) worker_.join();

    std::string model, effort;
    bool showThinking;
    {
        std::lock_guard<std::mutex> lk(mu_);
        model = model_;
        effort = effort_;
        showThinking = showThinking_;
        turnConversation_ = conversation_;
    }

    cancelToken_.reset();
    busy_.store(true);
    worker_ = std::thread([this, userText, model, effort, showThinking]() {
        workerTurn(userText, model, effort, showThinking);
    });
}

static std::vector<std::string> splitLines(const std::string& text) {
    std::vector<std::string> lines;
    std::istringstream iss(text);
    std::string line;
    while (std::getline(iss, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        lines.push_back(std::move(line));
    }
    return lines;
}

static std::string toLowerAscii(std::string s) {
    for (char& c : s) {
        if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
    }
    return s;
}

// On-demand file reader: returns a compact TOC, keyword search matches, or a bounded line slice
// so we never bloat LLM context with 1,500+ lines of library.js or runtime.js unless requested.
static std::string readTextOnDemand(
    const std::string& label,
    const std::string& text,
    const std::string& search,
    int startLine,
    int endLine,
    bool tocIfUnspecified,
    bool& whole) {  // whether the result holds every line
    auto lines = splitLines(text);
    const int total = static_cast<int>(lines.size());
    whole = total == 0;
    if (total == 0) return label + " is empty.";

    std::ostringstream oss;
    if (!search.empty()) {
        std::string needle = toLowerAscii(search);
        int shown = 0;
        int lastPrinted = -1;
        oss << label << " (" << total << " lines) — matches for \"" << search << "\":\n";
        for (int i = 0; i < total && shown < 140; i++) {
            if (toLowerAscii(lines[i]).find(needle) != std::string::npos) {
                int from = std::max(0, i - 1);
                int to = std::min(total - 1, i + 2);
                if (lastPrinted >= 0 && from > lastPrinted + 1) oss << "...\n";
                for (int j = std::max(from, lastPrinted + 1); j <= to && shown < 140; j++) {
                    oss << (j + 1) << ": " << lines[j] << "\n";
                    lastPrinted = j;
                    shown++;
                }
            }
        }
        if (shown == 0) oss << "(no matches)\n";
        return oss.str();
    }

    if (tocIfUnspecified && startLine <= 0 && endLine <= 0 && total > 140) {
        oss << label << " (" << total << " lines) — outline (call again with search or start_line/end_line to inspect):\n";
        int shown = 0;
        for (int i = 0; i < total && shown < 120; i++) {
            const std::string& ln = lines[i];
            if (ln.rfind("class ", 0) == 0 || ln.rfind("function ", 0) == 0 ||
                ln.rfind("export ", 0) == 0 || ln.rfind("const ", 0) == 0) {
                oss << (i + 1) << ": " << (ln.size() > 110 ? ln.substr(0, 110) + "..." : ln) << "\n";
                shown++;
            }
        }
        return oss.str();
    }

    int s = std::max(1, startLine > 0 ? startLine : 1);
    int e = std::min(total, endLine > 0 ? endLine : std::min(total, s + 220));
    if (e - s > 250) e = s + 250;
    whole = s == 1 && e == total;
    oss << label << " (lines " << s << "-" << e << " of " << total << "):\n";
    for (int i = s - 1; i < e; i++) {
        oss << (i + 1) << ": " << lines[i] << "\n";
    }
    if (e < total) oss << "... (" << (total - e) << " more lines; pass start_line=" << (e + 1) << " to continue)\n";
    return oss.str();
}

static bool extractCanvasSummary(const std::string& patchCode, std::string& outSummary) {
    const std::string startTag = "\n/*__UP_CANVAS_JSON_START__"; // a name in the document can hold the text too
    const std::string endTag = "__UP_CANVAS_JSON_END__*/";
    auto a = patchCode.rfind(startTag);
    if (a == std::string::npos) return false;
    a += startTag.size();
    auto b = patchCode.find(endTag, a);
    if (b == std::string::npos) return false;
    std::string raw = trimStr(patchCode.substr(a, b - a));
    try {
        json c = json::parse(raw);
        std::ostringstream oss;
        if (c.value("followHost", false)) oss << "Follows the DAW (getCanvas has the tempo and playback in use)";
        else oss << "BPM: " << c.value("bpm", 124) << " | Playing: " << (c.value("playing", false) ? "yes" : "no");
        oss
            << " (" << c.value("playMode", "section") << ")"
            << " | Active tab: " << c.value("activeTabId", "") << "\n";
        if (c.contains("sections") && c["sections"].is_array()) {
            oss << "Sections (" << c["sections"].size() << "):\n";
            for (const auto& sec : c["sections"]) {
                oss << "  - " << sec.value("id", "") << " \"" << sec.value("name", "")
                    << "\" (" << sec.value("cycles", 4) << "c, " << sec.value("vibe", "") << "): ";
                if (sec.contains("nodes") && sec["nodes"].is_array()) {
                    bool first = true;
                    for (const auto& n : sec["nodes"]) {
                        if (!first) oss << ", ";
                        first = false;
                        oss << n.value("id", "") << ":" << n.value("type", "") << "(\"" << n.value("title", "") << "\")";
                    }
                }
                oss << "\n";
            }
        }
        outSummary = oss.str();
        return true;
    } catch (...) {
        return false;
    }
}

std::string AISession::buildSystemPrompt() const {
    std::ostringstream oss;
    oss << guide_ << "\n\n---\n\n"
        << "## Windows VST3 & Universal Studio (Ableton Live + Move)\n"
        << "- You are running inside **Universal Plug-In (Windows x64 VST3, V8 JIT)** with **Universal Studio** (Ableton Live 12 + Ableton Move M1-M8 encoders).\n"
        << "- **Context Efficiency:** To stay fast and avoid token bloat, `library.js`, `runtime.js`, and long patches are NOT pre-dumped into every turn. Fetch only what you need on demand using `read_current_patch`, `read_library` (supports `search` or line ranges), `read_runtime`, `list_media`, or `get_probes`.\n"
        << "- **Studio or Classic:** The window shows either Universal Studio or the Classic code editor, and `canvas_act` works only in Studio. If it answers that the window is in Classic, don't retry it. Build with `edit_file` / `write_patch` instead. If the patch is a Sound Canvas, ask the user to press **Studio** (next to Save) first, because the next canvas edit would overwrite hand-written code.\n"
        << "- **A patch that isn't a canvas:** `canvas_act` refuses to change the canvas while such a patch is loaded, because the canvas would replace it. Either edit that patch, or ask the user, and once they agree repeat the call with `replacePatch` true. Their patch is kept in the patches folder.\n"
        << "- **Canvas-First Default (in Studio):**\n"
        << "  - Treat the modular **Sound Canvas** as the DEFAULT place to build and modify musical ideas (beats, basslines, synth arps, pads, kicks, percs, Cycle mergers, filters, echo, drive, samples, sections). Use **`canvas_act`** to inspect (`getCanvas`), add/configure/connect blocks, run `tidy`, and start playback — do NOT overwrite a Canvas with `write_patch` unless the user explicitly asks to write custom raw JavaScript DSP code from scratch.\n"
        << "  - **Exact Canvas Socket IDs** (Orange=`pulse`, Cyan=`audio`): `beat` (in: `kickIn`; out: `pulse`, `audio`), `kick`/`snare`/`bass`/`lead`/`sample` (in: `pulse`; out: `audio`), `pad` (out: `audio`), `cycle-merge`/`morph`/`filter` (in: `inA`, `inB`; out: `out`), `splice`/`drive`/`echo` (in: `inA`; out: `out`), `out` / Live Out (in: `main1`, `main2`). Always wire audio chains all the way into `out` (`main1`/`main2`) and call `tidy` when done.\n"
        << "  - **Cables are the sound.** An effect changes only what is wired into it, in cable order, and several blocks of one type all play. `addNode` wires a new block in (an effect takes over the cables into the filter or Live Out, `cycle-merge`/`morph` take two sounds) and returns its wires: read them before connecting more, and disconnect the direct cable when you route a sound through an effect. Audio loops are refused. A `pulse` cable from a `beat` makes a block play that grid's steps, density and swing. Without one, kick, snare, bass, lead and beat/chop samples keep a steady rhythm of their own.\n"
        << "  - **Beat lanes** `kick`/`snare`/`hat` are arrays of 0/1, 16 long, or 32 long with `length` 32 (a pattern two cycles long). `swing` is 0-60. `setFollowHost` makes the canvas take tempo, position, play and stop from the DAW: use it when the user wants it in time with their set.\n"
        << "  - **Concise Replies:** Start with tool calls, not an acknowledgement: the Studio shows your thinking and each step live. After finishing your tool calls, reply in 2-4 crisp bullet points summarizing what you built and how to tweak it.\n"
        << "  - Every Canvas change compiles live and auto-saves inside the user's DAW project automatically. When the user wants to keep a creation reusable across projects, call `canvas_act({\"action\":\"savePreset\",\"name\":\"...\"})` to save it into **Library -> Canvases** (or remind them they can click **Save to Library**).\n"
        << "  - For tweaking live knobs (Move M1-M8 or any `param()`), use **`set_param`**.\n"
        << "  - To audition a synth/note/chord for the user, use **`send_midi`**.\n"
        << "  - For explicit raw JS synths/effects, declare up to 8 musical `param()` controls first so Ableton Move M1-M8 map cleanly, and use `edit_file` / `write_patch`.\n";
    return oss.str();
}

std::string AISession::buildContextBlock() const {
    json ctx = host_.getFileContext ? host_.getFileContext() : json::object();
    std::string patchCode = host_.getPatchCode ? host_.getPatchCode() : "";
    std::string canvasSummary;
    bool isCanvas = extractCanvasSummary(patchCode, canvasSummary);
    bool libEditable = host_.isLibraryEditable ? host_.isLibraryEditable() : false;

    std::ostringstream oss;
    oss << "<context>\n"
        << "Mode: " << (isCanvas ? "Sound Canvas" : "Custom JS Patch") << "\n"
        << "Component: " << ctx.value("kind", "instrument") << "\n"
        << "Audio format: " << ctx.value("format", "") << "\n"
        << "Patch file: " << ctx.value("patchName", "(not linked)") << "\n"
        << "Library: " << ctx.value("libraryName", "Default") << (libEditable ? " (editable)" : " (read-only)") << "\n"
        << "Status: " << ctx.value("status", "") << "\n";
    if (!ctx.value("libraryError", "").empty())
        oss << "Library error: " << ctx.value("libraryError", "") << "\n";
    oss << "Parameters: " << ctx.value("params", "none") << "\n";
    for (const char* file : {"patch", "library"}) {
        if (!host_.hasUnsavedEdits || !host_.hasUnsavedEdits(file)) continue;
        oss << "Unsaved edits: the user has changed the " << file << " in the editor and not saved it. You read and edit "
            << "that version, and your next write to it saves their changes too. The status is for the last saved version.\n";
    }

    if (isCanvas) {
        oss << "\n=== SOUND CANVAS SUMMARY ===\n" << canvasSummary
            << "(Call canvas_act({\"action\":\"getCanvas\"}) for full params/wires, or read_current_patch for raw JS.)\n";
    } else {
        auto lines = splitLines(patchCode);
        if (lines.size() <= 120) {
            oss << "\n=== CURRENT PATCH (" << lines.size() << " lines) ===\n```javascript\n"
                << patchCode << "\n```\n";
            if (host_.noteRead) host_.noteRead("patch", patchCode);
        } else {
            oss << "\nCurrent patch has " << lines.size() << " lines (call read_current_patch to inspect before editing).\n";
        }
    }
    oss << "(Use read_library / read_runtime / list_media / get_probes on demand if needed.)\n"
        << "</context>";
    return oss.str();
}

static json toolSchemasAnthropic() {
    return json::array({
        {
            {"name", "canvas_act"},
            {"description", "Inspect or mutate the live Universal Studio Sound Canvas (sections, Cycles, blocks, cables, BPM, playback). Use this whenever Mode is Sound Canvas."},
            {"input_schema", {
                {"type", "object"},
                {"properties", {
                    {"action", {{"type", "string"}, {"enum", {"getCanvas", "addSection", "addTemplate", "removeSection", "clearSection", "selectTab", "addNode", "removeNode", "setNodeParam", "connect", "disconnectWire", "tidy", "setPlay", "setBpm", "setFollowHost", "spark", "savePreset"}}}},
                    {"sectionId", {{"type", "string"}, {"description", "Optional section ID (defaults to active section)"}}},
                    {"type", {{"type", "string"}, {"description", "Node type for addNode: beat, kick, snare, cycle-merge, splice, bass, lead, pad, sample, morph, drive, filter, echo"}}},
                    {"title", {{"type", "string"}}},
                    {"params", {{"type", "string"}, {"description", "Optional JSON object string for addNode params (e.g. '{\"style\":\"808\",\"punch\":75}')"}}},
                    {"autoWire", {{"type", "boolean"}}},
                    {"nodeId", {{"type", "string"}}},
                    {"wireId", {{"type", "string"}}},
                    {"param", {{"type", "string"}}},
                    {"value", {{"type", "string"}, {"description", "Parameter value for setNodeParam (string, number, boolean, or JSON array string)"}}},
                    {"fromNode", {{"type", "string"}}},
                    {"fromPort", {{"type", "string"}}},
                    {"toNode", {{"type", "string"}}},
                    {"toPort", {{"type", "string"}}},
                    {"kind", {{"type", "string"}, {"description", "Wire kind (audio/pulse), template kind (empty/intro/groove/drop/kick-lab), or spark kind (intro/rise/morph/extend/sample)"}}},
                    {"tabId", {{"type", "string"}}},
                    {"name", {{"type", "string"}}},
                    {"cloneFromId", {{"type", "string"}}},
                    {"playing", {{"type", "boolean"}}},
                    {"playMode", {{"type", "string"}, {"enum", {"section", "song"}}}},
                    {"bpm", {{"type", "number"}}},
                    {"followHost", {{"type", "boolean"}, {"description", "For setFollowHost: take tempo, position, play and stop from the DAW"}}},
                    {"replacePatch", {{"type", "boolean"}, {"description", "Let the canvas take the place of a patch that isn't a canvas. A copy of that patch is kept. Only after the user agreed."}}}
                }},
                {"required", {"action"}}
            }}
        },
        {
            {"name", "set_param"},
            {"description", "Set a live plugin parameter / Ableton Move knob by 0-based index or exact parameter name."},
            {"input_schema", {
                {"type", "object"},
                {"properties", {
                    {"index", {{"type", "integer"}, {"description", "0-based parameter slot index"}}},
                    {"name", {{"type", "string"}, {"description", "Exact parameter name (alternative to index)"}}},
                    {"value", {{"type", "number"}, {"description", "Real value in parameter units"}}}
                }},
                {"required", {"value"}}
            }}
        },
        {
            {"name", "send_midi"},
            {"description", "Send MIDI events (e.g. note-on 0x90, note-off 0x80, CC 0xB0) directly to the running synth to audition sounds."},
            {"input_schema", {
                {"type", "object"},
                {"properties", {
                    {"events", {{"type", "array"}, {"items", {{"type", "object"}, {"properties", {{"status", {{"type", "integer"}}}, {"d1", {{"type", "integer"}}}, {"d2", {{"type", "integer"}}}}}, {"required", {"status", "d1", "d2"}}}}}}
                }},
                {"required", {"events"}}
            }}
        },
        {
            {"name", "read_current_patch"},
            {"description", "Read lines or search the current patch JS on demand."},
            {"input_schema", {
                {"type", "object"},
                {"properties", {
                    {"search", {{"type", "string"}, {"description", "Optional case-insensitive keyword filter"}}},
                    {"start_line", {{"type", "integer"}, {"description", "Optional 1-based start line"}}},
                    {"end_line", {{"type", "integer"}, {"description", "Optional 1-based end line"}}}
                }}
            }}
        },
        {
            {"name", "read_library"},
            {"description", "Inspect library.js on demand: returns a compact class/function outline when called with no args, or searches / reads specific line ranges."},
            {"input_schema", {
                {"type", "object"},
                {"properties", {
                    {"search", {{"type", "string"}, {"description", "Optional keyword (e.g. 'SVF', 'Synth', 'ADSR')"}}},
                    {"start_line", {{"type", "integer"}}},
                    {"end_line", {{"type", "integer"}}}
                }}
            }}
        },
        {
            {"name", "read_runtime"},
            {"description", "Search or read runtime.js API details on demand."},
            {"input_schema", {
                {"type", "object"},
                {"properties", {
                    {"search", {{"type", "string"}}},
                    {"start_line", {{"type", "integer"}}},
                    {"end_line", {{"type", "integer"}}}
                }}
            }}
        },
        {
            {"name", "list_media"},
            {"description", "List imported audio sample files available in ~/Music/Universal Plug-In/media/ for media() or Sample Drop."},
            {"input_schema", {{"type", "object"}, {"properties", json::object()}}}
        },
        {
            {"name", "get_probes"},
            {"description", "Read non-zero live audio engine probes (meters, envelopes, scopes, clock)."},
            {"input_schema", {{"type", "object"}, {"properties", json::object()}}}
        },
        {
            {"name", "write_patch"},
            {"description", "Replace the entire current patch code, save and compile it. Use for custom raw JS synths/effects."},
            {"input_schema", {
                {"type", "object"},
                {"properties", {{"code", {{"type", "string"}, {"description", "Complete JavaScript source for the patch"}}}}},
                {"required", {"code"}}
            }}
        },
        {
            {"name", "write_library"},
            {"description", "Replace the current editable library.js, save and restart the engine."},
            {"input_schema", {
                {"type", "object"},
                {"properties", {{"code", {{"type", "string"}, {"description", "Complete JavaScript source for library.js"}}}}},
                {"required", {"code"}}
            }}
        },
        {
            {"name", "edit_file"},
            {"description", "Make a targeted search-and-replace edit in the patch or editable library, save and compile it."},
            {"input_schema", {
                {"type", "object"},
                {"properties", {
                    {"file", {{"type", "string"}, {"enum", {"patch", "library"}}}},
                    {"old", {{"type", "string"}, {"description", "Exact existing text to replace"}}},
                    {"new", {{"type", "string"}, {"description", "Replacement text"}}}
                }},
                {"required", {"file", "old", "new"}}
            }}
        },
        {
            {"name", "read_patch"},
            {"description", "Read another saved patch file from patches/."},
            {"input_schema", {
                {"type", "object"},
                {"properties", {{"name", {{"type", "string"}}}}},
                {"required", {"name"}}
            }}
        },
        {
            {"name", "list_patches"},
            {"description", "List saved patches in patches/."},
            {"input_schema", {{"type", "object"}, {"properties", json::object()}}}
        }
    });
}

static json toolSchemasGemini() {
    json decls = json::array();
    for (const auto& t : toolSchemasAnthropic()) {
        decls.push_back({
            {"name", t["name"]},
            {"description", t["description"]},
            {"parameters", t["input_schema"]}
        });
    }
    return json::array({{{"functionDeclarations", decls}}});
}

// Inject fresh compact <context> ONLY on the latest user text turn in the outgoing request
// so historical turns in messages_ stay completely free of stale context bloat!
static std::vector<json> messagesWithLiveContext(const std::vector<json>& msgs, const std::string& ctxBlock) {
    std::vector<json> out = msgs;
    for (int i = static_cast<int>(out.size()) - 1; i >= 0; i--) {
        if (!out[i].is_object() || out[i].value("role", "") != "user") continue;
        if (out[i]["content"].is_string()) {
            out[i]["content"] = json::array({
                {{"type", "text"}, {"text", ctxBlock}},
                {{"type", "text"}, {"text", out[i]["content"].get<std::string>()}}
            });
            break;
        }
        if (out[i]["content"].is_array() && !out[i]["content"].empty() &&
            out[i]["content"][0].value("type", "") == "text") {
            json arr = json::array({{{"type", "text"}, {"text", ctxBlock}}});
            for (const auto& blk : out[i]["content"]) arr.push_back(blk);
            out[i]["content"] = std::move(arr);
            break;
        }
    }
    return out;
}

json AISession::claudeRequestOptions(const std::string& model, const std::string& effort, bool showThinking, bool withEffort) {
    json opts = json::object();
    if (withEffort) opts["output_config"] = {{"effort", effort}};
    if (showThinking && model.find("haiku") == std::string::npos) {
        int budget = effort == "low" ? 2048 : effort == "medium" ? 6144 : 10240;
        opts["thinking"] = {{"type", "enabled"}, {"budget_tokens", budget}};
    }
    return opts;
}

bool AISession::refusesEffort(const HttpSSEResult& http) {
    // Stop or a broken stream leaves the status and part of the body, with transportError set
    return !http.ok && http.statusCode == 400 && http.transportError.empty() &&
           (http.errorBody.find("output_config") != std::string::npos || http.errorBody.find("effort") != std::string::npos);
}

json AISession::geminiThinkingConfig(const std::string& effort, bool showThinking) {
    json cfg = {{"thinkingBudget", effort == "low" ? 2048 : effort == "medium" ? 6144 : 10240}};
    if (showThinking) cfg["includeThoughts"] = true;
    return cfg;
}

bool AISession::runClaudeRound(
    const std::string& apiKey, const std::string& model, const std::string& effort,
    bool showThinking, int round, std::vector<json>& outBlocks,
    std::string& outStopReason, std::string& outError, bool& outNeedsKey) {

    std::vector<json> snap;
    {
        std::lock_guard<std::mutex> lk(mu_);
        snap = messages_;
    }
    auto enriched = messagesWithLiveContext(snap, buildContextBlock());
    json reqMessages = json::array();
    for (auto m : enriched) {
        // Strip Gemini-specific thoughtSignature fields before sending to Anthropic Messages API
        if (m.contains("content") && m["content"].is_array()) {
            for (auto& blk : m["content"]) {
                if (blk.is_object() && blk.contains("thoughtSignature")) {
                    blk.erase("thoughtSignature");
                }
            }
        }
        reqMessages.push_back(std::move(m));
    }

    json req = {
        {"model", model},
        {"max_tokens", 16384},
        {"stream", true},
        {"system", buildSystemPrompt()},
        {"tools", toolSchemasAnthropic()},
        {"messages", reqMessages}
    };
    const std::string effortKey = model + ' ' + effort;
    bool withEffort;
    {
        std::lock_guard<std::mutex> lk(mu_);
        withEffort = effortRefusedFor_.count(effortKey) == 0;
    }
    // Named: a range-for keeps only the items() view of a temporary alive, not the object it views
    const json options = claudeRequestOptions(model, effort, showThinking, withEffort);
    for (const auto& [field, value] : options.items()) req[field] = value;

    std::vector<std::wstring> headers = {
        L"Content-Type: application/json",
        L"anthropic-version: 2023-06-01",
        L"x-api-key: " + utf8ToWide(stripCRLF(apiKey))
    };

    std::map<int, std::string> partials;
    bool gotStop = false;
    int inputTokens = 0, outputTokens = 0, cacheRead = 0, cacheWrite = 0;

    HttpSSEResult http = winHttpPostSSE(
        L"api.anthropic.com", L"/v1/messages", headers, req.dump(), cancelToken_,
        [&](const std::string& payload) {
            try {
                json ev = json::parse(payload);
                std::string type = ev.value("type", "");
                if (type == "message_start" && ev.contains("message") && ev["message"].is_object()) {
                    json u = ev["message"].value("usage", json::object());
                    inputTokens = u.value("input_tokens", inputTokens);
                    cacheRead = u.value("cache_read_input_tokens", cacheRead);
                    cacheWrite = u.value("cache_creation_input_tokens", cacheWrite);
                    if (host_.emitEvent) host_.emitEvent({{"ev", "connected"}, {"cacheRead", cacheRead}, {"input", inputTokens}});
                } else if (type == "content_block_start") {
                    int idx = ev.value("index", (int)outBlocks.size());
                    json blk = ev.value("content_block", json::object());
                    while ((int)outBlocks.size() < idx) outBlocks.push_back({{"type", "text"}, {"text", ""}});
                    outBlocks.push_back(blk);
                    std::string bt = blk.value("type", "");
                    if (bt == "tool_use") {
                        partials[idx] = "";
                        if (host_.emitEvent) host_.emitEvent({{"ev", "toolStart"}, {"id", blk.value("id", "")}, {"name", blk.value("name", "")}});
                    } else if (bt == "thinking") {
                        if (host_.emitEvent) host_.emitEvent({{"ev", "thinkingStart"}});
                    }
                } else if (type == "content_block_delta") {
                    int idx = ev.value("index", -1);
                    if (idx < 0 || idx >= (int)outBlocks.size()) return;
                    json delta = ev.value("delta", json::object());
                    std::string dt = delta.value("type", "");
                    if (dt == "text_delta") {
                        std::string t = delta.value("text", "");
                        outBlocks[idx]["text"] = outBlocks[idx].value("text", "") + t;
                        if (host_.emitEvent) host_.emitEvent({{"ev", "text"}, {"delta", t}});
                    } else if (dt == "thinking_delta") {
                        std::string t = delta.value("thinking", "");
                        outBlocks[idx]["thinking"] = outBlocks[idx].value("thinking", "") + t;
                        if (!t.empty() && host_.emitEvent) host_.emitEvent({{"ev", "thinking"}, {"delta", t}});
                    } else if (dt == "signature_delta") {
                        outBlocks[idx]["signature"] = delta.value("signature", "");
                    } else if (dt == "input_json_delta") {
                        std::string p = delta.value("partial_json", "");
                        partials[idx] += p;
                        if (host_.emitEvent) host_.emitEvent({{"ev", "toolInputDelta"}, {"id", outBlocks[idx].value("id", "")}, {"delta", p}});
                    }
                } else if (type == "content_block_stop") {
                    int idx = ev.value("index", -1);
                    if (idx < 0 || idx >= (int)outBlocks.size()) return;
                    std::string bt = outBlocks[idx].value("type", "");
                    if (bt == "thinking" && host_.emitEvent) host_.emitEvent({{"ev", "thinkingEnd"}});
                    if (bt == "tool_use") {
                        json inp = json::object();
                        try { if (!partials[idx].empty()) inp = json::parse(partials[idx]); } catch (...) {}
                        outBlocks[idx]["input"] = inp;
                        if (host_.emitEvent) host_.emitEvent({{"ev", "toolInput"}, {"id", outBlocks[idx].value("id", "")}, {"input", inp}});
                    }
                } else if (type == "message_delta") {
                    json d = ev.value("delta", json::object());
                    if (d.contains("stop_reason") && d["stop_reason"].is_string()) outStopReason = d["stop_reason"].get<std::string>();
                    if (ev.contains("usage") && ev["usage"].is_object()) {
                        outputTokens = ev["usage"].value("output_tokens", outputTokens);
                    }
                } else if (type == "message_stop") {
                    gotStop = true;
                } else if (type == "error" && ev.contains("error") && ev["error"].is_object()) {
                    outError = ev["error"].value("message", "API error");
                }
            } catch (...) {}
        });

    // An API that doesn't take effort answers 400 before streaming anything: say so once, send again without it.
    if (withEffort && outError.empty() && refusesEffort(http)) {
        {
            std::lock_guard<std::mutex> lk(mu_);
            effortRefusedFor_.insert(effortKey);
        }
        if (host_.emitEvent) host_.emitEvent({{"ev", "retry"}, {"attempt", 1}, {"delay", 0}, {"note", "the API rejected `output_config`; sending again without it"}});
        return runClaudeRound(apiKey, model, effort, showThinking, round, outBlocks, outStopReason, outError, outNeedsKey);
    }
    if (!http.ok || !outError.empty()) {
        if (outError.empty()) {
            if (!http.transportError.empty()) {
                outError = http.transportError;
            } else {
                try {
                    json eb = json::parse(http.errorBody);
                    outError = eb["error"].value("message", "HTTP " + std::to_string(http.statusCode));
                } catch (...) {
                    outError = http.errorBody.empty() ? ("HTTP " + std::to_string(http.statusCode)) : http.errorBody;
                }
            }
        }
        outNeedsKey = (http.statusCode == 401 || http.statusCode == 403);
        return false;
    }
    if (!gotStop) {
        outError = "the stream ended before message_stop";
        return false;
    }
    if (outStopReason.empty()) outStopReason = "end_turn";
    if (host_.emitEvent && (inputTokens > 0 || outputTokens > 0)) {
        host_.emitEvent({{"ev", "usage"}, {"model", model}, {"input", inputTokens}, {"output", outputTokens}, {"cacheRead", cacheRead}, {"cacheWrite", cacheWrite}});
    }
    return true;
}

static json toGeminiContents(const std::vector<json>& msgs) {
    json contents = json::array();
    std::unordered_map<std::string, std::string> idToName;
    for (const auto& m : msgs) {
        if (!m.is_object() || !m.contains("content")) continue;
        std::string role = m.value("role", "user");
        json parts = json::array();
        if (m["content"].is_string()) {
            parts.push_back({{"text", m["content"].get<std::string>()}});
        } else if (m["content"].is_array()) {
            for (const auto& blk : m["content"]) {
                if (!blk.is_object()) continue;
                std::string bt = blk.value("type", "");
                if (bt == "text") {
                    std::string t = blk.value("text", "");
                    std::string sig = blk.value("thoughtSignature", "");
                    if (!t.empty() || !sig.empty()) {
                        json p = {{"text", t}};
                        if (!sig.empty()) p["thoughtSignature"] = sig;
                        parts.push_back(std::move(p));
                    }
                } else if (bt == "tool_use") {
                    std::string id = blk.value("id", "");
                    std::string name = blk.value("name", "");
                    idToName[id] = name;
                    json p = {{"functionCall", {{"name", name}, {"args", blk.value("input", json::object())}}}};
                    std::string sig = blk.value("thoughtSignature", "");
                    if (!sig.empty()) p["thoughtSignature"] = sig;
                    parts.push_back(std::move(p));
                } else if (bt == "tool_result") {
                    std::string id = blk.value("tool_use_id", "");
                    std::string name = idToName.count(id) ? idToName[id] : "tool";
                    std::string text = blk.value("content", "");
                    parts.push_back({{"functionResponse", {{"name", name}, {"response", {{"result", text}}}}}});
                }
            }
        }
        if (!parts.empty()) {
            contents.push_back({{"role", role == "assistant" ? "model" : "user"}, {"parts", parts}});
        }
    }
    return contents;
}

bool AISession::runGeminiRound(
    const std::string& apiKey, const std::string& model, const std::string& effort,
    bool showThinking, int round, std::vector<json>& outBlocks,
    std::string& outStopReason, std::string& outError, bool& outNeedsKey) {

    if (!isValidModelName(model)) {
        outError = "invalid Gemini model name";
        return false;
    }

    std::vector<json> snap;
    {
        std::lock_guard<std::mutex> lk(mu_);
        snap = messages_;
    }
    json contents = toGeminiContents(messagesWithLiveContext(snap, buildContextBlock()));

    json genCfg = {{"maxOutputTokens", 16384}, {"thinkingConfig", geminiThinkingConfig(effort, showThinking)}};

    json req = {
        {"systemInstruction", {{"parts", json::array({{{"text", buildSystemPrompt()}}})}}},
        {"contents", contents},
        {"tools", toolSchemasGemini()},
        {"generationConfig", genCfg}
    };

    // Pass Gemini API key via x-goog-api-key header (never in URL query string!)
    std::wstring path = L"/v1beta/models/" + utf8ToWide(model) + L":streamGenerateContent?alt=sse";
    std::vector<std::wstring> headers = {
        L"Content-Type: application/json",
        L"x-goog-api-key: " + utf8ToWide(stripCRLF(apiKey))
    };

    bool connectedSent = false;
    bool inThinking = false;
    std::string accText;
    std::string accTextSig;
    std::string accThought;
    std::string finishReason, blockReason;
    int callSeq = 0;
    int promptTokens = 0, outTokens = 0;

    HttpSSEResult http = winHttpPostSSE(
        L"generativelanguage.googleapis.com", path, headers, req.dump(), cancelToken_,
        [&](const std::string& payload) {
            try {
                json ev = json::parse(payload);
                if (!connectedSent) {
                    connectedSent = true;
                    if (host_.emitEvent) host_.emitEvent({{"ev", "connected"}, {"cacheRead", 0}, {"input", 0}});
                }
                if (ev.contains("usageMetadata") && ev["usageMetadata"].is_object()) {
                    promptTokens = ev["usageMetadata"].value("promptTokenCount", promptTokens);
                    outTokens = ev["usageMetadata"].value("candidatesTokenCount", outTokens);
                }
                if (ev.contains("promptFeedback") && ev["promptFeedback"].is_object()) {
                    blockReason = ev["promptFeedback"].value("blockReason", blockReason);
                }
                if (!ev.contains("candidates") || !ev["candidates"].is_array() || ev["candidates"].empty()) return;
                const auto& cand = ev["candidates"][0];
                finishReason = cand.value("finishReason", finishReason);
                if (cand.contains("content") && cand["content"].contains("parts") && cand["content"]["parts"].is_array()) {
                    for (const auto& part : cand["content"]["parts"]) {
                        bool isThought = part.value("thought", false);
                        std::string partSig;
                        if (part.contains("thoughtSignature") && part["thoughtSignature"].is_string())
                            partSig = part["thoughtSignature"].get<std::string>();
                        else if (part.contains("thought_signature") && part["thought_signature"].is_string())
                            partSig = part["thought_signature"].get<std::string>();

                        if (part.contains("text") && part["text"].is_string()) {
                            std::string t = part["text"].get<std::string>();
                            if (isThought) {
                                if (!inThinking) {
                                    inThinking = true;
                                    if (host_.emitEvent) host_.emitEvent({{"ev", "thinkingStart"}});
                                }
                                accThought += t;
                                if (host_.emitEvent) host_.emitEvent({{"ev", "thinking"}, {"delta", t}});
                            } else {
                                if (inThinking) {
                                    inThinking = false;
                                    if (host_.emitEvent) host_.emitEvent({{"ev", "thinkingEnd"}});
                                }
                                accText += t;
                                if (!partSig.empty()) accTextSig = partSig;
                                if (host_.emitEvent) host_.emitEvent({{"ev", "text"}, {"delta", t}});
                            }
                        } else if (part.contains("functionCall") && part["functionCall"].is_object()) {
                            if (inThinking) {
                                inThinking = false;
                                if (host_.emitEvent) host_.emitEvent({{"ev", "thinkingEnd"}});
                            }
                            const auto& fc = part["functionCall"];
                            std::string name = fc.value("name", "");
                            json args = fc.value("args", json::object());
                            std::string id = "gem_" + std::to_string(round) + "_" + std::to_string(++callSeq);
                            if (host_.emitEvent) {
                                host_.emitEvent({{"ev", "toolStart"}, {"id", id}, {"name", name}});
                                host_.emitEvent({{"ev", "toolInput"}, {"id", id}, {"input", args}});
                            }
                            json tb = {{"type", "tool_use"}, {"id", id}, {"name", name}, {"input", args}};
                            if (!partSig.empty()) tb["thoughtSignature"] = partSig;
                            outBlocks.push_back(std::move(tb));
                        }
                    }
                }
            } catch (...) {}
        });

    if (inThinking && host_.emitEvent) host_.emitEvent({{"ev", "thinkingEnd"}});

    if (!http.ok) {
        if (!http.transportError.empty()) {
            outError = http.transportError;
        } else {
            try {
                json eb = json::parse(http.errorBody);
                if (eb.is_array() && !eb.empty()) eb = eb[0];
                outError = eb["error"].value("message", "HTTP " + std::to_string(http.statusCode));
            } catch (...) {
                outError = http.errorBody.empty() ? ("HTTP " + std::to_string(http.statusCode)) : http.errorBody;
            }
        }
        outNeedsKey = (http.statusCode == 400 && outError.find("API key") != std::string::npos) || http.statusCode == 401 || http.statusCode == 403;
        return false;
    }

    if (!blockReason.empty()) outError = "Gemini refused the request (" + blockReason + ")";
    else if (finishReason.empty()) outError = "Gemini's answer was cut off. Try again.";
    else if (finishReason != "STOP" && finishReason != "MAX_TOKENS") outError = "Gemini stopped the answer (" + finishReason + ")";
    if (!outError.empty()) return false;

    std::vector<json> finalBlocks;
    if (!accThought.empty()) finalBlocks.push_back({{"type", "thinking"}, {"thinking", accThought}});
    if (!accText.empty() || !accTextSig.empty()) {
        json tb = {{"type", "text"}, {"text", accText}};
        if (!accTextSig.empty()) tb["thoughtSignature"] = accTextSig;
        finalBlocks.push_back(std::move(tb));
    }
    bool hasTool = !outBlocks.empty();
    for (auto& b : outBlocks) finalBlocks.push_back(std::move(b));
    outBlocks = std::move(finalBlocks);
    outStopReason = finishReason == "MAX_TOKENS" ? "max_tokens" : hasTool ? "tool_use" : "end_turn";

    if (host_.emitEvent && (promptTokens > 0 || outTokens > 0)) {
        host_.emitEvent({{"ev", "usage"}, {"model", model}, {"input", promptTokens}, {"output", outTokens}});
    }
    return true;
}

bool AISession::emitForTurn(const json& ev) {
    std::lock_guard<std::mutex> one(emitMu_);
    {
        std::lock_guard<std::mutex> lk(mu_);
        if (!turnIsCurrentLocked()) return false;
    }
    if (pageEvent_) pageEvent_(ev);
    return true;
}

void AISession::noteWrite(const std::string& toolId, json note) {
    std::lock_guard<std::mutex> lk(mu_);
    if (turnIsCurrentLocked()) meta_[toolId] = std::move(note);
}

json AISession::executeTool(const std::string& toolId, const std::string& name, const json& input) {
    if (name == "canvas_act") {
        json res = host_.canvasAct
            ? host_.canvasAct(input)
            : json({{"ok", false}, {"error", "Sound Canvas bridge unavailable (open Studio UI)"}});
        bool ok = res.value("ok", false);
        std::string act = input.value("action", "canvas");
        if (host_.emitEvent) {
            host_.emitEvent({{"ev", "toolDone"}, {"id", toolId}, {"name", name}, {"ok", ok}, {"status", ok ? act : res.value("error", "failed")}});
        }
        return {{"ok", ok}, {"text", res.dump()}};
    }
    if (name == "set_param") {
        json res = host_.setParam ? host_.setParam(input) : json({{"ok", false}, {"error", "setParam unavailable"}});
        bool ok = res.value("ok", false);
        std::string status = ok ? res.value("text", "updated") : res.value("error", "failed");
        if (host_.emitEvent) {
            host_.emitEvent({{"ev", "toolDone"}, {"id", toolId}, {"name", name}, {"ok", ok}, {"status", status}});
        }
        return {{"ok", ok}, {"text", res.dump()}};
    }
    if (name == "send_midi") {
        json res = host_.sendMidi ? host_.sendMidi(input) : json({{"ok", false}, {"error", "sendMidi unavailable"}});
        bool ok = res.value("ok", false);
        if (host_.emitEvent) {
            host_.emitEvent({{"ev", "toolDone"}, {"id", toolId}, {"name", name}, {"ok", ok}, {"status", ok ? "MIDI sent" : "failed"}});
        }
        return {{"ok", ok}, {"text", res.dump()}};
    }
    if (name == "read_current_patch") {
        std::string code = host_.getPatchCode ? host_.getPatchCode() : "";
        bool whole = false;
        std::string out = readTextOnDemand("current patch", code,
            input.value("search", ""), input.value("start_line", 0), input.value("end_line", 0), false, whole);
        if (host_.noteRead && whole) host_.noteRead("patch", code);
        if (host_.emitEvent) host_.emitEvent({{"ev", "toolDone"}, {"id", toolId}, {"name", name}, {"ok", true}, {"status", "read patch"}});
        return {{"ok", true}, {"text", out}};
    }
    if (name == "read_library") {
        std::string code = host_.getLibraryCode ? host_.getLibraryCode() : "";
        bool whole = false;
        std::string out = readTextOnDemand("library.js", code,
            input.value("search", ""), input.value("start_line", 0), input.value("end_line", 0), true, whole);
        if (host_.noteRead && whole) host_.noteRead("library", code);
        if (host_.emitEvent) host_.emitEvent({{"ev", "toolDone"}, {"id", toolId}, {"name", name}, {"ok", true}, {"status", "read library"}});
        return {{"ok", true}, {"text", out}};
    }
    if (name == "read_runtime") {
        bool whole = false;
        std::string out = readTextOnDemand("runtime.js", runtime_,
            input.value("search", ""), input.value("start_line", 0), input.value("end_line", 0), true, whole);
        if (host_.emitEvent) host_.emitEvent({{"ev", "toolDone"}, {"id", toolId}, {"name", name}, {"ok", true}, {"status", "read runtime"}});
        return {{"ok", true}, {"text", out}};
    }
    if (name == "list_media") {
        json res = host_.listMedia ? host_.listMedia() : json::array();
        if (host_.emitEvent) host_.emitEvent({{"ev", "toolDone"}, {"id", toolId}, {"name", name}, {"ok", true}, {"status", std::to_string(res.size()) + " files"}});
        return {{"ok", true}, {"text", res.dump()}};
    }
    if (name == "get_probes") {
        json res = host_.getProbes ? host_.getProbes() : json({{"nonzero", json::array()}});
        if (host_.emitEvent) host_.emitEvent({{"ev", "toolDone"}, {"id", toolId}, {"name", name}, {"ok", true}, {"status", "probes read"}});
        return {{"ok", true}, {"text", res.dump()}};
    }
    if (name == "list_patches") {
        json ctx = host_.getFileContext ? host_.getFileContext() : json::object();
        json names = ctx.value("patchNames", json::array());
        if (host_.emitEvent) host_.emitEvent({{"ev", "toolDone"}, {"id", toolId}, {"name", name}, {"ok", true}, {"status", std::to_string(names.size()) + " patches"}});
        return {{"ok", true}, {"text", names.dump()}};
    }
    if (name == "read_patch") {
        std::string pname = input.value("name", "");
        std::string src = host_.readNamedPatch ? host_.readNamedPatch(pname) : "";
        bool ok = !src.empty();
        if (host_.emitEvent) host_.emitEvent({{"ev", "toolDone"}, {"id", toolId}, {"name", name}, {"ok", ok}, {"status", ok ? "read" : "not found"}});
        return {{"ok", ok}, {"text", ok ? src : ("patch not found: " + pname)}};
    }
    if (name == "write_patch" || name == "write_library") {
        std::string file = (name == "write_library") ? "library" : "patch";
        if (file == "library" && host_.isLibraryEditable && !host_.isLibraryEditable()) {
            std::string err = "The current library is frozen (read-only). Ask the user to click Make my own copy first.";
            if (host_.emitEvent) host_.emitEvent({{"ev", "toolDone"}, {"id", toolId}, {"name", name}, {"file", file}, {"ok", false}, {"status", err}});
            return {{"ok", false}, {"text", err}};
        }
        if (host_.hasUnreadEdits && host_.hasUnreadEdits(file)) {
            if (host_.emitEvent) host_.emitEvent({{"ev", "toolDone"}, {"id", toolId}, {"name", name}, {"file", file}, {"ok", false}, {"status", "not written: you have unsaved edits"}});
            return {{"ok", false}, {"text", "Nothing was written: the user has edits in the editor that aren't saved, and you haven't read all of the "
                + file + ". Use edit_file, which keeps their changes. To replace the whole " + file + ", first read every line of it in one "
                + (file == "library" ? "read_library" : "read_current_patch") + " call (at most 251 lines) and keep their changes. If it is longer, ask the user to save first."}};
        }
        std::string snap = host_.snapshotFile ? host_.snapshotFile(file) : "";
        if (host_.emitEvent) host_.emitEvent({{"ev", "toolStatus"}, {"id", toolId}, {"status", "compiling\u2026"}});
        json res = host_.applyAndSave ? host_.applyAndSave(file, input.value("code", "")) : json({{"ok", false}, {"status", "no host"}});
        std::string libErr = res.value("libraryError", "");
        bool ok = res.value("ok", false) && !(file == "library" && !libErr.empty());
        std::string summary = (!libErr.empty() && file == "library") ? libErr : res.value("status", "");
        noteWrite(toolId, {{"file", file}, {"ok", ok}, {"status", summary}, {"snapshotPath", snap}});
        if (host_.emitEvent) {
            host_.emitEvent({
                {"ev", "toolDone"}, {"id", toolId}, {"name", name}, {"file", file},
                {"ok", ok}, {"status", summary},
                {"before", res.value("before", "")}, {"after", res.value("after", "")}
            });
        }
        return {{"ok", ok}, {"text", ok ? ("OK: " + summary) : ("ERROR: " + summary)}};
    }
    if (name == "edit_file") {
        std::string file = input.value("file", "patch");
        if (file == "library" && host_.isLibraryEditable && !host_.isLibraryEditable()) {
            std::string err = "The current library is frozen (read-only).";
            if (host_.emitEvent) host_.emitEvent({{"ev", "toolDone"}, {"id", toolId}, {"name", name}, {"file", file}, {"ok", false}, {"status", err}});
            return {{"ok", false}, {"text", err}};
        }
        // Accept both upstream `old`/`new` and legacy `old_text`/`new_text`
        std::string oldStr = input.contains("old") ? input.value("old", "") : input.value("old_text", "");
        std::string newStr = input.contains("new") ? input.value("new", "") : input.value("new_text", "");
        std::string snap = host_.snapshotFile ? host_.snapshotFile(file) : "";
        if (host_.emitEvent) host_.emitEvent({{"ev", "toolStatus"}, {"id", toolId}, {"status", "compiling\u2026"}});
        json res = host_.editAndSave
            ? host_.editAndSave(file, oldStr, newStr)
            : json({{"ok", false}, {"status", "no host"}});
        std::string libErr = res.value("libraryError", "");
        bool ok = res.value("ok", false) && !(file == "library" && !libErr.empty());
        std::string summary = (!libErr.empty() && file == "library") ? libErr : res.value("status", "");
        noteWrite(toolId, {{"file", file}, {"ok", ok}, {"status", summary}, {"snapshotPath", snap}});
        if (host_.emitEvent) {
            host_.emitEvent({
                {"ev", "toolDone"}, {"id", toolId}, {"name", name}, {"file", file},
                {"ok", ok}, {"status", summary},
                {"before", res.value("before", "")}, {"after", res.value("after", "")}
            });
        }
        return {{"ok", ok}, {"text", ok ? ("OK: " + summary) : ("ERROR: " + summary)}};
    }
    return {{"ok", false}, {"text", "unknown tool: " + name}};
}

void AISession::workerTurn(std::string userText, std::string model, std::string effort, bool showThinking) {
    size_t turnStart = 0;
    // The page may send the next prompt as soon as it has the event, so the session is free before that.
    // Never with mu_ held: the event goes through the window's lock, and a project load holds that one
    // while it asks for our state.
    const auto finish = [this](json ev) {
        busy_.store(false);
        // The chat of another project only needs to know that the session is free again.
        if (!emitForTurn(ev) && pageEvent_) pageEvent_(stateForPage());
    };
    const auto rollBack = [&]() {
        std::lock_guard<std::mutex> lk(mu_);
        if (turnIsCurrentLocked() && messages_.size() > turnStart) messages_.resize(turnStart);
    };
    if (host_.forgetReads) host_.forgetReads();  // long patches aren't kept from turn to turn
    struct KeyGuard {
        std::string key;
        ~KeyGuard() { scrubString(key); }
    } keyGuard;

    try {
        bool gem = isGeminiModel(model);
        keyGuard.key = loadApiKey(gem);
        const std::string& apiKey = keyGuard.key;
        if (apiKey.empty()) {
            finish({
                {"ev", "error"},
                {"message", gem ? "No Gemini API key saved yet — open Settings to add your Google AI Studio key (AIza…)"
                                : "No Anthropic API key saved yet — open Settings to add your Claude key (sk-ant-…)"},
                {"needsKey", true}
            });
            return;
        }

        {
            std::lock_guard<std::mutex> lk(mu_);
            turnStart = messages_.size();
            // Store only clean user text in history; live <context> is injected fresh per API request
            if (turnIsCurrentLocked()) messages_.push_back({{"role", "user"}, {"content", userText}});
        }

        if (host_.emitEvent) host_.emitEvent({{"ev", "turnStart"}});

        constexpr int kMaxRounds = 10;
        std::string lastStop = "end_turn";

        for (int round = 0; round < kMaxRounds; round++) {
            if (cancelToken_.isCancelled()) break;
            if (host_.emitEvent) host_.emitEvent({{"ev", "request"}, {"round", round}, {"attempt", 0}});

            std::vector<json> blocks;
            std::string stopReason, err;
            bool needsKey = false;

            bool ok = gem
                ? runGeminiRound(apiKey, model, effort, showThinking, round, blocks, stopReason, err, needsKey)
                : runClaudeRound(apiKey, model, effort, showThinking, round, blocks, stopReason, err, needsKey);

            if (cancelToken_.isCancelled()) break;
            if (!ok) {
                rollBack();
                finish({{"ev", "error"}, {"message", err}, {"needsKey", needsKey}});
                return;
            }

            lastStop = stopReason;
            {
                std::lock_guard<std::mutex> lk(mu_);
                if (turnIsCurrentLocked()) messages_.push_back({{"role", "assistant"}, {"content", blocks}});
            }

            if (stopReason == "tool_use") {
                json toolResults = json::array();
                for (const auto& b : blocks) {
                    if (cancelToken_.isCancelled()) break;
                    if (b.value("type", "") != "tool_use") continue;
                    std::string id = b.value("id", "");
                    std::string name = b.value("name", "");
                    json inp = b.value("input", json::object());
                    json r = executeTool(id, name, inp);
                    toolResults.push_back({
                        {"type", "tool_result"},
                        {"tool_use_id", id},
                        {"content", r.value("text", "")},
                        {"is_error", !r.value("ok", false)}
                    });
                }
                if (cancelToken_.isCancelled()) break;
                std::lock_guard<std::mutex> lk(mu_);
                if (turnIsCurrentLocked()) messages_.push_back({{"role", "user"}, {"content", toolResults}});
                continue;
            }
            break;
        }

        bool stopped = cancelToken_.isCancelled();
        // An answer cut off at the limit can end in a tool call without its result, which the next
        // request would be refused for.
        if (stopped || lastStop == "max_tokens") rollBack();
        {
            std::lock_guard<std::mutex> lk(mu_);
            if (turnIsCurrentLocked()) persistLocked();
        }
        finish({{"ev", "turnEnd"}, {"stopped", stopped}, {"stopReason", lastStop}});
    } catch (const std::exception& ex) {
        rollBack();
        finish({{"ev", "error"}, {"message", std::string("AI session error: ") + ex.what()}, {"needsKey", false}});
    } catch (...) {
        rollBack();
        finish({{"ev", "error"}, {"message", "unexpected AI session error"}, {"needsKey", false}});
    }
}

} // namespace up
