#ifndef _CRT_SECURE_NO_WARNINGS
#define _CRT_SECURE_NO_WARNINGS
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif

#include "UPVst3Plugin.h"
#include "UPWebView.h"
#include "UPWinUtils.h"

#include "pluginterfaces/base/ibstream.h"
#include "pluginterfaces/base/ustring.h"
#include "pluginterfaces/vst/vstspeaker.h"

#include <windows.h>

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <sstream>
#include <thread>

using namespace Steinberg;
using namespace Steinberg::Vst;
using json = nlohmann::json;
namespace fs = std::filesystem;

namespace up {

const FUID kUPInstrumentUID (0x5550496E, 0x73747275, 0x6D656E74, 0x496E5377);
const FUID kUPMidiEffectUID (0x55504D69, 0x64694566, 0x66656374, 0x496E5377);
const FUID kUPAudioEffectUID(0x55504175, 0x64696F46, 0x78456666, 0x496E5377);

static std::atomic<uint32_t> gNextInstanceSeq{1};
static constexpr size_t kMaxMediaBase64Bytes = 64ULL * 1024 * 1024;
static constexpr size_t kMaxStateBytes = 64ULL * 1024 * 1024;  // saving and restoring

// An agent's save that came too late. The page isn't told: it holds what the user typed.
static const char* const kTypedMeanwhile =
    "Nothing was saved: the user typed in the editor meanwhile. Read the code again and keep their changes.";

static const char* const kStopped = "Nothing was saved: the user stopped this, or loaded another project.";

static const char* const kChangedMeanwhile =
    "Nothing was saved: the code changed while the edit was made. Read it again, and make the edit to that.";

static bool refused(const std::string& err) { return err == kTypedMeanwhile || err == kStopped || err == kChangedMeanwhile; }

static json loadPrefsJson() {
    fs::path dir = localAppDataDir();
    if (dir.empty()) return json::object();
    std::ifstream f(dir / "prefs.json", std::ios::binary);
    if (!f) return json::object();
    json j = json::parse(f, nullptr, false);
    return j.is_object() ? j : json::object();
}

static std::string stringIn(const json& j, const char* key, const std::string& fallback = "") {
    const auto it = j.find(key);
    return it != j.end() && it->is_string() ? it->get<std::string>() : fallback;
}

static void savePrefsJson(const json& j) {
    fs::path dir = localAppDataDir();
    if (dir.empty()) return;
    std::error_code ec;
    fs::create_directories(dir, ec);
    FileSyncWin::writeTextFile(dir / "prefs.json", j.dump(2));
}

std::string UPVst3Plugin::loadThemePref() {
    return stringIn(loadPrefsJson(), "theme", "auto");
}

void UPVst3Plugin::saveThemePref(const std::string& theme) {
    json j = loadPrefsJson();
    j["theme"] = (theme == "dark" || theme == "light") ? theme : "auto";
    savePrefsJson(j);
}

int UPVst3Plugin::loadListedParamCount() {
    const json prefs = loadPrefsJson();
    const auto it = prefs.find("listedParameters");
    int n = it != prefs.end() && it->is_number_integer() ? it->get<int>() : 16;
    if (n != 0 && n != 8 && n != 16 && n != 32 && n != 64) n = 16;
    return n;
}

void UPVst3Plugin::saveListedParamCount(int count) {
    if (count != 0 && count != 8 && count != 16 && count != 32 && count != 64) count = 16;
    json j = loadPrefsJson();
    j["listedParameters"] = count;
    savePrefsJson(j);
}

std::string UPVst3Plugin::loadSampleFolderPref() {
    return stringIn(loadPrefsJson(), "sampleFolder");
}

void UPVst3Plugin::saveSampleFolderPref(const std::string& folder) {
    json j = loadPrefsJson();
    j["sampleFolder"] = folder;
    savePrefsJson(j);
}

static std::vector<std::string> splitChoices(const char* choices) {
    std::vector<std::string> out;
    if (!choices || !choices[0]) return out;
    const char* p = choices;
    while (true) {
        const char* sep = std::strchr(p, '\x1f');
        if (!sep) { out.emplace_back(p); break; }
        out.emplace_back(p, sep - p);
        p = sep + 1;
    }
    return out;
}

static std::string valueTextForDecl(const JSEParamDecl& d, float v) {
    if (!d.used) {
        char buf[32];
        std::snprintf(buf, sizeof buf, "%.2f", v);
        return buf;
    }
    auto labels = splitChoices(d.choices);
    if (!labels.empty()) {
        int idx = (int)std::lround(v);
        if (idx >= 0 && idx < (int)labels.size()) return labels[idx];
        return "";
    }
    if (!d.unit[0] && d.step == 1.0f && d.min == 0.0f && d.max == 1.0f) {
        return v >= 0.5f ? "On" : "Off";
    }
    std::string num;
    if (d.step > 0.0f && std::fmod(d.step, 1.0f) == 0.0f) {
        num = std::to_string((long)std::lround(v));
    } else if (v == 0.0f || !std::isfinite(v)) {
        num = "0";
    } else {
        int decimals = 2 - (int)std::floor(std::log10(std::fabs((double)v)));
        char buf[64];
        if (decimals <= 0) {
            double unit = std::pow(10.0, -decimals);
            std::snprintf(buf, sizeof buf, "%.0f", std::round(v / unit) * unit);
            num = buf;
        } else {
            int prec = decimals > 8 ? 8 : decimals;
            std::snprintf(buf, sizeof buf, "%.*f", prec, (double)v);
            num = buf;
            while (!num.empty() && num.back() == '0') num.pop_back();
            if (!num.empty() && num.back() == '.') num.pop_back();
        }
    }
    if (d.unit[0]) return num + " " + d.unit;
    return num;
}

UPVst3Plugin::UPVst3Plugin(PluginKind kind) : kind_(kind) {
    uint32_t seq = gNextInstanceSeq.fetch_add(1);
    instanceId_ = componentFourCC() + "-" + std::to_string(seq);
    inChans_ = (kind_ == PluginKind::Instrument) ? 0 : 2;
    outChans_ = 2;
    listedParams_ = loadListedParamCount();
}

UPVst3Plugin::~UPVst3Plugin() {
    closing_.store(true);
    stopMaintenanceTimer();
    ControlServer::instance().unregisterTarget(instanceId_);
    ai_.reset();
    stopMediaWorker();
    if (engine_) {
        JSEngineDestroy(engine_);
        engine_ = nullptr;
    }
}

std::string UPVst3Plugin::componentFourCC() const {
    switch (kind_) {
        case PluginKind::Instrument:  return "aumu";
        case PluginKind::MidiEffect:  return "aumf";
        case PluginKind::AudioEffect: return "aufx";
    }
    return "aumu";
}

std::string UPVst3Plugin::componentKindDescription() const {
    switch (kind_) {
        case PluginKind::Instrument:  return "instrument (VST3 Synth: MIDI in, no audio input)";
        case PluginKind::MidiEffect:  return "MIDI-controlled effect (VST3 Fx+MIDI: MIDI in + stereo audio in)";
        case PluginKind::AudioEffect: return "audio effect (VST3 Fx: stereo audio in, no MIDI)";
    }
    return "instrument";
}

void UPVst3Plugin::resolveResourcesDir() {
    HMODULE hMod = nullptr;
    GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                       reinterpret_cast<LPCWSTR>(&UPVst3Plugin::createInstrument), &hMod);
    wchar_t modPath[MAX_PATH * 2]{};
    if (hMod && GetModuleFileNameW(hMod, modPath, MAX_PATH * 2) > 0) {
        fs::path dllDir = fs::path(modPath).parent_path();
        std::error_code ec;
        fs::path candidates[] = {
            dllDir.parent_path() / "Resources",
            dllDir / "Resources",
            dllDir.parent_path().parent_path().parent_path() / "Extension" / "Resources",
            fs::current_path() / "Extension" / "Resources"
        };
        for (const auto& c : candidates) {
            if (fs::exists(c / "index.html", ec)) {
                resourcesDir_ = c;
                return;
            }
        }
    }
    resourcesDir_ = fs::current_path() / "Extension" / "Resources";
}

tresult PLUGIN_API UPVst3Plugin::initialize(FUnknown* context) {
    tresult res = SingleComponentEffect::initialize(context);
    if (res != kResultOk) return res;

    resolveResourcesDir();
    processContextRequirements.needTransportState().needTempo().needProjectTimeMusic().needCycleMusic();

    if (kind_ != PluginKind::Instrument) {
        addAudioInput(STR16("Audio In"), SpeakerArr::kStereo);
    }
    addAudioOutput(STR16("Audio Out"), SpeakerArr::kStereo);
    if (kind_ != PluginKind::AudioEffect) {
        addEventInput(STR16("MIDI In"), 16);
    }

    // 64 host parameters ("Knob 1" .. "Knob 64").
    // Respect `listedParams_` (0/8/16/32/64): slots < listedParams_ are kCanAutomate for DAW auto-populate;
    // remaining slots are still readable/writable & mappable via Configure without flooding the panel.
    for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++) {
        String128 title{};
        char nm[32];
        std::snprintf(nm, sizeof nm, "Knob %u", i + 1);
        UString128(nm).copyTo(title, 128);
        int32 flags = ((int)i < listedParams_) ? ParameterInfo::kCanAutomate : ParameterInfo::kNoFlags;
        parameters.addParameter(title, STR16(""), 0, 0.0, flags, static_cast<ParamID>(i));
    }

    // Hidden MIDI CC / AfterTouch / PitchBend / ProgramChange parameters for VST3 IMidiMapping
    if (kind_ != PluginKind::AudioEffect) {
        for (int ch = 0; ch < 16; ch++) {
            for (int ctrl = 0; ctrl < kMidiControllersPerChannel; ctrl++) {
                ParamID pid = kMidiParamBase + static_cast<ParamID>(ch * kMidiControllersPerChannel + ctrl);
                ParamValue defVal = (ctrl == 129) ? 0.5 : 0.0;
                parameters.addParameter(STR16("MIDI"), STR16(""), 0, defVal, ParameterInfo::kIsHidden, pid);
            }
        }
    }

    closing_.store(false);
    {
        std::lock_guard<std::mutex> lk(mediaMu_);
        mediaStop_ = false;
    }
    engine_ = JSEngineCreate();
    std::string rtSrc;
    if (FileSyncWin::readTextFile(resourcesDir_ / "runtime.js", rtSrc)) {
        JSEngineSetRuntimeSource(engine_, rtSrc.c_str());
    }

    files_ = std::make_unique<FileSyncWin>(resourcesDir_ / "default-library", resourcesDir_ / "empty-library");
    setupFileSyncCallbacks();
    if (files_->available()) {
        for (const auto& n : files_->notes()) pushHostLog("[files] " + n);
        applyLibraryToEngine();
        JSEngineSetMediaFiles(engine_, json(files_->mediaNames()).dump().c_str());
    }

    std::string initSrc = initialSource();
    if (initSrc.empty()) initSrc = "function process(inputs, outputs) {}\n";
    if (kind_ == PluginKind::Instrument) starterCode_ = initSrc;
    {
        std::lock_guard<std::mutex> lk(stateMu_);
        sourceCode_ = initSrc;
    }
    JSEngineSetPendingSource(engine_, initSrc.c_str());
    JSEngineAllocate(engine_, sampleRate_, maxFrames_, inChans_, outChans_);

    setupAISession();
    setupControlServer();
    startMaintenanceTimer();
    return kResultOk;
}

// With the window open its own timer does this. Without one, samples still have to reach the patch and
// a file changed in another editor still has to load. The timer runs where the host called initialize(),
// its main thread, never on the audio thread.
static std::recursive_mutex gTimersMu;  // held while one runs, so the plug-in can't go away under it
static std::unordered_map<UINT_PTR, UPVst3Plugin*> gTimers;

void UPVst3Plugin::startMaintenanceTimer() {
    std::lock_guard<std::recursive_mutex> lk(gTimersMu);
    maintenanceTimer_ = SetTimer(nullptr, 0, 100, [](HWND, UINT, UINT_PTR id, DWORD) { onMaintenanceTimer(id); });
    if (maintenanceTimer_) gTimers[maintenanceTimer_] = this;
}

