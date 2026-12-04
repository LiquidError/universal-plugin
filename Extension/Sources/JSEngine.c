//
//  JSEngine.c
//  UniversalPlugin
//
//  Plain C. See JSEngine.h for the threading, buffer and context model.
//

#include "JSEngine.h"
#include <JavaScriptCore/JavaScriptCore.h>
#include <os/lock.h>
#include <stdatomic.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

// JavaScriptCore's execution watchdog (JSContextRefPrivate.h — not in the
// public headers, but exported by the framework and what Safari's "slow
// script" handling uses). When a script runs past the limit, JSC stops it at
// the next loop iteration or call and the API call returns with an uncatchable
// exception. Without it, `while (1) {}` in process() takes the host's audio
// thread down with it and Save can never reach the engine again.
typedef bool (*JSShouldTerminateCallback)(JSContextRef ctx, void *context);
extern void JSContextGroupSetExecutionTimeLimit(JSContextGroupRef group, double limit,
                                                JSShouldTerminateCallback callback, void *context);
extern void JSContextGroupClearExecutionTimeLimit(JSContextGroupRef group);

#define JSE_LIMIT_COMPILE 5.0     // seconds: evaluate + init() (allocations, JIT warm-up)
#define JSE_LIMIT_BLOCK   0.25    // seconds: one process() block (a block is ~10 ms)

// How the watchdog interrupts running JavaScript. By default JSC does it with
// Mach exception handlers, which it will not install inside a sandboxed
// extension — so the timer fires and nothing happens, and `while (1) {}` hangs
// the host anyway. With "polling traps", compiled code checks a flag at loop
// back-edges and calls instead (a load and a branch; negligible). That option
// can only be set from inside the process through JSC's own option machinery
// (environment overrides are ignored by the system JavaScriptCore). These are
// C++ static functions with plain-C calling conventions; the asm labels bind
// to their exported mangled names. Must run before the first VM is created.
extern void wtf_initialize(void)
    __asm__("__ZN3WTF10initializeEv");
extern void jsc_Config_enableRestrictedOptions(void)
    __asm__("__ZN3JSC6Config23enableRestrictedOptionsEv");
extern bool jsc_Options_setOption(const char *arg, bool verify)
    __asm__("__ZN3JSC7Options9setOptionEPKcb");
// Options::initializeWithOptionsCustomization(const WTF::ScopedLambda<void()>&).
// Initializes the *options* only (a no-op if they already are); the lambda is
// { void (*impl)(void *arg); void *arg; }.
extern void jsc_Options_initializeWithOptionsCustomization(const void *scopedLambda)
    __asm__("__ZN3JSC7Options34initializeWithOptionsCustomizationERKN3WTF12ScopedLambdaIFvvEEE");

static atomic_bool g_pollingTraps;    // true once the option took
static void jse_customize_jsc_options(void *arg) {
    (void)arg;
    if (jsc_Options_setOption("usePollingTraps=true", true)) atomic_store(&g_pollingTraps, true);
}
// Must run before the first VM is created in the process. Order matters,
// established empirically (reproduced with auval in the sandboxed extension):
//  1. WTF::initialize(): initializing JSC's options without it trips an
//     assertion in heap setup (in the extension process WTF is already up).
//  2. enableRestrictedOptions(): asserts if called after JSC initialized.
//  3. Initialize the options (not the VM): full JSC initialization freezes
//     the option block read-only; writing after that faults. Options-only
//     initialization leaves it writable.
//  4. Set the option. The first real VM then runs JSC's initialization with
//     usePollingTraps already true.
static void jse_configure_jsc(void) {
    static bool done = false;
    if (done) return;
    done = true;
    wtf_initialize();
    jsc_Config_enableRestrictedOptions();
    struct { void (*impl)(void *); void *arg; } lambda = { jse_customize_jsc_options, NULL };
    jsc_Options_initializeWithOptionsCustomization(&lambda);
    if (!atomic_load(&g_pollingTraps) && jsc_Options_setOption("usePollingTraps=true", true))
        atomic_store(&g_pollingTraps, true);
}

bool JSEngineWatchdogAvailable(void) {
    return atomic_load(&g_pollingTraps);
}

// Used when no runtime.js was provided (e.g. a bare uprender run).
static const char *kFallbackRuntime =
    "var state = {};"
    "var __rt = {"
    "  compileCount: 0, hooks: null,"
    "  begin: function () { this.compileCount++; },"
    "  collect: function (h) {"
    "    var p = h.processBlock || h.process;"
    "    if (typeof p !== 'function') throw new Error('define a global function processBlock(inputs, outputs, frames, midi, midiCount) (no runtime loaded)');"
    "    this.hooks = { init: h.init, process: p, reset: h.reset }; return this.hooks;"
    "  },"
    "  onHostReset: function () { if (this.hooks && typeof this.hooks.reset === 'function') this.hooks.reset(); }"
    "};";

typedef struct {
    char *source;
    JSEParamDecl *decls;     // optional: seeds prevNames before the compile
} JSEPending;

typedef struct {
    char *source;            // "" = no library
    char *name;              // sourceURL for error messages, e.g. "library/default.js"
} JSELibraryPending;

typedef struct JSEMediaDelivery {
    struct JSEMediaDelivery *next;
    char name[JSE_MEDIA_NAME_MAX];
    char error[256];
    uint32_t channels, frames;
    double sampleRate;
    float *data[JSE_MEDIA_MAX_CHANNELS];   // malloc'd per channel; ownership moves to JSC typed arrays
} JSEMediaDelivery;

struct JSEngine {
    // ---- render-thread state ----
    JSGlobalContextRef ctx;
    bool ctxUsable;          // runtime evaluated OK; compiles may proceed
    JSObjectRef rt;          // protected: the runtime's __rt object
    JSObjectRef fnHostReset; // protected: __rt.onHostReset, may be NULL
    JSObjectRef fnInit;      // protected, may be NULL
    JSObjectRef fnProcess;   // protected
    JSObjectRef fnReset;     // protected, may be NULL
    JSObjectRef jsInputs;    // protected JS Array of Float32Array
    JSObjectRef jsOutputs;   // protected JS Array of Float32Array
    JSObjectRef jsMidi;      // protected Uint8Array
    JSObjectRef jsParams;    // protected Float32Array over paramValues
    JSObjectRef jsProbes;    // protected Float32Array over probeValues
    bool processValid;
    bool needsRebuild;
    bool allocated;
    uint32_t ctxCompiles;    // successful compiles in this context
    double currentLimit;     // watchdog limit currently set on the context group
    bool watchdogFired;      // set by the callback; read when the call returns

    // DSP load: process() wall time as a fraction of the block's duration.
    _Atomic float loadRecent;    // smoothed
    _Atomic float loadPeak;      // decays slowly

    char *currentSource;     // owned by render thread
    char *runtimeSource;     // set before first render; NULL = fallback
    char *librarySource;     // owned by render thread; NULL = none
    char *libraryName;       // its sourceURL; owned by render thread

    double   sampleRate;
    uint32_t maxFrames;
    uint32_t inChans;
    uint32_t outChans;
    float   *inBuf[JSE_MAX_CHANNELS];
    float   *outBuf[JSE_MAX_CHANNELS];
    uint8_t *midiBuf;
    uint32_t midiCap;        // bytes
    uint32_t midiCount;      // events this block

    JSClassRef logClass;
    JSClassRef declareParamClass;
    JSClassRef mediaRequestClass;
    JSClassRef mediaWriteClass;
    JSObjectRef fnDeliverMedia;    // protected: __rt.deliverMedia, may be NULL
    JSObjectRef fnSetMediaFiles;   // protected: __rt.setMediaFiles, may be NULL
    char *mediaFilesJSON;          // render-thread copy of the latest listing (for new contexts)

    // Parameter declarations being collected during a compile.
    JSEParamDecl stagingDecls[JSE_MAX_PARAMS];
    bool declsOpen;          // param() allowed (top level + init())
    bool stagingValuesChanged;
    char prevNames[JSE_MAX_PARAMS][JSE_PARAM_NAME_MAX];  // "" = unused
    float prevValues[JSE_MAX_PARAMS];                    // snapshot at compile start

