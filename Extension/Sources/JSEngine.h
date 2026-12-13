//
//  JSEngine.h
//  UniversalPlugin
//
//  A small wrapper around JavaScriptCore's C API that hosts user DSP code.
//  Plain C on purpose: nothing in here may touch Objective-C, so the render
//  thread can never accidentally message an object or allocate through ARC.
//  The same file links into the headless `uprender` tool for tests.
//
//  Threading model:
//    - JSEngineSetPendingSource / RequestReset / RequestHostReset may be
//      called from any thread (UI, host). They hand work to the render thread.
//    - JSEngineSetRuntimeSource is called once, before the first render.
//    - JSEngineAllocate/Deallocate are called from the host's non-realtime
//      thread while rendering is stopped (allocateRenderResources).
//    - Everything else (Process, ClearMIDI, PushMIDI, channel accessors)
//      is called ONLY from the render thread.
//    - JSEngineCopyStatus may be called from the main thread (it takes a
//      short unfair lock that the render thread also takes when the status
//      changes — which is rare: compiles, errors, log() calls).
//
//  Buffer model:
//    The engine owns stable, malloc'd float buffers for every channel.
//    Float32Array views are created over them ONCE per context with
//    JSObjectMakeTypedArrayWithBytesNoCopy, so the steady-state render
//    path performs no JS allocation. Input is pulled directly into these
//    buffers (zero-copy in); output is memcpy'd out only when the host
//    supplies its own buffer (when the host passes mData == NULL we hand
//    it our buffer pointers — zero-copy out too).
//
//  Watchdog:
//    JavaScriptCore's execution time limit is armed on every context: 5 s for
//    evaluation + init(), 250 ms for a process() block. A script that runs
//    past it is stopped with an uncatchable exception, so `while (1) {}` in
//    user code mutes the instance with a message instead of freezing the
//    host's audio thread (and with it, the ability to save a fix). Inside a
//    sandboxed extension JSC's default interrupt mechanism (Mach exception
//    handlers) is unavailable, so the engine switches JSC to "polling traps"
//    at creation through JSC's option API (see JSEngine.c).
//
//  Context model:
//    One JSGlobalContext lives for the whole allocation. It is created
//    lazily on the render thread, the bundled runtime.js is evaluated into
//    it (providing `state`, `__rt`, and a small DSP library), and then each
//    save re-evaluates the user source wrapped in a function expression:
//
//        (function(){__rt.begin(); <user source>
//        ;return __rt.collect({init?, process?, processBlock?, onMidi?, reset?});})()
//
//    The runtime turns those into the per-block `process` the engine calls
//    (user process() is per frame; processBlock() is the raw block API).
//
//    Top-level let/const/class/function in the user source become locals of
//    that function, so re-evaluation never hits a redeclaration error, and
//    objects the user parks in `state` (or that the runtime keeps, such as
//    synth voices) survive the save. A save that fails to compile, or whose
//    init() throws, leaves the previous hooks running. Reallocation (sample
//    rate / buffer size change) tears the context down, so no typed-array
//    view can outlive its memory; JSEngineRequestReset does the same on
//    purpose (⇧⌘S: start from scratch).
//

#ifndef JSEngine_h
#define JSEngine_h

#include <math.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define JSE_MAX_CHANNELS   8
#define JSE_MIDI_MAX_EVENTS 256   // 8 bytes per event record
#define JSE_MIDI_RECORD_SIZE 8

#define JSE_STATUS_CAP 2048       // bytes, including the terminator
#define JSE_LOG_CAP    4096

// Parameters: a fixed pool of host-visible slots with stable addresses
// 0..JSE_MAX_PARAMS-1. User code names them with param(); declaration order
// binds to slot index. Values live in the engine (not the context), so they
// survive saves, resets and reallocation; the host owns them.
#define JSE_MAX_PARAMS        64
// Probes: numbers the patch writes for its UI (`probe("name").value = x`, or
// `probe("name", n).values` for n of them), 65536 float slots (256 KB) the host
// copies at ~30 Hz and pushes to the UI as changed runs. Declaration order = slot.
#define JSE_MAX_PROBES        65536
#define JSE_PARAM_NAME_MAX    48
#define JSE_PARAM_UNIT_MAX    16
#define JSE_PARAM_CHOICES_MAX 256   // labels separated by '\x1f'

typedef struct {
    bool    used;
    char    name[JSE_PARAM_NAME_MAX];
    float   min, max, def, step;    // step 0 = continuous
    uint8_t curve;                  // 0 linear, 1 logarithmic (display hint)
    char    unit[JSE_PARAM_UNIT_MAX];
    char    choices[JSE_PARAM_CHOICES_MAX];
} JSEParamDecl;