void UPVst3Plugin::stopMaintenanceTimer() {
    std::lock_guard<std::recursive_mutex> lk(gTimersMu);
    if (!maintenanceTimer_) return;
    KillTimer(nullptr, maintenanceTimer_);
    const auto it = gTimers.find(maintenanceTimer_);
    if (it != gTimers.end() && it->second == this) gTimers.erase(it);
    maintenanceTimer_ = 0;
}

void UPVst3Plugin::onMaintenanceTimer(uintptr_t id) {
    std::lock_guard<std::recursive_mutex> lk(gTimersMu);
    const auto it = gTimers.find(id);
    if (it == gTimers.end()) return;
    UPVst3Plugin* self = it->second;
    {
        std::lock_guard<std::mutex> olk(self->obsMu_);
        if (self->observer_) return;
    }
    try { self->pollEngineMaintenance(); } catch (...) {}
}

tresult PLUGIN_API UPVst3Plugin::terminate() {
    closing_.store(true);
    stopMaintenanceTimer();
    ControlServer::instance().unregisterTarget(instanceId_);
    ai_.reset();
    stopMediaWorker();
    if (engine_) {
        JSEngineDeallocate(engine_);
        JSEngineDestroy(engine_);
        engine_ = nullptr;
    }
    files_.reset();
    return SingleComponentEffect::terminate();
}

void UPVst3Plugin::notifyObserver(const std::function<void(IPluginViewObserver*)>& fn) {
    std::lock_guard<std::mutex> lk(obsMu_);
    if (observer_) fn(observer_);
}

void UPVst3Plugin::setupFileSyncCallbacks() {
    if (!files_ || !files_->available()) return;

    files_->onLibraryChanged = [this](const std::string& src) {
        applyLibraryToEngine();
        pushHostLog("[files] the library (" + files_->library().name + ") changed on disk \u2014 restarting");
        notifyObserver([&](IPluginViewObserver* o) { o->onLibraryCodeChanged(src, true); });
    };
    files_->onLibraryListChanged = [this]() {
        notifyObserver([](IPluginViewObserver* o) { o->onLibraryFilesChanged(); });
    };
    files_->onLinkedPatchChanged = [this](const std::string& text, bool removed) {
        if (removed) {  // already unlinked by the poll, so a patch linked since stays linked
            pushHostLog("[files] " + text + " was removed \u2014 unlinked, keeping code");
            notifyObserver([](IPluginViewObserver* o) { o->onPatchFilesChanged(); });
            return;
        }
        const std::string& src = text;
        std::string name;
        bool switched = false;
        {
            // A link, an example or a project loaded since the poll read the file holds loadMu_, and a save
            // holds stateMu_: once either has changed the link or saved the file, this text is no longer the
            // file's, even if another file holds the same. Checked before anything changes, then the library
            // its @library line names and the code go in together.
            std::lock_guard<std::mutex> loading(loadMu_);
            std::lock_guard<std::mutex> lk(stateMu_);
            if (!files_->reportedLinkedTextIs(src)) return;
            switched = switchLibraryLocked(FileSyncWin::parseLibraryStamp(src));
            setSourceLocked(src);
            JSEngineSetPendingSource(engine_, src.c_str());
            name = files_->linkedPatch();
        }
        if (switched) notifyLibrarySwitched();
        pushHostLog("[files] " + name + " changed on disk \u2014 reloaded");
        notifyObserver([&](IPluginViewObserver* o) { o->onCodeChanged(src, true, false); });
    };
    files_->onPatchListChanged = [this]() {
        notifyObserver([](IPluginViewObserver* o) { o->onPatchFilesChanged(); });
    };
    files_->onMediaChanged = [this](const std::vector<std::string>& names, const std::vector<std::string>& changed) {
        JSEngineSetMediaFiles(engine_, json(names).dump().c_str());
        for (const auto& n : changed) {
            invalidateAndRedeliverMedia(n);
        }
        notifyObserver([&](IPluginViewObserver* o) {
            o->onMediaFilesChanged();
            for (const auto& n : changed) o->onMediaFileModified(n);
        });
    };
}

void UPVst3Plugin::setupAISession() {
    std::string guide, rt;
    FileSyncWin::readTextFile(resourcesDir_ / "claude-guide.md", guide);
    FileSyncWin::readTextFile(resourcesDir_ / "runtime.js", rt);

    AISessionHost host;
    host.emitEvent = [this](const json& ev) {
        notifyObserver([&](IPluginViewObserver* o) { o->onChatEvent(ev); });
    };
    host.getPatchCode = [this]() { return editorCode(false); };
    host.getLibraryCode = [this]() { return editorCode(true); };
    host.hasUnsavedEdits = [this](const std::string& file) { return unsavedCode(file == "library").has_value(); };
    host.hasUnreadEdits = [this](const std::string& file) { return hasUnreadEdits(UnsavedEdits::Chat, file == "library"); };
    host.noteRead = [this](const std::string& file, const std::string& code) {
        noteRead(UnsavedEdits::Chat, file == "library", code);
    };
    host.forgetReads = [this]() {
        std::lock_guard<std::mutex> lk(stateMu_);
        patchEdits_.forgetRead(UnsavedEdits::Chat);
        libraryEdits_.forgetRead(UnsavedEdits::Chat);
    };
    host.isLibraryEditable = [this]() { return files_ && files_->available() && files_->library().editable; };
    host.isEngineAlive = [this]() { return secondsSinceLastRender() < 0.5; };
    host.readNamedPatch = [this](const std::string& name) {
        std::string out;
        if (files_ && files_->readPatch(name, out)) return out;
        return std::string();
    };
    host.snapshotFile = [this](const std::string& file) -> std::string {
        if (!files_ || !files_->available()) return {};
        if (file == "library") return files_->snapshotLibrary();
        if (!files_->linkedPatch().empty()) return files_->snapshotPatch(files_->linkedPatch());
        return {};
    };
    host.getFileContext = [this]() {
        json ctx;
        std::string lp = files_ ? files_->linkedPatch() : "";
        ctx["patchName"] = !lp.empty() ? ("patches/" + lp) : "(not linked to a file)";
        ctx["libraryName"] = files_ ? files_->library().name : "Default";
        ctx["patchNames"] = files_ ? json(files_->patchNames()) : json::array();
        ctx["kind"] = componentKindDescription();
        char fmt[128];
        std::snprintf(fmt, sizeof fmt, "%.0f Hz, %u in / %u out", sampleRate_, inChans_, outChans_);
        ctx["format"] = fmt;
        ctx["params"] = paramDeclsJSON();
        ctx["status"] = lastStatus();
        ctx["libraryError"] = lastLibraryError();
        return ctx;
    };
    host.applyAndSave = [this](const std::string& file, const std::string& code) -> json {
        bool isLib = (file == "library");
        const uint64_t mark = requestMark();
        std::string before = editorCode(isLib);
        std::string synErr;
        std::string applied = code;
        if (isLib) {
            synErr = saveLibraryCode(applied, false, UnsavedEdits::Chat);
            if (!refused(synErr)) notifyObserver([&](IPluginViewObserver* o) { o->onLibraryCodeChanged(currentLibraryCode(), false); });
        } else {
            SavePatchOptions opts;
            opts.stampLibrary = true;
            opts.writer = UnsavedEdits::Chat;
            synErr = savePatchCode(applied, opts);
            applied = currentSourceCode();
            if (!refused(synErr)) notifyObserver([&](IPluginViewObserver* o) { o->onCodeChanged(applied, false, true); });
        }
        if (!synErr.empty()) {
            return {{"ok", false}, {"status", synErr}, {"isError", true}, {"libraryError", isLib ? synErr : ""}, {"before", before}, {"after", applied}};
        }
        json res = waitForCompileResult(1200, isLib, mark);
        res["before"] = before;
        res["after"] = applied;
        return res;
    };
    host.editAndSave = [this](const std::string& file, const std::string& oldText, const std::string& newText) -> json {
        bool isLib = (file == "library");
        const uint64_t mark = requestMark();
        std::string cur = editorCode(isLib);
        auto pos = cur.find(oldText);
        if (oldText.empty() || pos == std::string::npos) {
            return {{"ok", false}, {"count", 0}, {"status", "old text not found in " + file}, {"before", cur}, {"after", cur}};
        }
        std::string updated = cur;
        updated.replace(pos, oldText.size(), newText);
        std::string synErr;
        if (isLib) {
            synErr = saveLibraryCode(updated, false, UnsavedEdits::Chat, cur);
            if (!refused(synErr)) notifyObserver([&](IPluginViewObserver* o) { o->onLibraryCodeChanged(currentLibraryCode(), false); });
        } else {
            SavePatchOptions opts;
            opts.stampLibrary = true;
            opts.writer = UnsavedEdits::Chat;
            opts.editOf = cur;
            synErr = savePatchCode(updated, opts);
            updated = currentSourceCode();
            if (!refused(synErr)) notifyObserver([&](IPluginViewObserver* o) { o->onCodeChanged(updated, false, true); });
        }
        if (!synErr.empty()) {
            return {{"ok", false}, {"count", 1}, {"status", synErr}, {"isError", true}, {"libraryError", isLib ? synErr : ""}, {"before", cur}, {"after", updated}};
        }
        json res = waitForCompileResult(1200, isLib, mark);
        res["count"] = 1;
        res["before"] = cur;
        res["after"] = updated;
        return res;
    };
    host.quickRevert = [this](const std::string& file, const std::string& code) -> std::string {
        if (file == "library") {
            std::string err = saveLibraryCode(code, false);
            notifyObserver([&](IPluginViewObserver* o) { o->onLibraryCodeChanged(currentLibraryCode(), false); });
            return err;
        }
        std::string err = savePatchCode(code, {});
        std::string cur = currentSourceCode();
        notifyObserver([&](IPluginViewObserver* o) { o->onCodeChanged(cur, false, true); });
        return err;
    };
    host.canvasAct = [this](const json& cmd) -> json {
        std::shared_ptr<UiAgentChannel> ch;
        {
            std::lock_guard<std::mutex> lk(obsMu_);
            if (observer_) ch = observer_->uiAgentChannel();
        }
        if (!ch || !ch->invoke) {
            return {{"ok", false}, {"error", "Studio UI window is not open."}};
        }
        return ch->invoke("canvas", cmd, 2500);
    };
    host.setParam = [this](const json& body) -> json {
        int idx = body.value("index", -1);
        std::string name = body.value("name", "");
        if (idx < 0 && !name.empty()) {
            std::lock_guard<std::mutex> lk(stateMu_);
            for (int i = 0; i < JSE_MAX_PARAMS; i++) {
                if (decls_[i].used && std::string(decls_[i].name) == name) { idx = i; break; }
            }
        }
        if (idx < 0 || idx >= JSE_MAX_PARAMS) return {{"ok", false}, {"error", "parameter not found"}};
        const float val = setParamFromUI((uint32_t)idx, body.value("value", 0.0f), "");
        return {{"ok", true}, {"index", idx}, {"value", val}, {"text", formatParamValue((uint32_t)idx, val)}};
    };
    host.sendMidi = [this](const json& body) { return sendMidiFromAgent(body); };
    host.getProbes = [this]() -> json {
        std::vector<float> buf(JSE_MAX_PROBES, 0.0f);
        if (engine_) JSEngineCopyProbeValues(engine_, buf.data());
        json nonzero = json::array();
        for (uint32_t i = 0; i < JSE_MAX_PROBES && nonzero.size() < 128; i++) {
            if (buf[i] != 0.0f && std::isfinite(buf[i])) {
                nonzero.push_back({{"index", i}, {"value", buf[i]}});
            }
        }
        return {{"nonzero", nonzero}};
    };
    host.listMedia = [this]() -> json {
        return files_ ? json(files_->mediaNames()) : json::array();
    };
    host.persistState = [this](const std::string& persisted) {
        std::lock_guard<std::mutex> lk(stateMu_);
        chatStateJSON_ = persisted;
    };

    ai_ = std::make_unique<AISession>(std::move(host), guide, rt);
}