    // ---- cross-thread ----
    _Atomic(JSEPending *) pending;
    _Atomic(JSELibraryPending *) pendingLibrary;   // consumed by the render thread
    _Atomic(JSEMediaDelivery *) mediaDeliveries;   // main → render: decoded files (a stack)
    _Atomic(char *) pendingMediaFiles;             // main → render: the listing as JSON
    _Atomic(JSEMediaWrite *) mediaWrites;          // render → main: files to write (a stack)
    char mediaRequests[JSE_MEDIA_MAX_REQUESTS][JSE_MEDIA_NAME_MAX];   // under statusLock
    uint32_t mediaRequestCount;
    atomic_bool pendingReset;
    atomic_bool pendingHostReset;
    uint8_t midiQueue[JSE_MIDI_QUEUE][4];          // main → render: UI MIDI (len, status, d1, d2)
    _Atomic uint32_t midiQueueHead;                // written by the producer (main thread)
    _Atomic uint32_t midiQueueTail;                // written by the consumer (render thread)
    _Atomic float paramValues[JSE_MAX_PARAMS];   // THE values; host-owned
    _Atomic float probeValues[JSE_MAX_PROBES];   // written by the patch, read by the UI

    os_unfair_lock statusLock;
    bool  statusDirty;
    bool  statusIsError;
    char  statusText[JSE_STATUS_CAP];
    char  libraryText[JSE_STATUS_CAP];   // the library's error text; "" = it loaded fine
    char  logText[JSE_LOG_CAP];
    size_t logLen;
    bool  declsDirty;
    bool  declsValuesChanged;
    JSEParamDecl publishedDecls[JSE_MAX_PARAMS];
};

#pragma mark - Status / log

// Two channels: the patch's status (what the pill shows, with isError) and
// the library's, which holds its error text or "" once it loaded cleanly.
static void jse_status_setc(JSEngine *e, bool library, bool isError, const char *fmt, ...) {
    char buf[JSE_STATUS_CAP];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);

    os_unfair_lock_lock(&e->statusLock);
    if (library) {
        strlcpy(e->libraryText, buf, sizeof(e->libraryText));
    } else {
        strlcpy(e->statusText, buf, sizeof(e->statusText));
        e->statusIsError = isError;
    }
    e->statusDirty = true;
    os_unfair_lock_unlock(&e->statusLock);
}
#define jse_status_set(e, isError, ...)  jse_status_setc(e, false, isError, __VA_ARGS__)

static void jse_library_status_clear(JSEngine *e) {
    os_unfair_lock_lock(&e->statusLock);
    if (e->libraryText[0]) { e->libraryText[0] = '\0'; e->statusDirty = true; }
    os_unfair_lock_unlock(&e->statusLock);
}

static void jse_log_append(JSEngine *e, const char *line) {
    os_unfair_lock_lock(&e->statusLock);
    size_t len = strlen(line);
    if (e->logLen + len + 2 < sizeof(e->logText)) {
        memcpy(e->logText + e->logLen, line, len);
        e->logLen += len;
        e->logText[e->logLen++] = '\n';
        e->logText[e->logLen] = '\0';
        e->statusDirty = true;
    }
    os_unfair_lock_unlock(&e->statusLock);
}

bool JSEngineCopyStatus(JSEngine *e,
                        char *status, size_t statusCap, bool *isError,
                        char *library, size_t libraryCap,
                        char *log, size_t logCap) {
    if (log && logCap) log[0] = '\0';
    if (status && statusCap) status[0] = '\0';
    if (library && libraryCap) library[0] = '\0';

    os_unfair_lock_lock(&e->statusLock);
    if (!e->statusDirty) {
        os_unfair_lock_unlock(&e->statusLock);
        return false;
    }
    e->statusDirty = false;
    if (status && statusCap) strlcpy(status, e->statusText, statusCap);
    if (isError) *isError = e->statusIsError;
    if (library && libraryCap) strlcpy(library, e->libraryText, libraryCap);
    if (e->logLen > 0) {
        if (log && logCap) strlcpy(log, e->logText, logCap);
        e->logLen = 0;
        e->logText[0] = '\0';
    }
    os_unfair_lock_unlock(&e->statusLock);
    return true;
}

static void jse_format_exception(JSContextRef ctx, JSValueRef exc, const char *phase,
                                 const char *suffix, char *out, size_t cap);
static void jse_configure_jsc(void);

// A private context for parse-only checks off the render thread. Contexts
// aren't shared across threads, so this one is main-thread only by contract.
bool JSEngineCheckSyntax(const char *source, bool asPatch, const char *urlName,
                         char *err, size_t errCap) {
    static JSGlobalContextRef checkCtx = NULL;
    if (err && errCap) err[0] = '\0';
    if (!source) return true;
    if (!checkCtx) {
        jse_configure_jsc();
        checkCtx = JSGlobalContextCreate(NULL);
        if (!checkCtx) return true;   // can't check: let the engine decide
    }
    char *text = (char *)source;
    if (asPatch) {
        size_t n = strlen(JSE_WRAP_PREFIX) + strlen(source) + strlen(JSE_WRAP_SUFFIX) + 1;
        text = malloc(n);
        if (!text) return true;
        strlcpy(text, JSE_WRAP_PREFIX, n);
        strlcat(text, source, n);
        strlcat(text, JSE_WRAP_SUFFIX, n);
    }
    JSStringRef script = JSStringCreateWithUTF8CString(text);
    JSStringRef url = JSStringCreateWithUTF8CString(urlName ? urlName : (asPatch ? "dsp.js" : "library.js"));
    JSValueRef exc = NULL;
    bool ok = JSCheckScriptSyntax(checkCtx, script, url, 1, &exc);
    if (!ok && err && errCap) {
        jse_format_exception(checkCtx, exc, asPatch ? "compile" : "library",
                             asPatch ? " \xE2\x80\x94 previous version still running"
                                     : " \xE2\x80\x94 the previous library is still running",
                             err, errCap);
    }
    JSStringRelease(script);
    JSStringRelease(url);
    if (text != source) free(text);
    JSGarbageCollect(checkCtx);
    return ok;
}

void JSEngineCopyProbeValues(JSEngine *e, float out[JSE_MAX_PROBES]) {
    for (uint32_t i = 0; i < JSE_MAX_PROBES; i++) out[i] = atomic_load_explicit(&e->probeValues[i], memory_order_relaxed);
}

void JSEngineRepublishStatus(JSEngine *e) {
    os_unfair_lock_lock(&e->statusLock);
    e->statusDirty = true;
    os_unfair_lock_unlock(&e->statusLock);
}

#pragma mark - Parameters (cross-thread)

void JSEngineSetParamValue(JSEngine *e, uint32_t index, float value) {
    if (index >= JSE_MAX_PARAMS) return;
    atomic_store_explicit(&e->paramValues[index], value, memory_order_relaxed);
}

float JSEngineGetParamValue(JSEngine *e, uint32_t index) {
    if (index >= JSE_MAX_PARAMS) return 0.0f;
    return atomic_load_explicit(&e->paramValues[index], memory_order_relaxed);
}

void JSEngineCopyParamValues(JSEngine *e, float out[JSE_MAX_PARAMS]) {
    for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++)
        out[i] = atomic_load_explicit(&e->paramValues[i], memory_order_relaxed);
}

bool JSEngineCopyParamDecls(JSEngine *e, JSEParamDecl out[JSE_MAX_PARAMS], bool *valuesChanged) {
    os_unfair_lock_lock(&e->statusLock);
    if (!e->declsDirty) {
        os_unfair_lock_unlock(&e->statusLock);
        return false;
    }
    memcpy(out, e->publishedDecls, sizeof(e->publishedDecls));
    if (valuesChanged) *valuesChanged = e->declsValuesChanged;
    e->declsDirty = false;
    e->declsValuesChanged = false;
    os_unfair_lock_unlock(&e->statusLock);
    return true;
}