// What a host is shown of a parameter: where it is along its knob, 0..1 — the same range in
// every slot for every patch (why: UPAudioUnit.m, -buildTreeFromDecls:). The patch's range is
// applied here, the way the library's Knob does it: a log parameter lies on a log scale, a
// stepped one snaps, an unused slot is its own value. Any thread; NaN reads as 0.
static inline float JSEParamValueAt(bool used, float min, float max, float step, int curve, float position) {
    float n = position > 0 ? (position > 1 ? 1 : position) : 0;
    if (!used) return n;
    if (!(max > min)) return min;
    float v = (curve == 1 && min > 0) ? min * powf(max / min, n) : min + (max - min) * n;
    if (step > 0) v = min + roundf((v - min) / step) * step;
    return v < min ? min : v > max ? max : v;
}
static inline float JSEParamPositionOf(bool used, float min, float max, int curve, float value) {
    if (!used) return value > 0 ? (value > 1 ? 1 : value) : 0;
    if (!(max > min) || !(value > min)) return 0;
    if (value >= max) return 1;
    return (curve == 1 && min > 0) ? logf(value / min) / logf(max / min) : (value - min) / (max - min);
}
static inline float JSEParamFromPosition(const JSEParamDecl *d, float position) {
    return JSEParamValueAt(d->used, d->min, d->max, d->step, d->curve, position);
}
static inline float JSEParamToPosition(const JSEParamDecl *d, float value) {
    return JSEParamPositionOf(d->used, d->min, d->max, d->curve, value);
}

// The wrapper around user source. tests/js/host.js must use the same strings
// (tests/js/parity.test.js checks). The prefix shares the user's first line so
// reported line numbers match the editor; the suffix starts with a newline so
// a trailing line comment can't swallow it.
#define JSE_WRAP_PREFIX "(function(){__rt.begin();"
#define JSE_WRAP_SUFFIX "\n;return __rt.collect({init:typeof init==='function'?init:undefined,process:typeof process==='function'?process:undefined,processBlock:typeof processBlock==='function'?processBlock:undefined,onMidi:typeof onMidi==='function'?onMidi:undefined,reset:typeof reset==='function'?reset:undefined});})()"

typedef struct JSEngine JSEngine;