void UPVst3Plugin::setupControlServer() {
    ControlTarget t;
    t.id = instanceId_;

    t.getSummary = [this]() -> json {
        float recent = 0.0f, peak = 0.0f;
        if (engine_) JSEngineGetLoad(engine_, &recent, &peak);
        int paramCount = 0;
        {
            std::lock_guard<std::mutex> lk(stateMu_);
            for (int i = 0; i < JSE_MAX_PARAMS; i++) if (decls_[i].used) paramCount++;
        }
        return {
            {"id", instanceId_},
            {"component", componentFourCC()},
            {"kind", componentKindDescription()},
            {"sampleRate", sampleRate_},
            {"inChannels", inChans_},
            {"outChannels", outChans_},
            {"engineAlive", secondsSinceLastRender() < 0.5},
            {"loadRecent", recent},
            {"loadPeak", peak},
            {"linkedPatch", files_ ? files_->linkedPatch() : ""},
            {"library", files_ ? files_->library().name : "Default"},
            {"status", lastStatus()},
            {"isError", lastIsError()},
            {"libraryError", lastLibraryError()},
            {"paramCount", paramCount}
        };
    };

    t.getState = [this]() -> json {
        float vals[JSE_MAX_PARAMS]{};
        if (engine_) JSEngineCopyParamValues(engine_, vals);
        json params = json::array();
        {
            std::lock_guard<std::mutex> lk(stateMu_);
            for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++) {
                if (!decls_[i].used) continue;
                const auto& d = decls_[i];
                params.push_back({
                    {"index", i}, {"name", d.name}, {"value", vals[i]},
                    {"text", valueTextForDecl(d, vals[i])},
                    {"min", d.min}, {"max", d.max}, {"default", d.def},
                    {"step", d.step}, {"curve", d.curve == 1 ? "log" : "linear"}, {"unit", d.unit}
                });
            }
        }
        const std::string code = editorCode(false), libraryCode = editorCode(true);
        noteRead(UnsavedEdits::Mcp, false, code);
        noteRead(UnsavedEdits::Mcp, true, libraryCode);
        return {
            {"id", instanceId_},
            {"component", componentFourCC()},
            {"code", code},
            {"unsavedEdits", unsavedCode(false).has_value()},
            {"libraryCode", libraryCode},
            {"libraryUnsavedEdits", unsavedCode(true).has_value()},
            {"libraryEditable", files_ && files_->available() && files_->library().editable},
            {"library", files_ ? files_->library().name : "Default"},
            {"linkedPatch", files_ ? files_->linkedPatch() : ""},
            {"status", lastStatus()},
            {"isError", lastIsError()},
            {"libraryError", lastLibraryError()},
            {"engineAlive", secondsSinceLastRender() < 0.5},
            {"params", params},
            {"logs", recentLogs()},
            {"patchFiles", files_ ? json(files_->patchNames()) : json::array()},
            {"examples", files_ ? files_->examples() : json::array()}
        };
    };

    const json unread = {{"ok", false}, {"error", "The user has edits in the code editor that aren't saved, and you haven't read them. "
                                                  "Call get_state, keep their changes, and send the code again."}};
    t.setPatch = [this, unread](const json& body) -> json {
        if (hasUnreadEdits(UnsavedEdits::Mcp, false)) return unread;
        SavePatchOptions opts;
        opts.resetState = body.value("reset", false);
        opts.resetParams = body.value("reload", false);
        opts.stampLibrary = true;
        opts.writer = UnsavedEdits::Mcp;
        int waitMs = std::clamp(body.value("waitMs", 800), 0, 2000);
        const uint64_t mark = requestMark();
        std::string synErr = savePatchCode(body.value("code", ""), opts);
        std::string cur = currentSourceCode();
        if (!refused(synErr)) notifyObserver([&](IPluginViewObserver* o) { o->onCodeChanged(cur, false, true); });
        if (!synErr.empty()) {
            return {{"ok", false}, {"status", synErr}, {"isError", true}, {"libraryError", lastLibraryError()}};
        }
        return waitForCompileResult(waitMs, false, mark);
    };

    t.editPatch = [this](const json& body) -> json {
        std::string oldText = body.value("old_text", "");
        std::string newText = body.value("new_text", "");
        int waitMs = std::clamp(body.value("waitMs", 800), 0, 2000);
        std::string cur = editorCode(false);
        auto pos = cur.find(oldText);
        if (oldText.empty() || pos == std::string::npos) {
            return {{"ok", false}, {"error", "old_text not found in current patch"}};
        }
        SavePatchOptions opts;
        opts.stampLibrary = true;
        opts.writer = UnsavedEdits::Mcp;
        opts.editOf = cur;
        cur.replace(pos, oldText.size(), newText);
        const uint64_t mark = requestMark();
        std::string synErr = savePatchCode(cur, opts);
        std::string updated = currentSourceCode();
        if (!refused(synErr)) notifyObserver([&](IPluginViewObserver* o) { o->onCodeChanged(updated, false, true); });
        if (!synErr.empty()) {
            return {{"ok", false}, {"status", synErr}, {"isError", true}};
        }
        return waitForCompileResult(waitMs, false, mark);
    };

    t.setLibrary = [this, unread](const json& body) -> json {
        if (hasUnreadEdits(UnsavedEdits::Mcp, true)) return unread;
        if (!files_ || !files_->available() || !files_->library().editable) {
            return {{"ok", false}, {"error", "Current library is frozen (read-only). Make a copy first."}};
        }
        std::string code = body.value("code", "");
        int waitMs = std::clamp(body.value("waitMs", 800), 0, 2000);
        const uint64_t mark = requestMark();
        std::string synErr = saveLibraryCode(code, false, UnsavedEdits::Mcp);
        if (!refused(synErr)) notifyObserver([&](IPluginViewObserver* o) { o->onLibraryCodeChanged(currentLibraryCode(), false); });
        if (!synErr.empty()) {
            return {{"ok", false}, {"status", synErr}, {"isError", true}, {"libraryError", synErr}};
        }
        return waitForCompileResult(waitMs, true, mark);
    };

    t.setParam = [this](const json& body) -> json {
        int idx = body.value("index", -1);
        std::string name = body.value("name", "");
        if (idx < 0 && !name.empty()) {
            std::lock_guard<std::mutex> lk(stateMu_);
            for (int i = 0; i < JSE_MAX_PARAMS; i++) {
                if (decls_[i].used && std::string(decls_[i].name) == name) { idx = i; break; }
            }
        }
        if (idx < 0 || idx >= JSE_MAX_PARAMS) return {{"ok", false}, {"error", "parameter not found"}};
        const float val = setParamFromUI((uint32_t)idx, body.value("value", 0.0f), "");
        return {{"ok", true}, {"index", idx}, {"value", val}, {"text", formatParamValue((uint32_t)idx, val)}};
    };

    t.sendMidi = [this](const json& body) { return sendMidiFromAgent(body); };

    t.loadExample = [this](const json& body) -> json {
        std::string name = body.value("name", "");
        std::string libId = body.value("library", "");
        const uint64_t mark = requestMark();
        if (!loadExamplePatch(name, libId, true)) return {{"ok", false}, {"error", "example not found: " + name}};
        return waitForCompileResult(800, false, mark);
    };

    t.linkPatch = [this](const json& body) -> json {
        std::string name = body.value("name", "");
        const uint64_t mark = requestMark();
        if (!linkPatchFile(name, true)) return {{"ok", false}, {"error", "patch not found: " + name}};
        return waitForCompileResult(800, false, mark);
    };

    t.getProbes = [this]() -> json {
        std::vector<float> buf(JSE_MAX_PROBES, 0.0f);
        if (engine_) JSEngineCopyProbeValues(engine_, buf.data());
        json nonzero = json::array();
        for (uint32_t i = 0; i < JSE_MAX_PROBES && nonzero.size() < 256; i++) {
            if (buf[i] != 0.0f && std::isfinite(buf[i])) {
                nonzero.push_back({{"index", i}, {"value", buf[i]}});
            }
        }
        return {{"nonzero", nonzero}};
    };

    t.uiAgent = [this](const json& body) -> json {
        std::shared_ptr<UiAgentChannel> ch;
        {
            std::lock_guard<std::mutex> lk(obsMu_);
            if (observer_) ch = observer_->uiAgentChannel();
        }
        if (!ch || !ch->invoke) {
            return {{"ok", false}, {"error", "Plugin editor window is not open. Open the plugin UI in Ableton first."}};
        }
        std::string op = body.value("op", "snapshot");
        json payload = body.contains("payload") ? body["payload"] : json::object();
        int timeoutMs = std::clamp(body.value("timeoutMs", 2500), 200, 5000);
        return ch->invoke(op, payload, timeoutMs);
    };

    ControlServer::instance().registerTarget(instanceId_, std::move(t));
}

// On an agent's thread, after its save. The main thread's timer takes the results from the engine: they
// change the host's parameters, which only that thread may do.
// `before` is requestMark() from before the save: the save's own request is the newest this thread made
// after it (saves ask the engine on the caller's thread, under stateMu_), so another thread's save in
// between can't hand this caller its result. A save that asked for nothing waits for the newest request.
uint64_t UPVst3Plugin::requestMark() const {
    return engine_ ? JSEngineLastRequestFromThisThread(engine_) : 0;
}

json UPVst3Plugin::waitForCompileResult(int waitMs, bool forLibrary, uint64_t before) {
    const uint64_t mine = engine_ ? JSEngineLastRequestFromThisThread(engine_) : 0;
    const bool own = mine > before;
    const uint64_t asked = own ? mine : (engine_ ? JSEngineRequestedCompile(engine_) : 0);
    // Done once the main thread has taken that compile's parameters too (pollEngineMaintenance).
    const auto done = [&] { return compileNoted_.load(std::memory_order_acquire) >= asked; };
    const int capped = std::clamp(waitMs, 0, 2000);
    for (int waited = 0; waited < capped && !done() && !closing_.load() && secondsSinceLastRender() < 0.5; waited += 20) {
        std::this_thread::sleep_for(std::chrono::milliseconds(20));
    }
    if (!done()) {  // what the status says is still about the code before this
        const bool alive = secondsSinceLastRender() < 0.5;
        return {
            {"ok", true},
            {"pending", true},
            {"engineAlive", alive},
            {"status", alive ? "Saved. The audio engine hasn't compiled it yet, so it isn't known whether it runs."
                             : "Saved, but not compiled: the audio engine is off. It compiles when the DAW's audio runs."},
            {"isError", false},
            {"libraryError", ""},
            {"params", paramDeclsArray()},
            {"logs", recentLogs()}
        };
    }
    bool isErr = lastIsError();
    std::string status = lastStatus();
    std::string libErr = lastLibraryError();
    bool replaced = false;
    if (own) {
        // Its own compile's result: the live status may since carry a later block's news (a media
        // callback's error, say), which isn't this save's.
        char st[JSE_STATUS_CAP]{}, lib[JSE_STATUS_CAP]{};
        bool e = false;
        const int r = JSEngineCopyCompileResult(engine_, mine, st, sizeof st, &e, lib, sizeof lib);
        if (r == JSE_COMPILE_DONE || r == JSE_COMPILE_REPLACED) {
            status = st;
            isErr = e;
            libErr = lib;
            replaced = (r == JSE_COMPILE_REPLACED);
        } else if (r == JSE_COMPILE_FORGOTTEN) {
            // The engine no longer keeps its result (8 newer blocks have taken requests since), nor whether
            // it ran or a newer save took its place first: the live status is a later compile's, so it's given
            // as that, not as this save's.
            return {
                {"ok", true},
                {"unknown", true},
                {"engineAlive", secondsSinceLastRender() < 0.5},
                {"status", "Saved, but newer saves have reached the audio engine since and this one's outcome is no "
                           "longer available: it may have compiled, or been replaced before it ran. The newest "
                           "compile says: " + status +
                           (libErr.empty() ? std::string() : " Library: " + libErr)},
                {"isError", false},
                {"libraryError", ""},
                {"currentStatus", status},
                {"currentIsError", isErr},
                {"currentLibraryError", libErr},
                {"params", paramDeclsArray()},
                {"logs", recentLogs()}
            };
        }
    }
    if (replaced) {
        // Not wrong, it just never ran: the newer save's outcome is its own, so an error there isn't this one's.
        return {
            {"ok", true},
            {"superseded", true},
            {"engineAlive", secondsSinceLastRender() < 0.5},
            {"status", "Saved, but a newer save replaced it before the audio engine compiled it, so this code never "
                       "ran. The newer save's compile says: " + status +
                       (libErr.empty() ? std::string() : " Library: " + libErr)},
            {"isError", false},
            {"libraryError", ""},
            {"replacementStatus", status},
            {"replacementIsError", isErr},
            {"replacementLibraryError", libErr},
            {"note", "A newer save replaced this one before the audio engine compiled it, so this code never ran."},
            {"params", paramDeclsArray()},
            {"logs", recentLogs()}
        };
    }
    bool ok = forLibrary ? libErr.empty() : !isErr;
    return {
        {"ok", ok},
        {"engineAlive", secondsSinceLastRender() < 0.5},
        {"status", status},
        {"isError", isErr},
        {"libraryError", libErr},
        {"params", paramDeclsArray()},
        {"logs", recentLogs()}
    };
}