// The value rule, applied the moment a slot is declared (so init() already
// reads the right value). Values follow *names*: if a parameter with this name
// existed in the previous compile — in any slot — its value is carried over
// (clamped into the new range), so inserting or reordering param() calls
// doesn't reset anything. A name not seen before takes its default. Slots no
// longer declared go to 0 once the compile succeeds (jse_commit_param_decls): the
// host is told all JSE_MAX_PARAMS slots exist, and a controller's LED ring or the
// host's own slider then shows which ones a patch uses. (Host automation stays
// bound to slots.)
// The previous names/values are snapshotted at compile start; a patch switch
// clears the names so everything takes defaults.
// Render thread. Returns true if the value changed.
static bool jse_apply_param_rule(JSEngine *e, uint32_t i, const JSEParamDecl *d) {
    float cur = atomic_load_explicit(&e->paramValues[i], memory_order_relaxed);
    float want = d->def;
    for (uint32_t j = 0; j < JSE_MAX_PARAMS; j++) {
        if (e->prevNames[j][0] && strcmp(d->name, e->prevNames[j]) == 0) {
            float v = e->prevValues[j];
            want = v < d->min ? d->min : v > d->max ? d->max : v;
            break;
        }
    }
    if (want == cur) return false;
    atomic_store_explicit(&e->paramValues[i], want, memory_order_relaxed);
    return true;
}

// Render thread, after a successful compile: remember the names for the next
// compile and publish the declarations to the main thread.
static void jse_commit_param_decls(JSEngine *e) {
    for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++) {
        const JSEParamDecl *d = &e->stagingDecls[i];
        strlcpy(e->prevNames[i], d->used ? d->name : "", sizeof(e->prevNames[i]));
        if (!d->used && atomic_load_explicit(&e->paramValues[i], memory_order_relaxed) != 0.0f) {
            atomic_store_explicit(&e->paramValues[i], 0.0f, memory_order_relaxed);   // an unused slot reads 0
            e->stagingValuesChanged = true;
        }
    }
    os_unfair_lock_lock(&e->statusLock);
    memcpy(e->publishedDecls, e->stagingDecls, sizeof(e->publishedDecls));
    e->declsDirty = true;
    e->declsValuesChanged = e->declsValuesChanged || e->stagingValuesChanged;
    os_unfair_lock_unlock(&e->statusLock);
    e->stagingValuesChanged = false;
}

#pragma mark - JS helpers

static void jse_js_to_cstr(JSContextRef ctx, JSValueRef v, char *out, size_t cap) {
    out[0] = '\0';
    if (!v) return;
    JSStringRef s = JSValueToStringCopy(ctx, v, NULL);
    if (!s) return;
    JSStringGetUTF8CString(s, out, cap);
    JSStringRelease(s);
}

static JSValueRef jse_get_prop(JSContextRef ctx, JSObjectRef o, const char *name) {
    JSStringRef n = JSStringCreateWithUTF8CString(name);
    JSValueRef v = JSObjectGetProperty(ctx, o, n, NULL);
    JSStringRelease(n);
    return v;
}

static JSValueRef jse_make_error(JSContextRef ctx, const char *message) {
    JSStringRef s = JSStringCreateWithUTF8CString(message);
    JSValueRef arg = JSValueMakeString(ctx, s);
    JSStringRelease(s);
    return JSObjectMakeError(ctx, 1, &arg, NULL);
}

// "<phase> error (<file>:<line>[:<column>]): <message><suffix>" — the page
// parses the parenthesis to mark the line in the right editor.
static void jse_format_exception(JSContextRef ctx, JSValueRef exc, const char *phase,
                                 const char *suffix, char *out, size_t cap) {
    char msg[1200];
    char url[128] = "";
    jse_js_to_cstr(ctx, exc, msg, sizeof(msg));
    int line = -1, column = -1;
    if (exc && JSValueIsObject(ctx, exc)) {
        JSObjectRef o = JSValueToObject(ctx, exc, NULL);
        if (o) {
            JSValueRef lv = jse_get_prop(ctx, o, "line");
            if (lv && JSValueIsNumber(ctx, lv)) line = (int)JSValueToNumber(ctx, lv, NULL);
            JSValueRef cv = jse_get_prop(ctx, o, "column");
            if (cv && JSValueIsNumber(ctx, cv)) column = (int)JSValueToNumber(ctx, cv, NULL);
            JSValueRef uv = jse_get_prop(ctx, o, "sourceURL");
            if (uv && JSValueIsString(ctx, uv)) jse_js_to_cstr(ctx, uv, url, sizeof(url));
        }
    }
    if (!suffix) suffix = "";
    if (line >= 0 && url[0] && column > 0) {
        snprintf(out, cap, "%s error (%s:%d:%d): %s%s", phase, url, line, column, msg, suffix);
    } else if (line >= 0 && url[0]) {
        snprintf(out, cap, "%s error (%s:%d): %s%s", phase, url, line, msg, suffix);
    } else if (line >= 0) {
        snprintf(out, cap, "%s error (line %d): %s%s", phase, line, msg, suffix);
    } else {
        snprintf(out, cap, "%s error: %s%s", phase, msg, suffix);
    }
}

static void jse_exception_to_status(JSEngine *e, bool library, const char *phase, JSValueRef exc,
                                    const char *suffix) {
    char buf[JSE_STATUS_CAP];
    jse_format_exception(e->ctx, exc, phase, suffix, buf, sizeof(buf));
    jse_status_setc(e, library, true, "%s", buf);
}

static void jse_set_global(JSContextRef ctx, const char *name, JSValueRef value) {
    JSObjectRef global = JSContextGetGlobalObject(ctx);
    JSStringRef n = JSStringCreateWithUTF8CString(name);
    JSObjectSetProperty(ctx, global, n, value, kJSPropertyAttributeNone, NULL);
    JSStringRelease(n);
}

static JSObjectRef jse_as_function(JSContextRef ctx, JSValueRef v) {
    if (!v || !JSValueIsObject(ctx, v)) return NULL;
    JSObjectRef o = JSValueToObject(ctx, v, NULL);
    if (!o || !JSObjectIsFunction(ctx, o)) return NULL;
    return o;
}

static JSObjectRef jse_as_object(JSContextRef ctx, JSValueRef v) {
    if (!v || !JSValueIsObject(ctx, v)) return NULL;
    return JSValueToObject(ctx, v, NULL);
}

static bool jse_eval(JSContextRef ctx, const char *source, const char *urlName, JSValueRef *result,
                     JSValueRef *exc) {
    JSStringRef script = JSStringCreateWithUTF8CString(source);
    JSStringRef url = JSStringCreateWithUTF8CString(urlName);
    *exc = NULL;
    JSValueRef r = JSEvaluateScript(ctx, script, NULL, url, 1, exc);
    JSStringRelease(script);
    JSStringRelease(url);
    if (result) *result = r;
    return *exc == NULL;
}

// log(...) — visible in the plugin UI. Backed by a class so we can smuggle
// the engine pointer through JSObjectGetPrivate.
static JSValueRef jse_log_callback(JSContextRef ctx, JSObjectRef function,
                                   JSObjectRef thisObject, size_t argc,
                                   const JSValueRef argv[], JSValueRef *exception) {
    (void)thisObject; (void)exception;
    JSEngine *e = (JSEngine *)JSObjectGetPrivate(function);
    if (!e) return JSValueMakeUndefined(ctx);
    char line[512];
    size_t pos = 0;
    line[0] = '\0';
    for (size_t i = 0; i < argc && pos + 2 < sizeof(line); i++) {
        char part[256];
        jse_js_to_cstr(ctx, argv[i], part, sizeof(part));
        if (i > 0 && pos + 1 < sizeof(line)) line[pos++] = ' ';
        size_t len = strlen(part);
        if (len > sizeof(line) - pos - 1) len = sizeof(line) - pos - 1;
        memcpy(line + pos, part, len);
        pos += len;
        line[pos] = '\0';
    }
    jse_log_append(e, line);
    return JSValueMakeUndefined(ctx);
}