#ifdef __cplusplus
extern "C" {
#endif

JSEngine *JSEngineCreate(void);
void      JSEngineDestroy(JSEngine *e);

// Before the first render. Copies the string. Without it a minimal built-in
// runtime is used (state + __rt only, no library).
void JSEngineSetRuntimeSource(JSEngine *e, const char *utf8Runtime);

// Any thread. The library: the user's shared code (NULL or "" = none),
// evaluated after the runtime in every context. `utf8Name` is the sourceURL
// errors are reported with (e.g. "library/default.js"). A change tears the
// context down at the next render (fresh state; parameter values are kept by
// name) and recompiles the current source. A library that doesn't parse is
// refused: the previous one keeps running and the error is reported on the
// library channel of JSEngineCopyStatus.
void JSEngineSetLibrarySource(JSEngine *e, const char *utf8Source, const char *utf8Name);

// Any thread. Copies the string; takes effect at the top of the next render.
void JSEngineSetPendingSource(JSEngine *e, const char *utf8Source);

// Any thread. Like SetPendingSource, but also seeds the "previously declared
// names" the default-value rule compares against, so a restored project's
// first compile keeps the restored values instead of applying defaults.
// `decls` is copied (JSE_MAX_PARAMS entries; unused slots have used == false).
void JSEngineSetPendingSourceWithDecls(JSEngine *e, const char *utf8Source,
                                       const JSEParamDecl *decls);

// Any thread. Like SetPendingSource, but every declared parameter takes its
// default at the next compile (a patch switch, as opposed to a re-save).
void JSEngineSetPendingSourceResettingParams(JSEngine *e, const char *utf8Source);

// Any thread. Relaxed atomics; clamping is the caller's job.
void  JSEngineSetParamValue(JSEngine *e, uint32_t index, float value);
float JSEngineGetParamValue(JSEngine *e, uint32_t index);
void  JSEngineCopyParamValues(JSEngine *e, float out[JSE_MAX_PARAMS]);
// Any thread. The probe slots as last written by the patch (relaxed reads).
void  JSEngineCopyProbeValues(JSEngine *e, float out[JSE_MAX_PROBES]);

// Media: audio files in ~/Music/Universal Plug-In/media/. The patch's media(name)
// asks for a file (a request the host collects here), the host decodes it off the
// render thread and delivers float channels, which the render thread wraps as
// zero-copy Float32Arrays at the next block boundary and hands to the runtime
// (__rt.deliverMedia). media.write(...) goes the other way: the engine copies the
// samples on the render thread and the host writes the file.
#define JSE_MEDIA_NAME_MAX     128
#define JSE_MEDIA_MAX_CHANNELS 8
#define JSE_MEDIA_MAX_REQUESTS 32

typedef struct JSEMediaWrite {
    struct JSEMediaWrite *next;
    char name[JSE_MEDIA_NAME_MAX];
    uint32_t channels, frames;
    double sampleRate;
    float *data[JSE_MEDIA_MAX_CHANNELS];   // malloc'd per channel; free with JSEngineFreeMediaWrite
} JSEMediaWrite;

// Main thread. Names media() asked for since the last call (consumed). Returns the count.
uint32_t JSEngineCopyMediaRequests(JSEngine *e, char out[][JSE_MEDIA_NAME_MAX], uint32_t cap);
// Any single thread (the host's media queue). Hands a decoded file to the patch: the
// data is copied here (frames floats per channel; channels may be 0 with an error).
// error: NULL/"" when fine; otherwise the handle gets it and stays not ready.
void JSEngineDeliverMedia(JSEngine *e, const char *name, uint32_t channels, uint32_t frames,
                          double sampleRate, const float *const *data, const char *error);
// Any thread. The media/ listing as a JSON array of names; the runtime's media.files.
void JSEngineSetMediaFiles(JSEngine *e, const char *json);
// Main thread. Writes the patch asked for (a linked list, newest first), or NULL. Free each.
JSEMediaWrite *JSEngineTakeMediaWrites(JSEngine *e);
void JSEngineFreeMediaWrite(JSEMediaWrite *w);

// Main thread. Returns true once per publish (each successful compile that
// ran param() declarations), copying all slots. *valuesChanged is set when the
// compile applied defaults or clamps, so the host should re-read values.
bool JSEngineCopyParamDecls(JSEngine *e, JSEParamDecl out[JSE_MAX_PARAMS],
                            bool *valuesChanged);

// Any thread. Tear the context down at the next render: fresh `state`, the
// current source recompiled from scratch (⇧⌘S).
void JSEngineRequestReset(JSEngine *e);

// Any thread. At the next render, call __rt.onHostReset() (which calls the
// user's reset() hook if defined). Code and state are kept. For AUAudioUnit
// -reset / transport stop.
void JSEngineRequestHostReset(JSEngine *e);

// Non-realtime, render stopped.
void JSEngineAllocate(JSEngine *e, double sampleRate, uint32_t maxFrames,
                      uint32_t inChannels, uint32_t outChannels);
void JSEngineDeallocate(JSEngine *e);

// Render thread only.
float *JSEngineInputChannel(JSEngine *e, uint32_t channel);
float *JSEngineOutputChannel(JSEngine *e, uint32_t channel);
void   JSEngineZeroInputs(JSEngine *e, uint32_t frames);
void   JSEngineZeroOutputs(JSEngine *e, uint32_t frames);

void JSEngineClearMIDI(JSEngine *e);
void JSEnginePushMIDI(JSEngine *e, uint32_t frameOffset,
                      const uint8_t *data, uint32_t length);
// MIDI from the plug-in's own UI (a keyboard widget): queued from the main thread,
// delivered at frame 0 of the next block, ahead of the host's events. A ring of
// JSE_MIDI_QUEUE events; when it is full the event is dropped.
#define JSE_MIDI_QUEUE 64
void JSEngineQueueMIDI(JSEngine *e, const uint8_t *data, uint32_t length);   // main thread
void JSEngineDrainQueuedMIDI(JSEngine *e);                                   // render thread, after ClearMIDI

#ifdef _WIN32
// Render thread, before JSEngineProcess (the Windows engine only). The host's transport at the
// start of this block. Patches read it as `__transport`, a Float64Array that exists from the
// start: [calls so far, playing, tempo, position, loop start, loop end], the last three in quarter
// notes. Tempo 0 = the host gave none. Loop end 0 = the host isn't looping.
void JSEngineSetTransport(JSEngine *e, bool playing, double bpm, double quarterNotes,
                          double loopStart, double loopEnd);
#endif

// Render thread. Applies pending reset / source (creating the context and
// compiling if needed), then calls process(). Returns true if process() ran
// successfully; when it returns false the caller should output silence.
bool JSEngineProcess(JSEngine *e, uint32_t frames);

// Whether the watchdog can actually stop scripts in this process (JSC was
// switched to polling traps). False would mean an infinite loop still hangs.
bool JSEngineWatchdogAvailable(void);

// Any thread. DSP load: process() wall time as a fraction of the block's
// duration (1.0 = the whole time budget). `recent` is smoothed, `peak` decays.
void JSEngineGetLoad(JSEngine *e, float *recent, float *peak);

// Main thread. Returns true if anything changed since the last call, and
// fills `status` (the patch's status: UTF-8, NUL-terminated, at most
// statusCap bytes) and whether it's an error; `library` (the library's error
// text, "" when it loaded fine — it persists until the next library change);
// and any pending log() output into `log` (consumed by this call; log[0] ==
// '\0' when there is none). Any buffer may be NULL.
bool JSEngineCopyStatus(JSEngine *e,
                        char *status, size_t statusCap, bool *isError,
                        char *library, size_t libraryCap,
                        char *log, size_t logCap);

// Any thread. Make the next JSEngineCopyStatus return true even if nothing
// changed (a newly opened window, or a save that turned out to be a no-op).
void JSEngineRepublishStatus(JSEngine *e);

// Main thread only. Parse-only check in a private context (not the render
// context), so a syntax error can be reported instantly and even when the
// host isn't rendering. asPatch: apply the user-source wrapper so line
// numbers match the editor (urlName "dsp.js"); else a library ("library/x.js").
// Returns false and fills `err` with the same text the engine would report.
bool JSEngineCheckSyntax(const char *source, bool asPatch, const char *urlName,
                         char *err, size_t errCap);

#ifdef __cplusplus
}
#endif

#endif /* JSEngine_h */