// ---------------------------------------------------------------------------
// VST3 audio setup, processing, MIDI, parameters & state
// ---------------------------------------------------------------------------

tresult PLUGIN_API UPVst3Plugin::setBusArrangements(
    SpeakerArrangement* inputs, int32 numIns,
    SpeakerArrangement* outputs, int32 numOuts) {
    if (numOuts != 1 || outputs[0] != SpeakerArr::kStereo) return kResultFalse;
    if (kind_ == PluginKind::Instrument) {
        if (numIns != 0) return kResultFalse;
    } else {
        if (numIns != 1 || inputs[0] != SpeakerArr::kStereo) return kResultFalse;
    }
    return SingleComponentEffect::setBusArrangements(inputs, numIns, outputs, numOuts);
}

tresult PLUGIN_API UPVst3Plugin::canProcessSampleSize(int32 symbolicSampleSize) {
    return symbolicSampleSize == kSample32 ? kResultTrue : kResultFalse;
}

tresult PLUGIN_API UPVst3Plugin::setupProcessing(ProcessSetup& newSetup) {
    sampleRate_ = newSetup.sampleRate > 0 ? newSetup.sampleRate : 48000.0;
    maxFrames_ = newSetup.maxSamplesPerBlock > 0 ? (uint32_t)newSetup.maxSamplesPerBlock : 512;
    inChans_ = (kind_ == PluginKind::Instrument) ? 0 : 2;
    outChans_ = 2;
    if (engine_) {
        JSEngineAllocate(engine_, sampleRate_, maxFrames_, inChans_, outChans_);
    }
    return SingleComponentEffect::setupProcessing(newSetup);
}

tresult PLUGIN_API UPVst3Plugin::setActive(TBool state) {
    if (!state) {
        midiBlock_.clear();
        if (engine_) JSEngineRequestHostReset(engine_);
    }
    return SingleComponentEffect::setActive(state);
}

void UPVst3Plugin::processIncomingEvents(ProcessData& data, uint32_t scaleSlot) {
    // Without any samples the events wait for the next block.
    const uint32_t lastFrame = data.numSamples > 0 ? (uint32_t)data.numSamples - 1 : 0;

    if (data.inputParameterChanges) {
        int32 numParamsChanged = data.inputParameterChanges->getParameterCount();
        for (int32 i = 0; i < numParamsChanged; i++) {
            IParamValueQueue* q = data.inputParameterChanges->getParameterData(i);
            if (!q) continue;
            ParamID pid = q->getParameterId();
            int32 numPts = q->getPointCount();
            if (numPts <= 0) continue;

            if (pid < JSE_MAX_PARAMS) {
                int32 offset = 0;
                ParamValue val = 0.0;
                if (q->getPoint(numPts - 1, offset, val) == kResultOk) {
                    const auto& sc = scales_[scaleSlot][pid];
                    float realV = JSEParamValueAt(
                        sc.used.load(std::memory_order_relaxed) != 0,
                        sc.min.load(std::memory_order_relaxed),
                        sc.max.load(std::memory_order_relaxed),
                        sc.step.load(std::memory_order_relaxed),
                        sc.curve.load(std::memory_order_relaxed),
                        (float)val);
                    JSEngineSetParamValue(engine_, (uint32_t)pid, realV);
                }
            } else if (pid >= kMidiParamBase && kind_ != PluginKind::AudioEffect) {
                uint32_t rel = pid - kMidiParamBase;
                uint8_t ch = (uint8_t)((rel / kMidiControllersPerChannel) & 0x0F);
                uint32_t ctrl = rel % kMidiControllersPerChannel;
                for (int32 p = 0; p < numPts; p++) {
                    int32 offset = 0;
                    ParamValue val = 0.0;
                    if (q->getPoint(p, offset, val) != kResultOk) continue;
                    uint32_t off = offset > 0 ? std::min<uint32_t>((uint32_t)offset, lastFrame) : 0;
                    if (ctrl < 128) {
                        uint8_t msg[3] = { uint8_t(0xB0 | ch), uint8_t(ctrl), uint8_t(std::clamp((int)std::lround(val * 127.0), 0, 127)) };
                        midiBlock_.add(off, msg, 3);
                    } else if (ctrl == 128) {
                        uint8_t msg[2] = { uint8_t(0xD0 | ch), uint8_t(std::clamp((int)std::lround(val * 127.0), 0, 127)) };
                        midiBlock_.add(off, msg, 2);
                    } else if (ctrl == 129) {
                        int pb = std::clamp((int)std::lround(val * 16383.0), 0, 16383);
                        uint8_t msg[3] = { uint8_t(0xE0 | ch), uint8_t(pb & 0x7F), uint8_t((pb >> 7) & 0x7F) };
                        midiBlock_.add(off, msg, 3);
                    } else if (ctrl == 130) {
                        uint8_t msg[2] = { uint8_t(0xC0 | ch), uint8_t(std::clamp((int)std::lround(val * 127.0), 0, 127)) };
                        midiBlock_.add(off, msg, 2);
                    }
                }
            }
        }
    }

    if (data.inputEvents && kind_ != PluginKind::AudioEffect) {
        int32 nEv = data.inputEvents->getEventCount();
        for (int32 i = 0; i < nEv; i++) {
            Event ev{};
            if (data.inputEvents->getEvent(i, ev) != kResultOk) continue;
            uint32_t off = ev.sampleOffset > 0 ? std::min<uint32_t>((uint32_t)ev.sampleOffset, lastFrame) : 0;
            if (ev.type == Event::kNoteOnEvent) {
                uint8_t ch = (uint8_t)(ev.noteOn.channel & 0x0F);
                uint8_t note = (uint8_t)std::clamp((int)ev.noteOn.pitch, 0, 127);
                uint8_t vel = (uint8_t)std::clamp((int)std::lround(ev.noteOn.velocity * 127.0f), 0, 127);
                uint8_t msg[3] = { uint8_t(0x90 | ch), note, vel };
                midiBlock_.add(off, msg, 3);
            } else if (ev.type == Event::kNoteOffEvent) {
                uint8_t ch = (uint8_t)(ev.noteOff.channel & 0x0F);
                uint8_t note = (uint8_t)std::clamp((int)ev.noteOff.pitch, 0, 127);
                uint8_t vel = (uint8_t)std::clamp((int)std::lround(ev.noteOff.velocity * 127.0f), 0, 127);
                uint8_t msg[3] = { uint8_t(0x80 | ch), note, vel };
                midiBlock_.add(off, msg, 3);
            } else if (ev.type == Event::kPolyPressureEvent) {
                uint8_t ch = (uint8_t)(ev.polyPressure.channel & 0x0F);
                uint8_t note = (uint8_t)std::clamp((int)ev.polyPressure.pitch, 0, 127);
                uint8_t pr = (uint8_t)std::clamp((int)std::lround(ev.polyPressure.pressure * 127.0f), 0, 127);
                uint8_t msg[3] = { uint8_t(0xA0 | ch), note, pr };
                midiBlock_.add(off, msg, 3);
            }
        }
    }
}

void UPVst3Plugin::processAudioChunks(ProcessData& data, uint32_t totalFrames) {
    // Chunk safely by maxFrames_ so hosts passing numSamples > maxFrames_ never overflow engine buffers
    const uint32_t inBusCh = (inChans_ > 0 && data.numInputs > 0 && data.inputs[0].numChannels > 0 && data.inputs[0].channelBuffers32)
        ? std::min<uint32_t>(inChans_, static_cast<uint32_t>(data.inputs[0].numChannels))
        : 0;
    const uint32_t outBusCh = (data.numOutputs > 0 && data.outputs[0].numChannels > 0 && data.outputs[0].channelBuffers32)
        ? std::min<uint32_t>(outChans_, static_cast<uint32_t>(data.outputs[0].numChannels))
        : 0;

    // Where the host is, for a canvas that follows it. No tempo or no position: nothing to follow.
    const ProcessContext* ctx = data.processContext;
    const uint32 kFollow = ProcessContext::kTempoValid | ProcessContext::kProjectTimeMusicValid;
    const bool follow = ctx && (ctx->state & kFollow) == kFollow && ctx->tempo > 0 && ctx->sampleRate > 0;
    const bool hostPlaying = follow && (ctx->state & ProcessContext::kPlaying);
    const double quartersPerFrame = follow ? ctx->tempo / 60.0 / ctx->sampleRate : 0;
    const uint32 kLoop = ProcessContext::kCycleActive | ProcessContext::kCycleValid;
    const bool looping = follow && (ctx->state & kLoop) == kLoop && ctx->cycleEndMusic > ctx->cycleStartMusic;
    const double loopStart = looping ? ctx->cycleStartMusic : 0, loopEnd = looping ? ctx->cycleEndMusic : 0;

    bool anyNonSilent = false;
    midiBlock_.sort();
    uint32_t pos = 0;
    while (pos < totalFrames) {
        const uint32_t chunk = std::min<uint32_t>(totalFrames - pos, maxFrames_);
        JSEngineClearMIDI(engine_);
        if (pos == 0) JSEngineDrainQueuedMIDI(engine_);
        midiBlock_.take(pos + chunk, JSEngineMIDIRoom(engine_), [this, pos](uint32_t off, const uint8_t* bytes, uint32_t length) {
            JSEnginePushMIDI(engine_, off - pos, bytes, length);
        });

        JSEngineZeroInputs(engine_, chunk);
        for (uint32_t ch = 0; ch < inBusCh; ch++) {
            float* dst = JSEngineInputChannel(engine_, ch);
            const float* src = data.inputs[0].channelBuffers32[ch];
            if (dst && src) std::memcpy(dst, src + pos, chunk * sizeof(float));
        }

        double quarters = follow ? ctx->projectTimeMusic + pos * quartersPerFrame : 0;
        if (looping && ctx->projectTimeMusic < loopEnd && quarters >= loopEnd) quarters -= loopEnd - loopStart;
        JSEngineSetTransport(engine_, hostPlaying, follow ? ctx->tempo : 0, quarters, loopStart, loopEnd);
        JSEngineZeroOutputs(engine_, chunk);
        bool ok = JSEngineProcess(engine_, chunk);
        if (ok) anyNonSilent = true;

        for (uint32_t ch = 0; ch < outBusCh; ch++) {
            float* dst = data.outputs[0].channelBuffers32[ch];
            const float* src = ok ? JSEngineOutputChannel(engine_, ch) : nullptr;
            if (dst) {
                if (src) std::memcpy(dst + pos, src, chunk * sizeof(float));
                else std::memset(dst + pos, 0, chunk * sizeof(float));
            }
        }
        pos += chunk;
    }
    midiBlock_.clear();

    // Mix live one-shot sample preview directly into DAW output (works even when transport/canvas is paused!)
    const uint64_t stopGen = previewStopGen_.load(std::memory_order_acquire);
    if (stopGen != seenStopGen_) {
        seenStopGen_ = stopGen;
        activePreview_.reset();
        previewCursor_ = 0;
    }
    const uint64_t trigGen = previewGen_.load(std::memory_order_acquire);
    if (trigGen != seenPreviewGen_) {
        if (previewMu_.try_lock()) {
            activePreview_ = pendingPreview_;
            seenPreviewGen_ = trigGen;
            previewCursor_ = 0;
            previewMu_.unlock();
        }
    }
    if (activePreview_ && activePreview_->frames > 0 && outBusCh > 0 && data.outputs[0].channelBuffers32) {
        const uint32_t rem = (previewCursor_ < activePreview_->frames) ? (activePreview_->frames - previewCursor_) : 0;
        const uint32_t nMix = std::min<uint32_t>(totalFrames, rem);
        if (nMix > 0) {
            float* outL = data.outputs[0].channelBuffers32[0];
            float* outR = (outBusCh > 1) ? data.outputs[0].channelBuffers32[1] : nullptr;
            const float* pL = activePreview_->left.data() + previewCursor_;
            const float* pR = activePreview_->right.data() + previewCursor_;
            for (uint32_t i = 0; i < nMix; i++) {
                if (outL) outL[i] = std::tanh(outL[i] + pL[i] * 0.85f);
                if (outR) outR[i] = std::tanh(outR[i] + pR[i] * 0.85f);
            }
            previewCursor_ += nMix;
            anyNonSilent = true;
        }
        if (previewCursor_ >= activePreview_->frames) {
            activePreview_.reset();
            previewCursor_ = 0;
        }
    }

    if (outBusCh > 0) {
        data.outputs[0].silenceFlags = anyNonSilent ? 0 : ((1ULL << outBusCh) - 1);
    }
}