// __declareParam(index, name, min, max, default, unit, curve, step, choices)
// Called by the runtime's param(). Only legal while a compile is collecting
// declarations (top level and init()).
static JSValueRef jse_declare_param_callback(JSContextRef ctx, JSObjectRef function,
                                             JSObjectRef thisObject, size_t argc,
                                             const JSValueRef argv[], JSValueRef *exception) {
    (void)thisObject;
    JSEngine *e = (JSEngine *)JSObjectGetPrivate(function);
    if (!e) return JSValueMakeUndefined(ctx);
    if (!e->declsOpen) {
        *exception = jse_make_error(ctx, "param() must be called at top level or in init(), not in process()");
        return JSValueMakeUndefined(ctx);
    }
    if (argc < 5) {
        *exception = jse_make_error(ctx, "param(): internal error (bad declaration)");
        return JSValueMakeUndefined(ctx);
    }
    double idx = JSValueToNumber(ctx, argv[0], NULL);
    if (!(idx >= 0 && idx < JSE_MAX_PARAMS)) {
        char msg[96];
        snprintf(msg, sizeof msg, "param(): too many parameters (max %d)", JSE_MAX_PARAMS);
        *exception = jse_make_error(ctx, msg);
        return JSValueMakeUndefined(ctx);
    }
    JSEParamDecl *d = &e->stagingDecls[(uint32_t)idx];
    memset(d, 0, sizeof(*d));
    d->used = true;
    jse_js_to_cstr(ctx, argv[1], d->name, sizeof(d->name));
    d->min = (float)JSValueToNumber(ctx, argv[2], NULL);
    d->max = (float)JSValueToNumber(ctx, argv[3], NULL);
    d->def = (float)JSValueToNumber(ctx, argv[4], NULL);
    if (argc > 5 && JSValueIsString(ctx, argv[5])) jse_js_to_cstr(ctx, argv[5], d->unit, sizeof(d->unit));
    if (argc > 6 && JSValueIsNumber(ctx, argv[6])) d->curve = (uint8_t)JSValueToNumber(ctx, argv[6], NULL);
    if (argc > 7 && JSValueIsNumber(ctx, argv[7])) d->step = (float)JSValueToNumber(ctx, argv[7], NULL);
    if (argc > 8 && JSValueIsString(ctx, argv[8])) jse_js_to_cstr(ctx, argv[8], d->choices, sizeof(d->choices));
    if (!(d->min < d->max)) d->max = d->min + 1.0f;      // runtime validates; belt and braces
    if (d->def < d->min) d->def = d->min;
    if (d->def > d->max) d->def = d->max;
    if (d->step < 0) d->step = 0;
    if (!d->name[0]) snprintf(d->name, sizeof(d->name), "Param %u", (uint32_t)idx + 1);
    if (jse_apply_param_rule(e, (uint32_t)idx, d)) e->stagingValuesChanged = true;
    return JSValueMakeUndefined(ctx);
}

#pragma mark - Watchdog

static bool jse_should_terminate(JSContextRef ctx, void *context) {
    (void)ctx;
    JSEngine *e = (JSEngine *)context;
    e->watchdogFired = true;
    return true;    // terminate
}

static void jse_set_limit(JSEngine *e, double seconds) {
    if (!e->ctx || e->currentLimit == seconds) return;
    JSContextGroupSetExecutionTimeLimit(JSContextGetGroup(e->ctx), seconds, jse_should_terminate, e);
    e->currentLimit = seconds;
}

// Report an exception, naming the watchdog when it was the cause.
static void jse_report_to(JSEngine *e, bool library, const char *phase, JSValueRef exc,
                          const char *suffix, double limit) {
    if (e->watchdogFired) {
        e->watchdogFired = false;
        if (limit >= 1.0) {
            jse_status_setc(e, library, true, "%s stopped after %.0f s \xE2\x80\x94 an infinite loop in top-level code or init()?%s",
                            phase, limit, suffix ? suffix : "");
        } else {
            jse_status_setc(e, library, true, "%s ran for more than %.0f ms and was stopped \xE2\x80\x94 an infinite loop?%s",
                            phase, limit * 1000.0, suffix ? suffix : "");
        }
        return;
    }
    jse_exception_to_status(e, library, phase, exc, suffix);
}
#define jse_report(e, ...) jse_report_to(e, false, __VA_ARGS__)

#pragma mark - Context lifecycle

static void jse_unprotect(JSEngine *e, JSObjectRef *slot) {
    if (*slot) {
        JSValueUnprotect(e->ctx, *slot);
        *slot = NULL;
    }
}

static void jse_teardown_context(JSEngine *e) {
    if (!e->ctx) return;
    jse_unprotect(e, &e->fnInit);
    jse_unprotect(e, &e->fnProcess);
    jse_unprotect(e, &e->fnReset);
    jse_unprotect(e, &e->fnHostReset);
    jse_unprotect(e, &e->fnDeliverMedia);
    jse_unprotect(e, &e->fnSetMediaFiles);
    jse_unprotect(e, &e->rt);
    jse_unprotect(e, &e->jsInputs);
    jse_unprotect(e, &e->jsOutputs);
    jse_unprotect(e, &e->jsMidi);
    jse_unprotect(e, &e->jsParams);
    jse_unprotect(e, &e->jsProbes);
    JSGlobalContextRelease(e->ctx);
    e->ctx = NULL;
    e->ctxUsable = false;
    e->processValid = false;
    e->ctxCompiles = 0;
    e->currentLimit = 0;
    e->watchdogFired = false;
}

// __mediaRequest(name): the runtime's media(name) asks the host for a file.
static JSValueRef jse_media_request_callback(JSContextRef ctx, JSObjectRef function,
                                             JSObjectRef thisObject, size_t argc,
                                             const JSValueRef argv[], JSValueRef *exception) {
    (void)thisObject; (void)exception;
    JSEngine *e = (JSEngine *)JSObjectGetPrivate(function);
    if (!e || argc < 1) return JSValueMakeUndefined(ctx);
    char name[JSE_MEDIA_NAME_MAX];
    jse_js_to_cstr(ctx, argv[0], name, sizeof(name));
    os_unfair_lock_lock(&e->statusLock);
    bool dup = false;
    for (uint32_t i = 0; i < e->mediaRequestCount; i++) if (strcmp(e->mediaRequests[i], name) == 0) dup = true;
    if (!dup && e->mediaRequestCount < JSE_MEDIA_MAX_REQUESTS) strlcpy(e->mediaRequests[e->mediaRequestCount++], name, JSE_MEDIA_NAME_MAX);
    os_unfair_lock_unlock(&e->statusLock);
    return JSValueMakeUndefined(ctx);
}

// __mediaWrite(name, [Float32Array…], sampleRate): copy the samples now (the one
// deliberate hiccup), hand them to the host to write.
static JSValueRef jse_media_write_callback(JSContextRef ctx, JSObjectRef function,
                                           JSObjectRef thisObject, size_t argc,
                                           const JSValueRef argv[], JSValueRef *exception) {
    (void)thisObject;
    JSEngine *e = (JSEngine *)JSObjectGetPrivate(function);
    if (!e) return JSValueMakeUndefined(ctx);
    if (argc < 3 || !JSValueIsObject(ctx, argv[1])) { *exception = jse_make_error(ctx, "media.write(name, [channels], { sampleRate })"); return JSValueMakeUndefined(ctx); }
    JSEMediaWrite *w = calloc(1, sizeof(JSEMediaWrite));
    jse_js_to_cstr(ctx, argv[0], w->name, sizeof(w->name));
    w->sampleRate = JSValueToNumber(ctx, argv[2], NULL);
    JSObjectRef arr = JSValueToObject(ctx, argv[1], NULL);
    JSValueRef lenV = jse_get_prop(ctx, arr, "length");
    uint32_t n = (uint32_t)JSValueToNumber(ctx, lenV, NULL);
    if (n < 1 || n > JSE_MEDIA_MAX_CHANNELS) { free(w); *exception = jse_make_error(ctx, "media.write(): 1 to 8 channels"); return JSValueMakeUndefined(ctx); }
    for (uint32_t c = 0; c < n; c++) {
        JSValueRef v = JSObjectGetPropertyAtIndex(ctx, arr, c, NULL);
        JSObjectRef ta = (v && JSValueIsObject(ctx, v)) ? JSValueToObject(ctx, v, NULL) : NULL;
        if (!ta || JSValueGetTypedArrayType(ctx, ta, NULL) != kJSTypedArrayTypeFloat32Array) {
            JSEngineFreeMediaWrite(w); *exception = jse_make_error(ctx, "media.write(): channels must be Float32Arrays"); return JSValueMakeUndefined(ctx);
        }
        size_t bytes = JSObjectGetTypedArrayByteLength(ctx, ta, NULL);
        uint32_t frames = (uint32_t)(bytes / sizeof(float));
        if (c == 0) w->frames = frames; else if (frames < w->frames) w->frames = frames;
        const float *src = (const float *)JSObjectGetTypedArrayBytesPtr(ctx, ta, NULL);
        w->data[c] = malloc(bytes ? bytes : 4);
        if (src && bytes) memcpy(w->data[c], src, bytes);
    }
    w->channels = n;
    if (w->frames == 0 || (uint64_t)w->frames * n > 64u * 1024 * 1024) { JSEngineFreeMediaWrite(w); *exception = jse_make_error(ctx, "media.write(): empty, or more than 64M samples"); return JSValueMakeUndefined(ctx); }
    JSEMediaWrite *head = atomic_load(&e->mediaWrites);
    do { w->next = head; } while (!atomic_compare_exchange_weak(&e->mediaWrites, &head, w));
    return JSValueMakeUndefined(ctx);
}