tresult PLUGIN_API UPVst3Plugin::process(ProcessData& data) {
    if (!engine_) return kResultOk;
    lastRenderTickMs_.store(GetTickCount64(), std::memory_order_relaxed);

    const uint32_t scaleSlot = scalesInUse_.load(std::memory_order_acquire) & 1;
    processIncomingEvents(data, scaleSlot);

    if (data.numSamples > 0) {
        processAudioChunks(data, static_cast<uint32_t>(data.numSamples));
    }
    return kResultOk;
}

tresult PLUGIN_API UPVst3Plugin::getMidiControllerAssignment(
    int32 busIndex, int16 channel, CtrlNumber midiControllerNumber, ParamID& id) {
    if (kind_ == PluginKind::AudioEffect || busIndex != 0 || channel < 0 || channel >= 16)
        return kResultFalse;

    int mapped = -1;
    if (midiControllerNumber >= 0 && midiControllerNumber < 128) mapped = midiControllerNumber;
    else if (midiControllerNumber == kAfterTouch) mapped = 128;
    else if (midiControllerNumber == kPitchBend) mapped = 129;
    else if (midiControllerNumber == kCtrlProgramChange) mapped = 130;
    else return kResultFalse;

    id = kMidiParamBase + static_cast<ParamID>(channel * kMidiControllersPerChannel + mapped);
    return kResultTrue;
}

tresult PLUGIN_API UPVst3Plugin::setParamNormalized(ParamID tag, ParamValue value) {
    tresult res = SingleComponentEffect::setParamNormalized(tag, value);
    if (tag < JSE_MAX_PARAMS && engine_) {
        JSEParamDecl d{};
        {
            std::lock_guard<std::mutex> lk(stateMu_);
            d = decls_[tag];
        }
        JSEngineSetParamValue(engine_, (uint32_t)tag, JSEParamFromPosition(&d, (float)value));
    }
    return res;
}

tresult PLUGIN_API UPVst3Plugin::getParamStringByValue(ParamID tag, ParamValue valueNormalized, String128 string) {
    if (tag >= JSE_MAX_PARAMS) return SingleComponentEffect::getParamStringByValue(tag, valueNormalized, string);
    JSEParamDecl d{};
    {
        std::lock_guard<std::mutex> lk(stateMu_);
        d = decls_[tag];
    }
    float realV = JSEParamFromPosition(&d, (float)valueNormalized);
    UString128(valueTextForDecl(d, realV).c_str()).copyTo(string, 128);
    return kResultOk;
}

tresult PLUGIN_API UPVst3Plugin::getParamValueByString(ParamID tag, TChar* string, ParamValue& valueNormalized) {
    if (tag >= JSE_MAX_PARAMS) return SingleComponentEffect::getParamValueByString(tag, string, valueNormalized);
    if (!string) return kResultFalse;
    char buf[128]{};
    UString(string, 128).toAscii(buf, 128);
    std::string txt(buf);
    JSEParamDecl d{};
    {
        std::lock_guard<std::mutex> lk(stateMu_);
        d = decls_[tag];
    }
    auto labels = splitChoices(d.choices);
    float v = (float)std::strtod(buf, nullptr);
    if (!labels.empty()) {
        for (size_t k = 0; k < labels.size(); k++) {
            if (_stricmp(labels[k].c_str(), txt.c_str()) == 0) { v = (float)k; break; }
        }
    } else if (_stricmp(txt.c_str(), "on") == 0) v = d.max;
    else if (_stricmp(txt.c_str(), "off") == 0) v = d.min;
    valueNormalized = JSEParamToPosition(&d, v);
    return kResultOk;
}

tresult PLUGIN_API UPVst3Plugin::getState(IBStream* state) {
    if (!state) return kInvalidArgument;
    float vals[JSE_MAX_PARAMS]{};
    if (engine_) JSEngineCopyParamValues(engine_, vals);

    json j;
    j["stateVersion"] = 3;
    {
        std::lock_guard<std::mutex> lk(stateMu_);
        j["dspSource"] = sourceCode_;
        j["paramDecls"] = declsJSON_;
        if (!chatStateJSON_.empty()) j["claudeChat"] = chatStateJSON_;
        json positions = json::array();
        for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++) {
            positions.push_back(JSEParamToPosition(&decls_[i], vals[i]));
        }
        j["paramPositions"] = positions;
    }
    if (files_ && files_->available()) {
        std::string lp = files_->linkedPatch();
        if (!lp.empty()) j["patchFile"] = lp;
        auto lib = files_->library();
        const auto asked = files_->libraryRef();  // not there now: the project goes on asking for it
        const bool found = lib.ref.id == asked.id && (asked.fp.empty() || lib.ref.fp == asked.fp);
        j["library"] = found ? lib.ref.toJson(lib.name) : asked.toJson(lib.ref.id == asked.id ? lib.name : "");
    }

    const auto encode = [&j] { return j.dump(-1, ' ', false, json::error_handler_t::replace); };
    std::string s = encode();
    if (s.size() > kMaxStateBytes) {  // only a very long chat gets there, and the patch matters more
        j.erase("claudeChat");
        s = encode();
    }
    if (s.size() > kMaxStateBytes) return kResultFalse;
    int32 written = 0;
    return state->write((void*)s.data(), (int32)s.size(), &written);
}

static bool parseParamDeclsJson(const std::string& jsonStr, JSEParamDecl out[JSE_MAX_PARAMS]) {
    std::memset(out, 0, sizeof(JSEParamDecl) * JSE_MAX_PARAMS);
    try {
        json arr = json::parse(jsonStr);
        if (!arr.is_array()) return false;
        for (const auto& o : arr) {
            if (!o.is_object()) continue;
            int i = o.value("i", -1);
            if (i < 0 || i >= JSE_MAX_PARAMS || !(o.value("min", 0.0f) < o.value("max", 1.0f))) continue;
            auto& d = out[i];
            d.used = true;
            std::strncpy(d.name, o.value("name", "").c_str(), JSE_PARAM_NAME_MAX - 1);
            d.min = o.value("min", 0.0f);
            d.max = o.value("max", 1.0f);
            d.def = o.value("def", d.min);
            d.step = o.value("step", 0.0f);
            d.curve = o.value("curve", "linear") == "log" ? 1 : 0;
            std::strncpy(d.unit, o.value("unit", "").c_str(), JSE_PARAM_UNIT_MAX - 1);
            if (o.contains("choices") && o["choices"].is_array()) {
                std::string joined;
                for (size_t k = 0; k < o["choices"].size(); k++) {
                    if (k) joined.push_back('\x1f');
                    joined += o["choices"][k].get<std::string>();
                }
                std::strncpy(d.choices, joined.c_str(), JSE_PARAM_CHOICES_MAX - 1);
            }
        }
        return true;
    } catch (...) {
        std::memset(out, 0, sizeof(JSEParamDecl) * JSE_MAX_PARAMS);
        return false;
    }
}

tresult PLUGIN_API UPVst3Plugin::setState(IBStream* state) {
    if (!state) return kInvalidArgument;
    std::string raw;
    char buf[4096];
    int32 got = 0;
    while (state->read(buf, sizeof buf, &got) == kResultOk && got > 0) {
        if (raw.size() + (size_t)got > kMaxStateBytes) return kResultFalse;
        raw.append(buf, got);
    }
    if (raw.empty()) return kResultOk;

    const json j = json::parse(raw, nullptr, false);
    if (!j.is_object()) return kResultFalse;
    // Everything is read before anything changes: a damaged field is left out, and doesn't stop the rest.
    std::string src = stringIn(j, "dspSource");
    bool fromFile = false;  // src was read from the linked file
    const std::string patchFile = stringIn(j, "patchFile"), declsStr = stringIn(j, "paramDecls", "[]"), chat = stringIn(j, "claudeChat");
    JSEParamDecl restoredDecls[JSE_MAX_PARAMS]{};
    const bool parsedDecls = parseParamDeclsJson(declsStr, restoredDecls);
    std::optional<float> positions[JSE_MAX_PARAMS];
    if (const auto it = j.find("paramPositions"); it != j.end() && it->is_array()) {
        for (uint32_t i = 0; i < JSE_MAX_PARAMS && i < it->size(); i++) {
            if ((*it)[i].is_number()) positions[i] = std::clamp((*it)[i].get<float>(), 0.0f, 1.0f);
        }
    }

    try {
        if (ai_) ai_->cancel();  // a turn under way would write into the new patch
        // A patch linked or an example loaded meanwhile (MCP's thread) waits until the project is in place:
        // linked between the file and the code below, it would be linked to code that isn't its own.
        std::lock_guard<std::mutex> loading(loadMu_);
        {   // a save an agent has begun ends first, and it can't begin another until the project is in place
            std::lock_guard<std::mutex> lk(stateMu_);
            restoring_ = true;
        }
        const auto over = [this](void*) {
            std::lock_guard<std::mutex> lk(stateMu_);
            restoring_ = false;
        };
        const std::unique_ptr<void, decltype(over)> restoring(this, over);
        // 1. Resolve linked patchFile FIRST (so its @library stamp wins over stale project dspSource)
        if (files_ && files_->available()) {
            std::string diskSrc;
            if (!patchFile.empty() && files_->readPatch(patchFile, diskSrc)) {
                src = diskSrc;
                fromFile = true;  // an empty file is the patch too
                files_->setLinkedPatch(patchFile, diskSrc);
            } else if (!patchFile.empty() && !files_->patchIsMissing(patchFile)) {
                files_->setLinkedPatch(patchFile, std::nullopt);  // can't be read now: the project's copy plays until a poll reads it
            } else {
                files_->setLinkedPatch(""); // explicitly unlink when absent/missing
            }

            // 2. Restore library from the effective source's @library stamp, else project's library object
            LibraryRef stamp = FileSyncWin::parseLibraryStamp(src);
            if (!stamp.empty()) {
                files_->setLibraryRef(stamp);
            } else if (j.contains("library") && j["library"].is_object()) {
                files_->setLibraryRef(LibraryRef::fromJson(j["library"]));
            } else {
                files_->setLibraryRef(LibraryRef{"default", ""});
            }
            applyLibraryToEngine();
        }

        // 3. Always reset param decls & scales (including 0-param "[]" patches)
        {
            std::lock_guard<std::mutex> lk(stateMu_);
            std::memcpy(decls_, restoredDecls, sizeof decls_);
            declsJSON_ = parsedDecls ? declsStr : "[]";
        }
        updateScalesFromDecls();
        declsGen_.fetch_add(1);

        for (uint32_t i = 0; i < JSE_MAX_PARAMS && engine_; i++) {
            if (!positions[i]) continue;
            SingleComponentEffect::setParamNormalized(i, *positions[i]);
            JSEngineSetParamValue(engine_, i, JSEParamFromPosition(&restoredDecls[i], *positions[i]));
        }

        if (ai_) ai_->restoreState(chat);  // none: the project has no conversation, and starts without one
        {
            std::lock_guard<std::mutex> lk(stateMu_);
            chatStateJSON_ = chat;  // after that: the turn it ended could have put its own here
        }

        // An empty dspSource is a patch too (an empty one can be unlinked and saved); only a missing one isn't.
        const bool haveSource = fromFile || (j.contains("dspSource") && j["dspSource"].is_string());
        if (haveSource) {
            std::lock_guard<std::mutex> lk(stateMu_);
            setSourceLocked(src);
            restored_ = true;
            if (engine_) {
                if (parsedDecls) JSEngineSetPendingSourceWithDecls(engine_, src.c_str(), restoredDecls);
                else JSEngineSetPendingSource(engine_, src.c_str());
            }
        }

        // 4. Push complete restored state to any open editor view (including library code & chat history)
        std::string libCode = currentLibraryCode();
        const json chatState = ai_ ? ai_->stateForPage() : json(), chatHistory = ai_ ? ai_->historyForPage() : json();
        notifyObserver([&](IPluginViewObserver* o) {
            if (haveSource) o->onCodeChanged(src, true, false);
            o->onLibraryCodeChanged(libCode, false);
            o->onLibraryFilesChanged();
            o->onPatchFilesChanged();
            o->onParamDeclsChanged();
            if (ai_) {
                o->onChatEvent(chatState);
                o->onChatEvent(chatHistory);
            }
        });
        // A turn of the replaced conversation that ended in between sent its "free again" before the
        // state above. It clears busy before sending, so asking now puts the true state last.
        if (ai_ && chatState.value("busy", false) && !ai_->busy()) {
            const json now = ai_->stateForPage();
            notifyObserver([&](IPluginViewObserver* o) { o->onChatEvent(now); });
        }
    } catch (...) {
        return kResultFalse;
    }
    return kResultOk;
}

IPlugView* PLUGIN_API UPVst3Plugin::createView(FIDString name) {
    if (FIDStringsEqual(name, ViewType::kEditor)) {
        return new UPWebView(this);
    }
    return nullptr;
}

// ---------------------------------------------------------------------------
// Unified workflows & state accessors
// ---------------------------------------------------------------------------

void UPVst3Plugin::attachObserver(IPluginViewObserver* obs) {
    std::lock_guard<std::mutex> lk(obsMu_);
    observer_ = obs;
}

void UPVst3Plugin::detachObserver(IPluginViewObserver* obs) {
    std::lock_guard<std::mutex> lk(obsMu_);
    if (observer_ == obs) observer_ = nullptr;
}

std::string UPVst3Plugin::currentSourceCode() const {
    std::lock_guard<std::mutex> lk(stateMu_);
    return sourceCode_;
}

std::string UPVst3Plugin::replaceableStarterCode() const {
    if (files_ && !files_->linkedPatch().empty()) return "";
    float vals[JSE_MAX_PARAMS]{};
    if (engine_) JSEngineCopyParamValues(engine_, vals);
    std::lock_guard<std::mutex> lk(stateMu_);
    if (restored_) return "";
    for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++) {
        const auto& d = decls_[i];
        // A host may echo a position back, so the value can differ from the default by rounding.
        if (d.used && std::fabs(JSEParamToPosition(&d, vals[i]) - JSEParamToPosition(&d, d.def)) > 1e-3f) return "";
    }
    return starterCode_;
}

std::string UPVst3Plugin::currentLibraryCode() const {
    return (files_ && files_->available()) ? files_->readLibrary() : "";
}

void UPVst3Plugin::setSourceLocked(const std::string& code) {
    sourceCode_ = code;
    patchEdits_.clear();
}

void UPVst3Plugin::setUnsavedCode(bool library, const std::string& code, const std::string& base) {
    const std::string lib = library ? currentLibraryCode() : "";
    std::lock_guard<std::mutex> lk(stateMu_);
    if (library) libraryEdits_.set(code, base, lib);
    else patchEdits_.set(code, base, sourceCode_);
}

std::optional<std::string> UPVst3Plugin::unsavedCode(bool library) const {
    const std::string lib = library ? currentLibraryCode() : "";
    std::lock_guard<std::mutex> lk(stateMu_);
    return library ? libraryEdits_.get(lib) : patchEdits_.get(sourceCode_);
}

std::string UPVst3Plugin::editorCode(bool library) const {
    if (auto edits = unsavedCode(library)) return *edits;
    return library ? currentLibraryCode() : currentSourceCode();
}

void UPVst3Plugin::noteRead(UnsavedEdits::Reader who, bool library, const std::string& code) {
    std::lock_guard<std::mutex> lk(stateMu_);
    (library ? libraryEdits_ : patchEdits_).noteRead(who, code);
}

bool UPVst3Plugin::hasUnreadEdits(UnsavedEdits::Reader who, bool library) const {
    const std::string lib = library ? currentLibraryCode() : "";
    std::lock_guard<std::mutex> lk(stateMu_);
    return library ? libraryEdits_.unreadBy(who, lib) : patchEdits_.unreadBy(who, sourceCode_);
}

std::string UPVst3Plugin::savePatchCode(const std::string& rawCode, const SavePatchOptions& opts) {
    const bool stamp = opts.stampLibrary && files_ && files_->available();
    const auto stamped = [&] { return FileSyncWin::sourceWithStampLine(rawCode, files_->libraryStampLine()); };
    const auto syntaxError = [](const std::string& c) {
        char errBuf[JSE_STATUS_CAP]{};
        return JSEngineCheckSyntax(c.c_str(), true, "dsp.js", errBuf, sizeof errBuf) ? std::string() : std::string(errBuf);
    };
    std::string code = stamp ? stamped() : rawCode;
    std::string synErr = syntaxError(code);

    std::string linked;
    bool written = true;
    {   // one lock for all of it: what the user types in between must not be lost
        std::lock_guard<std::mutex> lk(stateMu_);
        if (opts.writer && restoring_) return kStopped;
        if (opts.writer == UnsavedEdits::Chat && ai_ && ai_->cancelled()) return kStopped;
        if (opts.writeIfLinked && files_ && files_->available()) linked = files_->linkedPatch();
        if (opts.editOf) {
            if (patchEdits_.get(sourceCode_).value_or(sourceCode_) != *opts.editOf) return kChangedMeanwhile;
        } else if (opts.writer && patchEdits_.unreadBy(*opts.writer, sourceCode_)) {
            return kTypedMeanwhile;
        }
        if (stamp) {  // a load switches the library under this lock: the line is the one in use as this goes in
            std::string now = stamped();
            if (now != code) {
                code = std::move(now);
                synErr = syntaxError(code);
            }
        }
        written = linked.empty() || files_->writePatch(linked, code);
        if (written && opts.linkAs && files_) files_->setLinkedPatch(*opts.linkAs, code);
        if (written) {
            setSourceLocked(code);
            if (!synErr.empty()) {
                lastStatus_ = synErr;
                lastIsError_ = true;
            }
            if (engine_) {
                if (opts.resetState) JSEngineRequestReset(engine_);
                if (opts.resetParams) JSEngineSetPendingSourceResettingParams(engine_, code.c_str());
                else JSEngineSetPendingSource(engine_, code.c_str());
            }
        } else {
            patchEdits_.set(code, sourceCode_, sourceCode_);
            if (opts.writer) patchEdits_.noteRead(*opts.writer, code);
        }
    }
    if (!written) {
        pushHostLog("[files] could not write patches/" + linked);
        return "Could not save " + linked + ". Another program may have it open. Your changes are still in the editor.";
    }
    return synErr;
}

bool UPVst3Plugin::setPatchAside(const std::string& current, std::string& err) {
    std::string kept = files_ ? files_->setPatchAside(current) : "";
    if (kept.empty()) {
        err = "Your patch was not replaced: a copy of it could not be saved.";
        return false;
    }
    pushHostLog("[files] your patch is kept as " + kept);
    return true;
}

bool UPVst3Plugin::replaceWithNamedPatch(const std::string& current, bool link, const std::string& name,
                                         const std::string& libraryId, std::string& err) {
    if (!files_) {
        err = "Your patch was not replaced: a copy of it could not be saved.";
        return false;
    }
    FileSyncWin::LinkedPatchState before;
    uint64_t rev = 0;
    std::string src, kept;
    {   // the link set aside, and what's loaded then, in one step: the put-back below compares with them
        std::lock_guard<std::mutex> loading(loadMu_);
        std::lock_guard<std::mutex> lk(stateMu_);
        before = files_->linkedPatchState();
        kept = files_->setPatchAside(current);
        rev = files_->linkRevision();
        src = sourceCode_;
    }
    if (kept.empty()) {
        err = "Your patch was not replaced: a copy of it could not be saved.";
        return false;
    }
    pushHostLog("[files] your patch is kept as " + kept);
    if (link ? linkPatchFile(name, true) : loadExamplePatch(name, libraryId, true)) return true;
    {   // Linked again as it was, with the text it was read with, only if nothing has linked, loaded or saved a
        // patch since: else an ordinary Save would write that one into this file.
        std::lock_guard<std::mutex> loading(loadMu_);
        std::lock_guard<std::mutex> lk(stateMu_);
        if (files_->linkRevision() == rev && sourceCode_ == src) files_->setLinkedPatch(before.name, before.known);
    }
    err = "Could not open " + name + ". Your patch is still loaded.";
    return false;
}

std::string UPVst3Plugin::saveLibraryCode(const std::string& code, bool reload, std::optional<UnsavedEdits::Reader> writer,
                                         const std::optional<std::string>& editOf) {
    if (!files_ || !files_->available() || !files_->library().editable) {
        return "Current library is frozen (read-only). Click Make my own copy first.";
    }
    char errBuf[JSE_STATUS_CAP]{};
    bool ok = JSEngineCheckSyntax(code.c_str(), false, "library.js", errBuf, sizeof errBuf);
    std::string synErr = ok ? "" : std::string(errBuf);
    {
        std::lock_guard<std::mutex> lk(stateMu_);
        if (writer && restoring_) return kStopped;
        if (writer == UnsavedEdits::Chat && ai_ && ai_->cancelled()) return kStopped;
        const std::string saved = currentLibraryCode();
        if (editOf) {
            if (libraryEdits_.get(saved).value_or(saved) != *editOf) return kChangedMeanwhile;
        } else if (writer && libraryEdits_.unreadBy(*writer, saved)) {
            return kTypedMeanwhile;
        }
        if (!files_->writeLibrarySource(code)) {
            libraryEdits_.set(code, saved, saved);
            if (writer) libraryEdits_.noteRead(*writer, code);
            return "Could not save library.js. Another program may have it open. Your changes are still in the editor.";
        }
        libraryEdits_.clear();
        if (reload && engine_) {
            JSEngineRequestReset(engine_);
            JSEngineSetPendingSourceResettingParams(engine_, sourceCode_.c_str());
        }
        if (engine_) JSEngineSetLibrarySource(engine_, code.c_str(), "library.js");
        if (!synErr.empty()) lastLibraryError_ = synErr;
    }
    return synErr;
}

void UPVst3Plugin::switchToSourceCode(const std::string& code) {
    std::lock_guard<std::mutex> lk(stateMu_);
    switchToSourceLocked(code);
}

void UPVst3Plugin::switchToSourceLocked(const std::string& code) {
    setSourceLocked(code);
    if (engine_) {
        JSEngineRequestReset(engine_);
        JSEngineSetPendingSourceResettingParams(engine_, code.c_str());
    }
}

std::string UPVst3Plugin::newPatchSource(const std::string& name, const std::string& kind) const {
    if (!files_ || !files_->available()) return {};
    std::string k = kind;
    if (k != "sound" && k != "synth" && k != "effect") {
        k = (kind_ == PluginKind::Instrument) ? "synth" : "effect";
    }
    std::string src;
    if (!files_->readStarter(k, src)) return {};
    std::string base = name;
    if (base.size() > 3 && base.rfind(".js") == base.size() - 3) base.resize(base.size() - 3);
    return FileSyncWin::sourceWithStampLine(replaceAll(src, "{{name}}", base), files_->libraryStampLine());
}

std::string UPVst3Plugin::initialSource() const {
    // The synth, not the drone macOS starts with: silent until a note arrives.
    return kind_ == PluginKind::Instrument ? newPatchSource("New synth", "synth") : newPatchSource("Audio effect", "effect");
}

bool UPVst3Plugin::isShippedPatch(const std::string& code) const {
    if (!files_ || !files_->available()) return false;
    return FileSyncWin::sourceWithStampLine(code, files_->libraryStampLine()) == initialSource() || files_->isExample(code);
}