static void jse_free_media_bytes(void *bytes, void *context) { (void)context; free(bytes); }

// Deliveries waiting since the last block: wrap each channel as a Float32Array that
// owns its bytes and hand the file to the runtime. Render thread, context usable.
static void jse_drain_media(JSEngine *e) {
    JSEMediaDelivery *d = atomic_exchange(&e->mediaDeliveries, NULL);
    while (d) {
        JSEMediaDelivery *next = d->next;
        if (e->fnDeliverMedia) {
            JSContextRef ctx = e->ctx;
            JSValueRef chans[JSE_MEDIA_MAX_CHANNELS];
            for (uint32_t c = 0; c < d->channels; c++) {
                chans[c] = JSObjectMakeTypedArrayWithBytesNoCopy(ctx, kJSTypedArrayTypeFloat32Array, d->data[c],
                                                                 (size_t)d->frames * sizeof(float), jse_free_media_bytes, NULL, NULL);
                d->data[c] = NULL;   // JSC owns it now
            }
            JSStringRef nameS = JSStringCreateWithUTF8CString(d->name), errS = JSStringCreateWithUTF8CString(d->error);
            JSValueRef args[5] = { JSValueMakeString(ctx, nameS), JSObjectMakeArray(ctx, d->channels, d->channels ? chans : NULL, NULL),
                                   JSValueMakeNumber(ctx, d->sampleRate), JSValueMakeNumber(ctx, d->frames), JSValueMakeString(ctx, errS) };
            JSStringRelease(nameS); JSStringRelease(errS);
            JSValueRef exc = NULL;
            JSObjectCallAsFunction(ctx, e->fnDeliverMedia, e->rt, 5, args, &exc);
            if (exc) jse_report(e, "media", exc, NULL, JSE_LIMIT_BLOCK);
        }
        for (uint32_t c = 0; c < JSE_MEDIA_MAX_CHANNELS; c++) free(d->data[c]);
        free(d);
        d = next;
    }
    char *files = atomic_exchange(&e->pendingMediaFiles, NULL);
    if (files) {
        free(e->mediaFilesJSON); e->mediaFilesJSON = files;
        if (e->fnSetMediaFiles) {
            JSStringRef s = JSStringCreateWithUTF8CString(files);
            JSValueRef arg = JSValueMakeString(e->ctx, s); JSStringRelease(s);
            JSValueRef exc = NULL;
            JSObjectCallAsFunction(e->ctx, e->fnSetMediaFiles, e->rt, 1, &arg, &exc);
            if (exc) jse_report(e, "media", exc, NULL, JSE_LIMIT_BLOCK);
        }
    }
}

// Creates the context, installs globals and the zero-copy buffer views, and
// evaluates the runtime. Render thread (or non-realtime with render stopped).
static bool jse_create_context(JSEngine *e) {
    jse_teardown_context(e);
    if (!e->allocated) return false;

    e->ctx = JSGlobalContextCreate(NULL);
    JSContextRef ctx = e->ctx;
    jse_set_limit(e, JSE_LIMIT_COMPILE);

    // Globals available to the runtime and to user code.
    jse_set_global(ctx, "sampleRate", JSValueMakeNumber(ctx, e->sampleRate));
    jse_set_global(ctx, "maxFrames",  JSValueMakeNumber(ctx, e->maxFrames));
    jse_set_global(ctx, "numInputs",  JSValueMakeNumber(ctx, e->inChans));
    jse_set_global(ctx, "numOutputs", JSValueMakeNumber(ctx, e->outChans));
    jse_set_global(ctx, "log", JSObjectMake(ctx, e->logClass, e));
    jse_set_global(ctx, "__declareParam", JSObjectMake(ctx, e->declareParamClass, e));
    jse_set_global(ctx, "__mediaRequest", JSObjectMake(ctx, e->mediaRequestClass, e));
    jse_set_global(ctx, "__mediaWrite", JSObjectMake(ctx, e->mediaWriteClass, e));

    // Zero-copy views over the engine's stable buffers. Created once per
    // context; never again on the audio path.
    JSValueRef inVals[JSE_MAX_CHANNELS];
    JSValueRef outVals[JSE_MAX_CHANNELS];
    for (uint32_t ch = 0; ch < e->inChans; ch++) {
        inVals[ch] = JSObjectMakeTypedArrayWithBytesNoCopy(
            ctx, kJSTypedArrayTypeFloat32Array,
            e->inBuf[ch], e->maxFrames * sizeof(float),
            NULL /* deallocator: engine owns the bytes */, NULL, NULL);
    }
    for (uint32_t ch = 0; ch < e->outChans; ch++) {
        outVals[ch] = JSObjectMakeTypedArrayWithBytesNoCopy(
            ctx, kJSTypedArrayTypeFloat32Array,
            e->outBuf[ch], e->maxFrames * sizeof(float),
            NULL, NULL, NULL);
    }
    e->jsInputs  = JSObjectMakeArray(ctx, e->inChans,  e->inChans  ? inVals  : NULL, NULL);
    e->jsOutputs = JSObjectMakeArray(ctx, e->outChans, e->outChans ? outVals : NULL, NULL);
    e->jsMidi    = JSObjectMakeTypedArrayWithBytesNoCopy(
        ctx, kJSTypedArrayTypeUint8Array, e->midiBuf, e->midiCap, NULL, NULL, NULL);
    e->jsParams  = JSObjectMakeTypedArrayWithBytesNoCopy(
        ctx, kJSTypedArrayTypeFloat32Array, (void *)e->paramValues, sizeof(e->paramValues),
        NULL, NULL, NULL);
    JSValueProtect(ctx, e->jsInputs);
    JSValueProtect(ctx, e->jsOutputs);
    JSValueProtect(ctx, e->jsMidi);
    JSValueProtect(ctx, e->jsParams);
    jse_set_global(ctx, "__params", e->jsParams);
    for (uint32_t i = 0; i < JSE_MAX_PROBES; i++) atomic_store_explicit(&e->probeValues[i], 0.0f, memory_order_relaxed);
    e->jsProbes = JSObjectMakeTypedArrayWithBytesNoCopy(
        ctx, kJSTypedArrayTypeFloat32Array, (void *)e->probeValues, sizeof(e->probeValues),
        NULL, NULL, NULL);
    JSValueProtect(ctx, e->jsProbes);
    jse_set_global(ctx, "__probes", e->jsProbes);

    // The runtime: `state`, `__rt`, param(), and the DSP library.
    JSValueRef exc = NULL;
    if (!jse_eval(ctx, e->runtimeSource ? e->runtimeSource : kFallbackRuntime, "runtime.js", NULL, &exc)) {
        jse_report(e, "runtime", exc, NULL, JSE_LIMIT_COMPILE);
        return false;
    }
    JSObjectRef rt = jse_as_object(ctx, jse_get_prop(ctx, JSContextGetGlobalObject(ctx), "__rt"));
    if (!rt) {
        jse_status_set(e, true, "runtime error: runtime.js did not define __rt");
        return false;
    }
    e->rt = rt;
    JSValueProtect(ctx, e->rt);
    e->fnHostReset = jse_as_function(ctx, jse_get_prop(ctx, rt, "onHostReset"));
    if (e->fnHostReset) JSValueProtect(ctx, e->fnHostReset);
    e->fnDeliverMedia = jse_as_function(ctx, jse_get_prop(ctx, rt, "deliverMedia"));
    if (e->fnDeliverMedia) JSValueProtect(ctx, e->fnDeliverMedia);
    e->fnSetMediaFiles = jse_as_function(ctx, jse_get_prop(ctx, rt, "setMediaFiles"));
    if (e->fnSetMediaFiles) JSValueProtect(ctx, e->fnSetMediaFiles);
    if (e->fnSetMediaFiles && e->mediaFilesJSON) {   // a new context starts with the current listing
        JSStringRef s = JSStringCreateWithUTF8CString(e->mediaFilesJSON);
        JSValueRef arg = JSValueMakeString(ctx, s); JSStringRelease(s);
        JSObjectCallAsFunction(ctx, e->fnSetMediaFiles, rt, 1, &arg, NULL);
    }

    e->ctxUsable = true;

    // The library (library/<name>.js): the user's shared code, evaluated
    // after the runtime. An error here goes to the library's own status
    // channel and does not stop the patch from compiling (it may not depend
    // on the library).
    if (e->librarySource && e->librarySource[0]) {
        exc = NULL;
        if (!jse_eval(ctx, e->librarySource, e->libraryName ? e->libraryName : "library.js", NULL, &exc)) {
            jse_report_to(e, true, "library", exc, " \xE2\x80\x94 the patch runs without it", JSE_LIMIT_COMPILE);
            return true;
        }
    }
    jse_library_status_clear(e);
    return true;
}