void UPVst3Plugin::applyLibrarySwitch(const LibraryRef& ref, bool notifyView) {
    if (!files_ || !files_->available()) return;
    files_->setLibraryRef(ref);
    applyLibraryToEngine();
    if (notifyView) {
        std::string libCode = currentLibraryCode();
        notifyObserver([&](IPluginViewObserver* o) {
            o->onLibraryCodeChanged(libCode, false);
            o->onLibraryFilesChanged();
            o->onPatchFilesChanged();
        });
    }
}

bool UPVst3Plugin::switchLibraryLocked(const LibraryRef& ref) {
    if (!files_ || !files_->available() || ref.empty()) return false;
    const LibraryRef cur = files_->libraryRef();
    if (ref.id == cur.id && ref.fp == cur.fp) return false;
    files_->setLibraryRef(ref);
    applyLibraryToEngineLocked();
    return true;
}

void UPVst3Plugin::notifyLibrarySwitched() {
    const std::string libCode = currentLibraryCode();
    notifyObserver([&](IPluginViewObserver* o) {
        o->onLibraryCodeChanged(libCode, false);
        o->onLibraryFilesChanged();
        o->onPatchFilesChanged();
    });
}

bool UPVst3Plugin::linkPatchFile(const std::string& name, bool notifyView) {
    std::lock_guard<std::mutex> loading(loadMu_);   // see setState
    if (!files_ || !files_->available()) return false;
    std::string code;
    if (!files_->readPatch(name, code)) return false;
    bool switched = false;
    {   // together, with the library its @library line names: a save in between would write the patch loaded
        // before into this file, or stamp that patch with this one's library
        std::lock_guard<std::mutex> lk(stateMu_);
        switched = switchLibraryLocked(FileSyncWin::parseLibraryStamp(code));
        files_->setLinkedPatch(name, code);
        switchToSourceLocked(code);
    }
    if (notifyView) {
        if (switched) notifyLibrarySwitched();
        notifyObserver([&](IPluginViewObserver* o) {
            o->onCodeChanged(code, true, false);
            o->onPatchFilesChanged();
        });
    }
    return true;
}

bool UPVst3Plugin::loadExamplePatch(const std::string& name, const std::string& libraryId, bool notifyView) {
    std::lock_guard<std::mutex> loading(loadMu_);   // see setState
    if (!files_ || !files_->available()) return false;
    std::string code;
    LibraryRef switchTo;
    if (!files_->readExample(name, libraryId, code, &switchTo)) return false;
    bool switched = false;
    {   // together, with its library: a save in between would write the example into the file linked before,
        // or stamp the patch linked before with the example's library
        std::lock_guard<std::mutex> lk(stateMu_);
        switched = switchLibraryLocked(switchTo);
        code = FileSyncWin::sourceWithStampLine(code, files_->libraryStampLine());
        files_->setLinkedPatch("");
        switchToSourceLocked(code);
    }
    if (notifyView) {
        if (switched) notifyLibrarySwitched();
        notifyObserver([&](IPluginViewObserver* o) {
            o->onCodeChanged(code, false, true);
            o->onPatchFilesChanged();
        });
    }
    return true;
}

void UPVst3Plugin::applyLibraryToEngine() {
    std::lock_guard<std::mutex> lk(stateMu_);
    applyLibraryToEngineLocked();
}

void UPVst3Plugin::applyLibraryToEngineLocked() {
    libraryEdits_.clear();  // another library, or this one changed on disk: they were to code that is gone
    if (!engine_) return;
    std::string src = currentLibraryCode();
    JSEngineSetLibrarySource(engine_, src.c_str(), "library.js");
}

float UPVst3Plugin::setParamFromUI(uint32_t index, float realValue, const std::string& gesture) {
    if (index >= JSE_MAX_PARAMS || !engine_) return 0.0f;
    JSEParamDecl d{};
    {
        std::lock_guard<std::mutex> lk(stateMu_);
        d = decls_[index];
    }
    ParamValue norm = JSEParamToPosition(&d, realValue);
    // The host gets a position on the knob. A value that isn't one becomes the nearest that is, also here.
    const float onKnob = JSEParamFromPosition(&d, (float)norm);
    if (!std::isfinite(realValue) || d.step > 0 || !d.used || realValue < d.min || realValue > d.max) realValue = onKnob;
    JSEngineSetParamValue(engine_, index, realValue);

    // Upstream knobs.js / ui-runtime.js send "begin", "move", "end" (also accept "start"/"drag")
    if (gesture == "begin" || gesture == "start") {
        beginEdit(index);
        SingleComponentEffect::setParamNormalized(index, norm);
        performEdit(index, norm);
    } else if (gesture == "move" || gesture == "drag") {
        SingleComponentEffect::setParamNormalized(index, norm);
        performEdit(index, norm);
    } else if (gesture == "end") {
        SingleComponentEffect::setParamNormalized(index, norm);
        performEdit(index, norm);
        endEdit(index);
    } else {
        beginEdit(index);
        SingleComponentEffect::setParamNormalized(index, norm);
        performEdit(index, norm);
        endEdit(index);
    }
    return realValue;
}

json UPVst3Plugin::sendMidiFromAgent(const json& body) {
    json events = json::array();
    if (body.contains("events") && body["events"].is_array()) events = body["events"];
    else events.push_back(body);
    int sent = 0, dropped = 0;
    for (const auto& ev : events) {
        const int st = ev.value("status", 0), d1 = ev.value("d1", 0), d2 = ev.value("d2", 0);
        if (st < 0x80 || st > 0xEF) continue;
        (queueMidi((uint8_t)st, (uint8_t)std::clamp(d1, 0, 127), (uint8_t)std::clamp(d2, 0, 127)) ? sent : dropped)++;
    }
    if (dropped == 0) return {{"ok", true}, {"sent", sent}};
    return {{"ok", false}, {"sent", sent}, {"dropped", dropped},
            {"error", secondsSinceLastRender() < 0.5
                          ? "The last " + std::to_string(dropped) + " events were dropped: at most 64 fit at a time. Send fewer, with a pause between."
                          : "The last " + std::to_string(dropped) + " events were dropped: the audio engine is off, and no more can wait for it."}};
}

bool UPVst3Plugin::queueMidi(uint8_t status, uint8_t d1, uint8_t d2) {
    if (!engine_) return false;
    uint8_t bytes[3] = { status, d1, d2 };
    uint32_t len = ((status & 0xF0) == 0xC0 || (status & 0xF0) == 0xD0) ? 2 : 3;
    return JSEngineTryQueueMIDI(engine_, bytes, len);
}

void UPVst3Plugin::updateScalesFromDecls() {
    uint32_t next = (scalesInUse_.load(std::memory_order_relaxed) + 1) & 1;
    std::lock_guard<std::mutex> lk(stateMu_);
    for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++) {
        const auto& d = decls_[i];
        scales_[next][i].min.store(d.min, std::memory_order_relaxed);
        scales_[next][i].max.store(d.max, std::memory_order_relaxed);
        scales_[next][i].step.store(d.step, std::memory_order_relaxed);
        scales_[next][i].curve.store(d.curve, std::memory_order_relaxed);
        scales_[next][i].used.store(d.used ? 1 : 0, std::memory_order_relaxed);
    }
    scalesInUse_.store(next, std::memory_order_release);
}

json UPVst3Plugin::paramDeclsArray() const {
    json arr = json::array();
    std::lock_guard<std::mutex> lk(stateMu_);
    for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++) {
        const auto& d = decls_[i];
        if (!d.used) continue;
        json o = {
            {"i", i}, {"name", d.name}, {"min", d.min}, {"max", d.max}, {"def", d.def},
            {"step", d.step}, {"curve", d.curve == 1 ? "log" : "linear"}, {"unit", d.unit}
        };
        auto labels = splitChoices(d.choices);
        if (!labels.empty()) o["choices"] = labels;
        arr.push_back(std::move(o));
    }
    return arr;
}

std::string UPVst3Plugin::paramDeclsJSON() const {
    std::lock_guard<std::mutex> lk(stateMu_);
    return declsJSON_;
}

std::string UPVst3Plugin::formatParamValue(uint32_t index, float realValue) const {
    if (index >= JSE_MAX_PARAMS) return "";
    std::lock_guard<std::mutex> lk(stateMu_);
    return valueTextForDecl(decls_[index], realValue);
}

double UPVst3Plugin::secondsSinceLastRender() const {
    uint64_t last = lastRenderTickMs_.load(std::memory_order_relaxed);
    if (last == 0) return 9999.0;
    uint64_t now = GetTickCount64();
    return now >= last ? double(now - last) / 1000.0 : 0.0;
}

void UPVst3Plugin::invalidateAndRedeliverMedia(const std::string& name) {
    const bool canRead = files_ && files_->available() && engine_;
    std::lock_guard<std::mutex> lk(mediaMu_);
    mediaCache_.erase(name);
    mediaGen_[name]++;
    const bool wasReq = std::find(mediaRequested_.begin(), mediaRequested_.end(), name) != mediaRequested_.end();
    if (wasReq && canRead) queueMediaDecodeLocked(name, true);
}

void UPVst3Plugin::queueMediaDecodeLocked(const std::string& name, bool changed) {
    if (mediaStop_ || (name == mediaDecoding_ && !changed)) return;
    if (std::find(mediaJobs_.begin(), mediaJobs_.end(), name) != mediaJobs_.end()) return;
    mediaJobs_.push_back(name);
    if (!mediaWorker_.joinable()) mediaWorker_ = std::thread([this] { mediaWorkerLoop(); });
    mediaJobsCv_.notify_one();
}

void UPVst3Plugin::stopMediaWorker() {
    {
        std::lock_guard<std::mutex> lk(mediaMu_);
        mediaStop_ = true;
        mediaJobs_.clear();
    }
    mediaJobsCv_.notify_one();
    if (mediaWorker_.joinable()) mediaWorker_.join();
}

void UPVst3Plugin::mediaWorkerLoop() {
    std::unique_lock<std::mutex> lk(mediaMu_);
    while (true) {
        mediaJobsCv_.wait(lk, [this] { return mediaStop_ || !mediaJobs_.empty(); });
        if (mediaStop_) return;
        const std::string name = std::move(mediaJobs_.front());
        mediaJobs_.pop_front();
        mediaDecoding_ = name;
        const uint64_t gen = mediaGen_[name];
        lk.unlock();
        MediaBuffer mb;
        std::string err;
        bool ok = false;
        try {
            ok = files_->readMedia(name, mb, err);
        } catch (...) {
            err = "there is not enough memory for this file";
        }
        lk.lock();
        // The file changed meanwhile: it waits to be read again, and this is what it was.
        const bool again = std::find(mediaJobs_.begin(), mediaJobs_.end(), name) != mediaJobs_.end();
        // Or an import put other audio under this name, or the file changed and nobody asked for it since:
        // this is older than the audio under that name now, and isn't published. Under mediaMu_, as an import's.
        const bool current = !again && mediaGen_[name] == gen;
        if (current) {
            std::vector<const float*> ptrs;
            for (const auto& ch : mb.channels) ptrs.push_back(ch.data());
            if (ok) JSEngineDeliverMedia(engine_, name.c_str(), (uint32_t)mb.channels.size(), mb.frames, mb.sampleRate, ptrs.data(), nullptr);
            else JSEngineDeliverMedia(engine_, name.c_str(), 0, 0, 0, nullptr, err.c_str());
            if (ok) mediaCache_[name] = std::move(mb);
        }
        mediaDecoding_.clear();
        if (again) continue;
        lk.unlock();
        // Not current: the page asks again, and gets what is there now.
        notifyObserver([&](IPluginViewObserver* o) { o->onMediaDecoded(name, ok || !current ? "" : err, gen); });
        lk.lock();
    }
}