// Evaluates the current user source (wrapped) into the live context and
// swaps the hooks in. On any failure the previous hooks keep running.
// Render thread. Cost: one hiccup per save, by design.
static void jse_compile(JSEngine *e) {
    if (!e->ctx || !e->ctxUsable || !e->currentSource) return;
    JSContextRef ctx = e->ctx;

    size_t n = strlen(JSE_WRAP_PREFIX) + strlen(e->currentSource) + strlen(JSE_WRAP_SUFFIX) + 1;
    char *wrapped = malloc(n);
    if (!wrapped) return;
    strlcpy(wrapped, JSE_WRAP_PREFIX, n);
    strlcat(wrapped, e->currentSource, n);
    strlcat(wrapped, JSE_WRAP_SUFFIX, n);

    const char *keep = e->processValid ? " \xE2\x80\x94 previous version still running" : "";
    jse_set_limit(e, JSE_LIMIT_COMPILE);

    // Collect param() declarations during evaluation and init().
    memset(e->stagingDecls, 0, sizeof(e->stagingDecls));
    for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++)
        e->prevValues[i] = atomic_load_explicit(&e->paramValues[i], memory_order_relaxed);
    e->stagingValuesChanged = false;
    e->declsOpen = true;

    JSObjectRef newInit = NULL, newProcess = NULL, newReset = NULL;
    bool ok = false;

    JSValueRef result = NULL, exc = NULL;
    if (!jse_eval(ctx, wrapped, "dsp.js", &result, &exc)) {
        jse_report(e, "compile", exc, keep, JSE_LIMIT_COMPILE);
        goto done;
    }
    {
        JSObjectRef hooks = jse_as_object(ctx, result);
        if (!hooks) {
            jse_status_set(e, true, "compile error: runtime did not return hooks%s", keep);
            goto done;
        }
        newInit    = jse_as_function(ctx, jse_get_prop(ctx, hooks, "init"));
        newProcess = jse_as_function(ctx, jse_get_prop(ctx, hooks, "process"));
        newReset   = jse_as_function(ctx, jse_get_prop(ctx, hooks, "reset"));
        if (!newProcess) {
            jse_status_set(e, true, "compile error: no process(inputs, outputs) or processBlock(...) defined%s", keep);
            goto done;
        }
    }
    if (newInit) {
        JSValueRef args[2] = {
            JSValueMakeNumber(ctx, e->sampleRate),
            JSValueMakeNumber(ctx, e->maxFrames),
        };
        exc = NULL;
        JSObjectCallAsFunction(ctx, newInit, NULL, 2, args, &exc);
        if (exc) {
            jse_report(e, "init()", exc, keep, JSE_LIMIT_COMPILE);
            goto done;
        }
    }
    ok = true;

done:
    free(wrapped);
    e->declsOpen = false;
    jse_set_limit(e, JSE_LIMIT_BLOCK);    // from here on, process() blocks
    if (!ok) return;

    // Commit: swap the protected hooks, then apply/publish the declarations.
    jse_unprotect(e, &e->fnInit);
    jse_unprotect(e, &e->fnProcess);
    jse_unprotect(e, &e->fnReset);
    e->fnInit = newInit;       if (newInit)  JSValueProtect(ctx, newInit);
    e->fnProcess = newProcess; JSValueProtect(ctx, newProcess);
    e->fnReset = newReset;     if (newReset) JSValueProtect(ctx, newReset);
    e->processValid = true;
    e->ctxCompiles++;
    jse_commit_param_decls(e);

    // Collect the previous version's garbage now, inside the accepted hiccup,
    // rather than at a random later block.
    JSGarbageCollect(ctx);

    uint32_t nParams = 0;
    for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++) if (e->stagingDecls[i].used) nParams++;
    // The page shows "Running" and keeps this as the tooltip.
    jse_status_set(e, false,
                   "compiled OK \xE2\x80\x94 %s, %u param%s, %.0f Hz, %u in / %u out, blocks up to %u frames%s",
                   e->ctxCompiles == 1 ? "fresh state" : "state kept",
                   nParams, nParams == 1 ? "" : "s",
                   e->sampleRate, e->inChans, e->outChans, e->maxFrames,
                   JSEngineWatchdogAvailable() ? "" : " \xE2\x80\x94 no infinite-loop protection in this process");
}

#pragma mark - Public API

JSEngine *JSEngineCreate(void) {
    jse_configure_jsc();

    JSEngine *e = calloc(1, sizeof(JSEngine));
    e->statusLock = OS_UNFAIR_LOCK_INIT;
    atomic_init(&e->pending, NULL);
    atomic_init(&e->pendingLibrary, NULL);
    atomic_init(&e->pendingReset, false);
    atomic_init(&e->pendingHostReset, false);
    for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++) atomic_init(&e->paramValues[i], 0.0f);

    JSClassDefinition def = kJSClassDefinitionEmpty;
    def.className = "NativeLog";
    def.callAsFunction = jse_log_callback;
    e->logClass = JSClassCreate(&def);

    JSClassDefinition pdef = kJSClassDefinitionEmpty;
    pdef.className = "NativeDeclareParam";
    pdef.callAsFunction = jse_declare_param_callback;
    e->declareParamClass = JSClassCreate(&pdef);

    JSClassDefinition mdef = kJSClassDefinitionEmpty;
    mdef.className = "NativeMediaRequest";
    mdef.callAsFunction = jse_media_request_callback;
    e->mediaRequestClass = JSClassCreate(&mdef);
    JSClassDefinition wdef = kJSClassDefinitionEmpty;
    wdef.className = "NativeMediaWrite";
    wdef.callAsFunction = jse_media_write_callback;
    e->mediaWriteClass = JSClassCreate(&wdef);
    atomic_init(&e->mediaDeliveries, NULL);
    atomic_init(&e->pendingMediaFiles, NULL);
    atomic_init(&e->mediaWrites, NULL);

    jse_status_set(e, false, "Waiting for first render\xE2\x80\xA6");
    return e;
}

static void jse_free_pending(JSEPending *p) {
    if (!p) return;
    free(p->source);
    free(p->decls);
    free(p);
}

static void jse_free_library_pending(JSELibraryPending *p) {
    if (!p) return;
    free(p->source);
    free(p->name);
    free(p);
}

void JSEngineDestroy(JSEngine *e) {
    if (!e) return;
    JSEngineDeallocate(e);
    jse_free_pending(atomic_exchange(&e->pending, NULL));
    jse_free_library_pending(atomic_exchange(&e->pendingLibrary, NULL));
    free(e->currentSource);
    free(e->runtimeSource);
    free(e->librarySource);
    free(e->libraryName);
    if (e->logClass) JSClassRelease(e->logClass);
    if (e->declareParamClass) JSClassRelease(e->declareParamClass);
    if (e->mediaRequestClass) JSClassRelease(e->mediaRequestClass);
    if (e->mediaWriteClass) JSClassRelease(e->mediaWriteClass);
    JSEMediaDelivery *d = atomic_exchange(&e->mediaDeliveries, NULL);
    while (d) { JSEMediaDelivery *n = d->next; for (uint32_t c = 0; c < JSE_MEDIA_MAX_CHANNELS; c++) free(d->data[c]); free(d); d = n; }
    JSEMediaWrite *w = atomic_exchange(&e->mediaWrites, NULL);
    while (w) { JSEMediaWrite *n = w->next; JSEngineFreeMediaWrite(w); w = n; }
    free(atomic_exchange(&e->pendingMediaFiles, NULL));
    free(e->mediaFilesJSON);
    free(e);
}

void JSEngineSetRuntimeSource(JSEngine *e, const char *utf8Runtime) {
    free(e->runtimeSource);
    e->runtimeSource = utf8Runtime ? strdup(utf8Runtime) : NULL;
}

void JSEngineSetLibrarySource(JSEngine *e, const char *utf8Source, const char *utf8Name) {
    JSELibraryPending *p = calloc(1, sizeof(JSELibraryPending));
    p->source = strdup(utf8Source ? utf8Source : "");
    p->name = strdup(utf8Name && utf8Name[0] ? utf8Name : "library.js");
    jse_free_library_pending(atomic_exchange(&e->pendingLibrary, p));
}

void JSEngineSetPendingSourceWithDecls(JSEngine *e, const char *utf8Source,
                                       const JSEParamDecl *decls) {
    JSEPending *p = calloc(1, sizeof(JSEPending));
    p->source = strdup(utf8Source ? utf8Source : "");
    if (decls) {
        p->decls = malloc(sizeof(JSEParamDecl) * JSE_MAX_PARAMS);
        memcpy(p->decls, decls, sizeof(JSEParamDecl) * JSE_MAX_PARAMS);
    }
    jse_free_pending(atomic_exchange(&e->pending, p));
}

void JSEngineSetPendingSource(JSEngine *e, const char *utf8Source) {
    JSEngineSetPendingSourceWithDecls(e, utf8Source, NULL);
}

void JSEngineSetPendingSourceResettingParams(JSEngine *e, const char *utf8Source) {
    JSEParamDecl none[JSE_MAX_PARAMS];
    memset(none, 0, sizeof(none));            // no previous names → all defaults
    JSEngineSetPendingSourceWithDecls(e, utf8Source, none);
}

void JSEngineRequestReset(JSEngine *e) {
    atomic_store(&e->pendingReset, true);
}

void JSEngineRequestHostReset(JSEngine *e) {
    atomic_store(&e->pendingHostReset, true);
}

void JSEngineAllocate(JSEngine *e, double sampleRate, uint32_t maxFrames,
                      uint32_t inChannels, uint32_t outChannels) {
    // Tear down the context BEFORE freeing buffers: live typed arrays view them.
    jse_teardown_context(e);
    for (uint32_t ch = 0; ch < JSE_MAX_CHANNELS; ch++) {
        free(e->inBuf[ch]);  e->inBuf[ch] = NULL;
        free(e->outBuf[ch]); e->outBuf[ch] = NULL;
    }
    free(e->midiBuf); e->midiBuf = NULL;

    if (maxFrames == 0) maxFrames = 1;
    if (inChannels  > JSE_MAX_CHANNELS) inChannels  = JSE_MAX_CHANNELS;
    if (outChannels > JSE_MAX_CHANNELS) outChannels = JSE_MAX_CHANNELS;

    e->sampleRate = sampleRate;
    e->maxFrames  = maxFrames;
    e->inChans    = inChannels;
    e->outChans   = outChannels;

    for (uint32_t ch = 0; ch < inChannels; ch++)
        e->inBuf[ch] = calloc(maxFrames, sizeof(float));
    for (uint32_t ch = 0; ch < outChannels; ch++)
        e->outBuf[ch] = calloc(maxFrames, sizeof(float));

    e->midiCap = JSE_MIDI_MAX_EVENTS * JSE_MIDI_RECORD_SIZE;
    e->midiBuf = calloc(1, e->midiCap);
    e->midiCount = 0;

    e->allocated = true;
    e->needsRebuild = true;   // context is created lazily at the next render
}

void JSEngineDeallocate(JSEngine *e) {
    jse_teardown_context(e);
    for (uint32_t ch = 0; ch < JSE_MAX_CHANNELS; ch++) {
        free(e->inBuf[ch]);  e->inBuf[ch] = NULL;
        free(e->outBuf[ch]); e->outBuf[ch] = NULL;
    }
    free(e->midiBuf); e->midiBuf = NULL;
    e->allocated = false;
}

float *JSEngineInputChannel(JSEngine *e, uint32_t channel) {
    return (channel < e->inChans) ? e->inBuf[channel] : NULL;
}

float *JSEngineOutputChannel(JSEngine *e, uint32_t channel) {
    return (channel < e->outChans) ? e->outBuf[channel] : NULL;
}

void JSEngineZeroInputs(JSEngine *e, uint32_t frames) {
    if (frames > e->maxFrames) frames = e->maxFrames;
    for (uint32_t ch = 0; ch < e->inChans; ch++)
        memset(e->inBuf[ch], 0, frames * sizeof(float));
}

void JSEngineZeroOutputs(JSEngine *e, uint32_t frames) {
    if (frames > e->maxFrames) frames = e->maxFrames;
    for (uint32_t ch = 0; ch < e->outChans; ch++)
        memset(e->outBuf[ch], 0, frames * sizeof(float));
}

void JSEngineClearMIDI(JSEngine *e) {
    e->midiCount = 0;
}

// One producer (the main thread), one consumer (the render thread): a plain ring with
// acquire/release indices, no lock, no allocation.
void JSEngineQueueMIDI(JSEngine *e, const uint8_t *data, uint32_t length) {
    if (length == 0 || length > 3) return;
    uint32_t head = atomic_load_explicit(&e->midiQueueHead, memory_order_relaxed);
    uint32_t tail = atomic_load_explicit(&e->midiQueueTail, memory_order_acquire);
    if (head - tail >= JSE_MIDI_QUEUE) return;   // full: dropped
    uint8_t *r = e->midiQueue[head % JSE_MIDI_QUEUE];
    r[0] = (uint8_t)length; r[1] = data[0]; r[2] = length > 1 ? data[1] : 0; r[3] = length > 2 ? data[2] : 0;
    atomic_store_explicit(&e->midiQueueHead, head + 1, memory_order_release);
}

void JSEngineDrainQueuedMIDI(JSEngine *e) {
    uint32_t tail = atomic_load_explicit(&e->midiQueueTail, memory_order_relaxed);
    uint32_t head = atomic_load_explicit(&e->midiQueueHead, memory_order_acquire);
    while (tail != head) {
        const uint8_t *r = e->midiQueue[tail % JSE_MIDI_QUEUE];
        JSEnginePushMIDI(e, 0, r + 1, r[0]);
        tail++;
    }
    atomic_store_explicit(&e->midiQueueTail, tail, memory_order_release);
}

void JSEnginePushMIDI(JSEngine *e, uint32_t frameOffset,
                      const uint8_t *data, uint32_t length) {
    if (!e->midiBuf || length == 0 || length > 3) return; // sysex: not yet
    uint32_t idx = e->midiCount;
    if ((idx + 1) * JSE_MIDI_RECORD_SIZE > e->midiCap) return;
    uint8_t *r = e->midiBuf + idx * JSE_MIDI_RECORD_SIZE;
    r[0] = (uint8_t)(frameOffset & 0xFF);
    r[1] = (uint8_t)((frameOffset >> 8) & 0xFF);
    r[2] = (uint8_t)length;
    r[3] = data[0];
    r[4] = length > 1 ? data[1] : 0;
    r[5] = length > 2 ? data[2] : 0;
    r[6] = 0;
    r[7] = 0;
    e->midiCount++;
}