void UPVst3Plugin::pollEngineMaintenance() {
    if (!engine_) return;

    const uint64_t compiled = JSEngineCompletedCompile(engine_);  // before what it left: see below
    JSEParamDecl nextDecls[JSE_MAX_PARAMS]{};
    bool valsChanged = false;
    if (JSEngineCopyParamDecls(engine_, nextDecls, &valsChanged)) {
        json arr = json::array();
        {
            std::lock_guard<std::mutex> lk(stateMu_);
            std::memcpy(decls_, nextDecls, sizeof decls_);
            for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++) {
                const auto& d = decls_[i];
                if (!d.used) continue;
                json o = {
                    {"i", i}, {"name", d.name}, {"min", d.min}, {"max", d.max}, {"def", d.def},
                    {"step", d.step}, {"curve", d.curve == 1 ? "log" : "linear"}, {"unit", d.unit}
                };
                auto labels = splitChoices(d.choices);
                if (!labels.empty()) o["choices"] = labels;
                arr.push_back(std::move(o));
            }
            declsJSON_ = arr.dump();
        }
        updateScalesFromDecls();
        declsGen_.fetch_add(1);

        float vals[JSE_MAX_PARAMS]{};
        JSEngineCopyParamValues(engine_, vals);
        for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++) {
            SingleComponentEffect::setParamNormalized(i, JSEParamToPosition(&nextDecls[i], vals[i]));
        }
    }

    serviceMediaRequests();

    char stBuf[JSE_STATUS_CAP]{}, libBuf[JSE_STATUS_CAP]{}, logBuf[JSE_LOG_CAP]{};
    bool isErr = false;
    if (JSEngineCopyStatus(engine_, stBuf, sizeof stBuf, &isErr, libBuf, sizeof libBuf, logBuf, sizeof logBuf)) {
        if (stBuf[0]) {
            {
                std::lock_guard<std::mutex> lk(stateMu_);
                lastStatus_ = stBuf;
                lastIsError_ = isErr;
                lastLibraryError_ = libBuf;
            }
            notifyObserver([&](IPluginViewObserver* o) { o->onEngineStatus(stBuf, isErr, libBuf); });
        }
        if (logBuf[0]) {
            recordEngineLog(logBuf);
            notifyObserver([&](IPluginViewObserver* o) { o->onEngineLog(logBuf); });
        }
    }
    // Now lastStatus_ and the parameters are that compile's, or a newer one's.
    compileNoted_.store(compiled, std::memory_order_release);

    bool hasObs = false;
    {
        std::lock_guard<std::mutex> lk(obsMu_);
        hasObs = (observer_ != nullptr);
    }
    // Without a window nobody waits for it, and a set can have many instances.
    if (files_) files_->pollChanges(hasObs ? 1500 : 5000);
}

void UPVst3Plugin::serviceMediaRequests() {
    if (!engine_ || !files_ || !files_->available()) return;

    char names[JSE_MEDIA_MAX_REQUESTS][JSE_MEDIA_NAME_MAX]{};
    uint32_t n = JSEngineCopyMediaRequests(engine_, names, JSE_MEDIA_MAX_REQUESTS);
    for (uint32_t i = 0; i < n; i++) {
        std::string nm(names[i]);
        {
            std::lock_guard<std::mutex> lk(mediaMu_);
            if (std::find(mediaRequested_.begin(), mediaRequested_.end(), nm) == mediaRequested_.end())
                mediaRequested_.push_back(nm);
            auto it = mediaCache_.find(nm);
            if (it != mediaCache_.end()) {
                std::vector<const float*> ptrs;
                for (const auto& ch : it->second.channels) ptrs.push_back(ch.data());
                JSEngineDeliverMedia(engine_, nm.c_str(), (uint32_t)it->second.channels.size(),
                                     it->second.frames, it->second.sampleRate, ptrs.data(), nullptr);
            } else {
                queueMediaDecodeLocked(nm);
            }
        }
    }

    JSEMediaWrite* w = JSEngineTakeMediaWrites(engine_);
    while (w) {
        JSEMediaWrite* next = w->next;
        std::string nm(w->name);
        std::vector<std::vector<float>> chans;
        for (uint32_t c = 0; c < w->channels; c++) {
            chans.emplace_back(w->data[c], w->data[c] + w->frames);
        }
        std::string err;
        if (files_->writeMedia(nm, chans, w->frames, w->sampleRate, err)) {
            pushHostLog("[media] wrote media/" + nm);
            JSEngineSetMediaFiles(engine_, json(files_->mediaNames()).dump().c_str());
            invalidateAndRedeliverMedia(nm);
            notifyObserver([&](IPluginViewObserver* o) {
                o->onMediaFilesChanged();
                o->onMediaFileModified(nm);
            });
        } else {
            pushHostLog("[media] could not write " + nm + ": " + err);
        }
        JSEngineFreeMediaWrite(w);
        w = next;
    }
}

uint64_t UPVst3Plugin::mediaGeneration(const std::string& name) {
    std::lock_guard<std::mutex> lk(mediaMu_);
    auto it = mediaGen_.find(name);
    return it == mediaGen_.end() ? 0 : it->second;
}

json UPVst3Plugin::mediaDataForUI(const std::string& name) {
    MediaBuffer mb;
    {
        const bool canRead = files_ && files_->available() && engine_;
        std::lock_guard<std::mutex> lk(mediaMu_);
        auto it = mediaCache_.find(name);
        if (it == mediaCache_.end()) {
            if (!canRead) return {{"name", name}, {"error", "not found"}, {"channels", json::array()}, {"frames", 0}, {"sampleRate", 0}};
            queueMediaDecodeLocked(name);
            return nullptr;
        }
        mb = it->second;
    }
    json chans = json::array();
    for (const auto& ch : mb.channels) {
        chans.push_back(base64Encode(reinterpret_cast<const uint8_t*>(ch.data()), ch.size() * sizeof(float)));
    }
    return {{"name", name}, {"channels", chans}, {"frames", mb.frames}, {"sampleRate", mb.sampleRate}, {"error", ""}};
}

bool UPVst3Plugin::writeMediaFromBase64(const std::string& name, const std::vector<std::string>& b64Channels, double sr) {
    if (!files_ || !files_->available() || b64Channels.empty() || b64Channels.size() > 8) return false;
    size_t totalBytes = 0;
    std::vector<std::vector<float>> chans;
    uint32_t frames = 0;
    for (const auto& b64 : b64Channels) {
        if (b64.size() > (kMaxMediaBase64Bytes * 4) / 3) return false;
        auto bytes = base64Decode(b64);
        totalBytes += bytes.size();
        if (totalBytes > kMaxMediaBase64Bytes) return false;
        size_t n = bytes.size() / sizeof(float);
        std::vector<float> f(n);
        if (n > 0) std::memcpy(f.data(), bytes.data(), n * sizeof(float));
        if (chans.empty() || n < frames) frames = (uint32_t)n;
        chans.push_back(std::move(f));
    }
    std::string err;
    if (!files_->writeMedia(name, chans, frames, sr > 0 ? sr : sampleRate_, err)) return false;
    JSEngineSetMediaFiles(engine_, json(files_->mediaNames()).dump().c_str());
    invalidateAndRedeliverMedia(name);
    notifyObserver([&](IPluginViewObserver* o) {
        o->onMediaFilesChanged();
        o->onMediaFileModified(name);
    });
    return true;
}

void UPVst3Plugin::cacheAndDeliverMedia(const std::string& name, const MediaBuffer& mb) {
    if (name.empty() || mb.channels.empty() || mb.frames == 0) return;
    // A decode of the file under this name that is under way is older than this, and must not follow it
    // into the cache or the engine: the generation tells it, and the lock orders the two deliveries.
    std::lock_guard<std::mutex> lk(mediaMu_);
    mediaCache_[name] = mb;
    mediaGen_[name]++;
    if (engine_) {
        std::vector<const float*> ptrs;
        ptrs.reserve(mb.channels.size());
        for (const auto& ch : mb.channels) ptrs.push_back(ch.data());
        JSEngineDeliverMedia(engine_, name.c_str(), (uint32_t)mb.channels.size(),
                             mb.frames, mb.sampleRate, ptrs.data(), nullptr);
    }
}

void UPVst3Plugin::triggerPreviewAudio(const MediaBuffer& mb) {
    if (mb.channels.empty() || mb.frames == 0) return;
    const double dstSr = (sampleRate_ >= 8000.0 && sampleRate_ <= 384000.0) ? sampleRate_ : 48000.0;
    const double srcSr = (mb.sampleRate >= 8000.0 && mb.sampleRate <= 384000.0) ? mb.sampleRate : dstSr;
    const double ratio = srcSr / dstSr;
    const uint32_t maxPreviewFrames = static_cast<uint32_t>(std::min<double>(dstSr * 6.0, 384000.0 * 6.0));
    uint32_t outFrames = static_cast<uint32_t>(std::ceil(static_cast<double>(mb.frames) / ratio));
    if (outFrames == 0) return;
    if (outFrames > maxPreviewFrames) outFrames = maxPreviewFrames;

    auto clip = std::make_shared<PreviewClip>();
    clip->left.resize(outFrames);
    clip->right.resize(outFrames);
    clip->frames = outFrames;

    const auto& c0 = mb.channels[0];
    const auto& c1 = (mb.channels.size() > 1) ? mb.channels[1] : mb.channels[0];
    for (uint32_t i = 0; i < outFrames; i++) {
        double sp = i * ratio;
        uint32_t i0 = static_cast<uint32_t>(sp);
        if (i0 >= mb.frames) i0 = mb.frames - 1;
        uint32_t i1 = (i0 + 1 < mb.frames) ? (i0 + 1) : i0;
        float frac = static_cast<float>(sp - i0);
        clip->left[i] = c0[i0] + (c0[i1] - c0[i0]) * frac;
        clip->right[i] = c1[i0] + (c1[i1] - c1[i0]) * frac;
    }
    // Gentle 8ms fade-out at end to prevent clicks on truncated loops
    uint32_t fadeN = std::min<uint32_t>(outFrames, static_cast<uint32_t>(dstSr * 0.008));
    for (uint32_t i = 0; i < fadeN; i++) {
        float g = static_cast<float>(fadeN - 1 - i) / static_cast<float>(std::max<uint32_t>(1, fadeN));
        uint32_t idx = outFrames - fadeN + i;
        clip->left[idx] *= g;
        clip->right[idx] *= g;
    }

    std::vector<std::shared_ptr<PreviewClip>> done;   // freed here, after the lock
    {
        std::lock_guard<std::mutex> lk(previewMu_);
        handedPreviews_.push_back(clip);
        pendingPreview_ = std::move(clip);
        takeFreePreviewsLocked(done);
    }
    previewGen_.fetch_add(1, std::memory_order_release);
}

void UPVst3Plugin::stopPreviewAudio() {
    std::vector<std::shared_ptr<PreviewClip>> done;
    {   // also one the audio thread hasn't begun
        std::lock_guard<std::mutex> lk(previewMu_);
        pendingPreview_.reset();
        takeFreePreviewsLocked(done);
    }
    previewStopGen_.fetch_add(1, std::memory_order_release);
}

// The audio thread only takes the pending clip, under previewMu_. So with the lock held, any other
// clip that only this list holds can't be taken again: it is the main thread's to free.
void UPVst3Plugin::takeFreePreviewsLocked(std::vector<std::shared_ptr<PreviewClip>>& out) {
    for (size_t i = 0; i < handedPreviews_.size();) {
        auto& c = handedPreviews_[i];
        if (c != pendingPreview_ && c.use_count() == 1) {
            std::atomic_thread_fence(std::memory_order_acquire);   // after the audio thread's last read of it
            out.push_back(std::move(c));
            handedPreviews_.erase(handedPreviews_.begin() + i);
        } else {
            i++;
        }
    }
}

void UPVst3Plugin::recordEngineLog(const std::string& line) {
    std::lock_guard<std::mutex> lk(stateMu_);
    recentLogs_.push_back(line);
    if (recentLogs_.size() > 64) recentLogs_.erase(recentLogs_.begin());
}

void UPVst3Plugin::pushHostLog(const std::string& line) {
    recordEngineLog(line);
    notifyObserver([&](IPluginViewObserver* o) { o->onHostLog(line); });
}

std::vector<std::string> UPVst3Plugin::recentLogs() const {
    std::lock_guard<std::mutex> lk(stateMu_);
    return recentLogs_;
}

std::string UPVst3Plugin::lastStatus() const {
    std::lock_guard<std::mutex> lk(stateMu_);
    return lastStatus_;
}

bool UPVst3Plugin::lastIsError() const {
    std::lock_guard<std::mutex> lk(stateMu_);
    return lastIsError_;
}

std::string UPVst3Plugin::lastLibraryError() const {
    std::lock_guard<std::mutex> lk(stateMu_);
    return lastLibraryError_;
}

} // namespace up