// Parse-only check of a new library in the live context (nothing runs).
// Reports on the library channel when it fails.
static bool jse_check_syntax(JSEngine *e, const char *source, const char *urlName) {
    JSStringRef script = JSStringCreateWithUTF8CString(source);
    JSStringRef url = JSStringCreateWithUTF8CString(urlName);
    JSValueRef exc = NULL;
    bool ok = JSCheckScriptSyntax(e->ctx, script, url, 1, &exc);
    JSStringRelease(script);
    JSStringRelease(url);
    if (!ok) jse_report_to(e, true, "library", exc, " \xE2\x80\x94 the previous library is still running", JSE_LIMIT_COMPILE);
    return ok;
}

bool JSEngineProcess(JSEngine *e, uint32_t frames) {
    if (!e->allocated) return false;

    // ⇧⌘S: start from scratch (JS state only; parameter values are the host's).
    if (atomic_exchange(&e->pendingReset, false)) {
        jse_teardown_context(e);
        e->needsRebuild = true;
    }
    // A new library: it defines globals, so the context restarts. One that
    // doesn't even parse is refused and the previous library keeps running
    // (a typo mid-edit shouldn't cost the user their state).
    JSELibraryPending *lp = atomic_exchange(&e->pendingLibrary, NULL);
    if (lp) {
        bool same = (e->librarySource ? strcmp(lp->source, e->librarySource) == 0 : lp->source[0] == '\0');
        if (same) {
            free(e->libraryName); e->libraryName = lp->name; lp->name = NULL;   // keep the newer name for errors
            JSEngineRepublishStatus(e);   // the sender is waiting for an answer
        } else if (lp->source[0] && e->ctx && e->ctxUsable && !jse_check_syntax(e, lp->source, lp->name)) {
            // reported; nothing changes
        } else {
            free(e->librarySource); e->librarySource = lp->source; lp->source = NULL;
            free(e->libraryName);   e->libraryName = lp->name;     lp->name = NULL;
            jse_teardown_context(e);
            e->needsRebuild = true;
        }
        jse_free_library_pending(lp);
    }
    // Pick up a hot-swapped source, if any.
    JSEPending *p = atomic_exchange(&e->pending, NULL);
    if (p) {
        free(e->currentSource);
        e->currentSource = p->source;
        p->source = NULL;
        if (p->decls) {
            for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++)
                strlcpy(e->prevNames[i], p->decls[i].used ? p->decls[i].name : "", sizeof(e->prevNames[i]));
        }
        jse_free_pending(p);
        e->needsRebuild = true;
    }
    // Lazily (re)create the context. If the runtime itself fails we keep the
    // dead context around (ctxUsable == false) so we don't retry every block;
    // the next save or reset tries again.
    if (!e->ctx) {
        if (!jse_create_context(e)) return false;
    }
    if (e->needsRebuild) {
        e->needsRebuild = false;
        jse_compile(e);   // one-time hiccup per save, accepted
    }
    // Files the host decoded for media(), and the media/ listing.
    if (e->ctxUsable) jse_drain_media(e);
    // Host reset (transport stop): tails off, code and state kept.
    if (atomic_exchange(&e->pendingHostReset, false) && e->fnHostReset && e->ctxUsable) {
        JSValueRef exc = NULL;
        JSObjectCallAsFunction(e->ctx, e->fnHostReset, e->rt, 0, NULL, &exc);
        if (exc) jse_report(e, "reset()", exc, NULL, JSE_LIMIT_BLOCK);
    }
    if (!e->processValid || !e->fnProcess) return false;

    JSContextRef ctx = e->ctx;
    JSValueRef args[5] = {
        e->jsInputs,
        e->jsOutputs,
        JSValueMakeNumber(ctx, frames),
        e->jsMidi,
        JSValueMakeNumber(ctx, e->midiCount),
    };
    struct timespec t0, t1;
    clock_gettime(CLOCK_MONOTONIC_RAW, &t0);
    JSValueRef exc = NULL;
    JSObjectCallAsFunction(ctx, e->fnProcess, NULL, 5, args, &exc);
    clock_gettime(CLOCK_MONOTONIC_RAW, &t1);
    if (exc) {
        jse_report(e, "process()", exc, " \xE2\x80\x94 muted until the next save", JSE_LIMIT_BLOCK);
        e->processValid = false; // stop throwing every block; silence until next save
        return false;
    }

    // DSP load: time spent vs. the block's duration.
    if (frames > 0 && e->sampleRate > 0) {
        double spent = (double)(t1.tv_sec - t0.tv_sec) + (double)(t1.tv_nsec - t0.tv_nsec) * 1e-9;
        float load = (float)(spent / ((double)frames / e->sampleRate));
        float recent = atomic_load_explicit(&e->loadRecent, memory_order_relaxed);
        recent += (load - recent) * 0.1f;
        atomic_store_explicit(&e->loadRecent, recent, memory_order_relaxed);
        float peak = atomic_load_explicit(&e->loadPeak, memory_order_relaxed);
        peak = load > peak ? load : peak * 0.995f;
        atomic_store_explicit(&e->loadPeak, peak, memory_order_relaxed);
    }
    return true;
}

void JSEngineGetLoad(JSEngine *e, float *recent, float *peak) {
    if (recent) *recent = atomic_load_explicit(&e->loadRecent, memory_order_relaxed);
    if (peak) *peak = atomic_load_explicit(&e->loadPeak, memory_order_relaxed);
}

#pragma mark - Media

uint32_t JSEngineCopyMediaRequests(JSEngine *e, char out[][JSE_MEDIA_NAME_MAX], uint32_t cap) {
    os_unfair_lock_lock(&e->statusLock);
    uint32_t n = e->mediaRequestCount < cap ? e->mediaRequestCount : cap;
    for (uint32_t i = 0; i < n; i++) strlcpy(out[i], e->mediaRequests[i], JSE_MEDIA_NAME_MAX);
    e->mediaRequestCount = 0;
    os_unfair_lock_unlock(&e->statusLock);
    return n;
}

void JSEngineDeliverMedia(JSEngine *e, const char *name, uint32_t channels, uint32_t frames,
                          double sampleRate, const float *const *data, const char *error) {
    if (channels > JSE_MEDIA_MAX_CHANNELS) channels = JSE_MEDIA_MAX_CHANNELS;
    JSEMediaDelivery *d = calloc(1, sizeof(JSEMediaDelivery));
    strlcpy(d->name, name ? name : "", sizeof(d->name));
    strlcpy(d->error, error ? error : "", sizeof(d->error));
    d->sampleRate = sampleRate; d->frames = frames; d->channels = error && error[0] ? 0 : channels;
    for (uint32_t c = 0; c < d->channels; c++) {
        size_t bytes = (size_t)frames * sizeof(float);
        d->data[c] = malloc(bytes ? bytes : 4);
        if (data && data[c] && bytes) memcpy(d->data[c], data[c], bytes); else if (bytes) memset(d->data[c], 0, bytes);
    }
    JSEMediaDelivery *head = atomic_load(&e->mediaDeliveries);
    do { d->next = head; } while (!atomic_compare_exchange_weak(&e->mediaDeliveries, &head, d));
}

void JSEngineSetMediaFiles(JSEngine *e, const char *json) {
    free(atomic_exchange(&e->pendingMediaFiles, strdup(json ? json : "[]")));
}

JSEMediaWrite *JSEngineTakeMediaWrites(JSEngine *e) {
    return atomic_exchange(&e->mediaWrites, NULL);
}

void JSEngineFreeMediaWrite(JSEMediaWrite *w) {
    if (!w) return;
    for (uint32_t c = 0; c < JSE_MEDIA_MAX_CHANNELS; c++) free(w->data[c]);
    free(w);
}
