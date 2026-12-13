//
//  uprender — headless renderer for Universal Plug-In DSP code.
//
//  Links Extension/Sources/JSEngine.c directly (no Audio Unit, no host) and
//  drives it the way UPAudioUnit's render block does: fill inputs, pack MIDI,
//  zero outputs, JSEngineProcess, measure. Used by tests/run.sh.
//
//  uprender file.js [--sr 48000] [--frames 512] [--blocks 200] [--in 2] [--out 2]
//                   [--runtime path/to/runtime.js]   (default Extension/Resources/runtime.js)
//                   [--library path/to/library.js]    (default Extension/Resources/default-library/library.js;
//                                                     "none" = no library)
//                   [--swap-library-at <block>:<file.js>]  change it mid-run (context restarts;
//                                                     a library that doesn't parse is refused)
//                   [--input silence|sine[:freq[:amp]]|impulse|noise]
//                   [--midi <sample>:<hexbytes>]...      e.g. --midi 0:903C64
//                   [--swap-at <block>:<file2.js>]...    hot-swap source at a block (a re-save)
//                   [--switch-at <block>:<file2.js>]...  switch patch at a block (fresh state, params → defaults)
//                   [--reset-at <block>]...              ⇧⌘S at a block
//                   [--host-reset-at <block>]...         AUAudioUnit reset at a block
//                   [--param-at <block>:<index>=<value>]... set a parameter (as the host would)
//                   [--print-decls]                      list declared params after the run
//                   [--expect-decl <index>:<name>:<min>:<max>:<default>]...
//                   [--expect-value <index>:<min>:<max>]...   final parameter value
//                   [--expect-probe <index>:<min>:<max>]...   final probe value
//                   [--wav out.wav] [--expect-rms <ch>:<min>:<max>]... [--quiet]
//                   [--fingerprint <dir>]                 print a library folder's fingerprint and exit
//                   [--media <dir>]                       media(name) reads <dir>/<name> (WAV, float or
//                                                     16-bit PCM) and media.write() writes there;
//                                                     media.files lists the directory
//
//  Exit codes: 0 ok, 1 engine error (compile/init/process exception), 2 an
//  --expect-rms check failed, 3 bad arguments / file not found.
//
//  Note: JavaScriptCore JITs only in a process with the allow-jit entitlement;
//  tests/run.sh ad-hoc signs this binary with one so it runs at the plug-in's
//  speed (measured: same loop 15 ms vs 95 ms interpreted). Still a functional
//  harness rather than a benchmark of the sandboxed extension.
//

#include "UPFingerprint.h"
#include "JSEngine.h"
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#include <locale.h>
#include <windows.h>
#include <shellapi.h>
#endif

#define MAX_MIDI 4096
#define MAX_SWAPS 16
#define MAX_EXPECT 16

typedef struct { uint64_t sample; uint8_t bytes[3]; uint32_t len; } MidiEv;
typedef struct { uint32_t block; char *source; int isSwitch; } Swap;
typedef struct { uint32_t ch; double min, max; } Expect;
typedef struct { uint32_t block, index; float value; } ParamSet;
typedef struct { uint32_t index; char name[JSE_PARAM_NAME_MAX]; float min, max, def; } ExpectDecl;
typedef struct { uint32_t index; float min, max; } ExpectValue;

static char *read_file(const char *path) {
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    char *buf = malloc((size_t)n + 1);
    if (fread(buf, 1, (size_t)n, f) != (size_t)n) { free(buf); fclose(f); return NULL; }
    buf[n] = '\0';
    fclose(f);
    return buf;
}

static int hexval(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static int parse_midi(const char *arg, MidiEv *ev) {
    // <sample>:<hexbytes>
    const char *colon = strchr(arg, ':');
    if (!colon) return 0;
    ev->sample = strtoull(arg, NULL, 10);
    const char *hex = colon + 1;
    size_t n = strlen(hex);
    if (n == 0 || n % 2 || n / 2 > 3) return 0;
    ev->len = (uint32_t)(n / 2);
    for (uint32_t i = 0; i < ev->len; i++) {
        int hi = hexval(hex[2 * i]), lo = hexval(hex[2 * i + 1]);
        if (hi < 0 || lo < 0) return 0;
        ev->bytes[i] = (uint8_t)(hi * 16 + lo);
    }
    return 1;
}

static uint32_t rng_state = 0x12345678u;
static float frand(void) {  // xorshift32 → [-1, 1)
    rng_state ^= rng_state << 13; rng_state ^= rng_state >> 17; rng_state ^= rng_state << 5;
    return (float)((double)rng_state / 2147483648.0) - 1.0f;
}

static void write_u32(FILE *f, uint32_t v) { fwrite(&v, 4, 1, f); }
static void write_u16(FILE *f, uint16_t v) { fwrite(&v, 2, 1, f); }

static int write_wav(const char *path, const float *interleaved, uint32_t frames,
                     uint32_t channels, uint32_t sr) {
    FILE *f = fopen(path, "wb");
    if (!f) return 0;
    uint32_t dataBytes = frames * channels * 4;
    fwrite("RIFF", 1, 4, f); write_u32(f, 36 + dataBytes); fwrite("WAVE", 1, 4, f);
    fwrite("fmt ", 1, 4, f); write_u32(f, 16);
    write_u16(f, 3 /* IEEE float */); write_u16(f, (uint16_t)channels);
    write_u32(f, sr); write_u32(f, sr * channels * 4);
    write_u16(f, (uint16_t)(channels * 4)); write_u16(f, 32);
    fwrite("data", 1, 4, f); write_u32(f, dataBytes);
    fwrite(interleaved, 4, (size_t)frames * channels, f);
    fclose(f);
    return 1;
}

// ── media/: the host's part, as UPAudioUnit does it at 10 Hz ──
#include <dirent.h>
static int read_wav(const char *path, float **chans, uint32_t *channels, uint32_t *frames, double *sr) {
    FILE *f = fopen(path, "rb"); if (!f) return 0;
    char id[4]; uint32_t sz; uint16_t fmt = 0, nch = 0, bits = 0; uint32_t rate = 0; int ok = 0;
    if (fread(id, 1, 4, f) != 4 || memcmp(id, "RIFF", 4) || fread(&sz, 4, 1, f) != 1 || fread(id, 1, 4, f) != 4 || memcmp(id, "WAVE", 4)) { fclose(f); return 0; }
    while (fread(id, 1, 4, f) == 4 && fread(&sz, 4, 1, f) == 1) {
        if (!memcmp(id, "fmt ", 4)) {
            long at = ftell(f);
            fread(&fmt, 2, 1, f); fread(&nch, 2, 1, f); fread(&rate, 4, 1, f); fseek(f, 6, SEEK_CUR); fread(&bits, 2, 1, f);
            fseek(f, at + sz + (sz & 1), SEEK_SET);
        } else if (!memcmp(id, "data", 4)) {
            if (!nch || nch > JSE_MEDIA_MAX_CHANNELS) break;
            uint32_t bps = bits / 8, n = sz / (bps * nch);
            for (uint32_t c = 0; c < nch; c++) chans[c] = calloc(n ? n : 1, sizeof(float));
            for (uint32_t i = 0; i < n; i++) for (uint32_t c = 0; c < nch; c++) {
                if (fmt == 3 && bits == 32) { float v; fread(&v, 4, 1, f); chans[c][i] = v; }
                else if (fmt == 1 && bits == 16) { int16_t v; fread(&v, 2, 1, f); chans[c][i] = v / 32768.0f; }
                else { fseek(f, bps, SEEK_CUR); }
            }
            *channels = nch; *frames = n; *sr = rate; ok = 1; break;
        } else fseek(f, sz + (sz & 1), SEEK_CUR);
    }
    fclose(f);
    return ok;
}
static void media_set_files(JSEngine *e, const char *dir) {
    char json[8192] = "["; size_t pos = 1;
    DIR *d = opendir(dir);
    if (d) {
        struct dirent *ent;
        while ((ent = readdir(d))) {
            if (ent->d_name[0] == '.') continue;
            int n = snprintf(json + pos, sizeof(json) - pos, "%s\"%s\"", pos > 1 ? "," : "", ent->d_name);
            if (n < 0 || pos + n >= sizeof(json) - 2) break;
            pos += n;
        }
        closedir(d);
    }
    json[pos++] = ']'; json[pos] = '\0';
    JSEngineSetMediaFiles(e, json);
}
static void media_service(JSEngine *e, const char *dir, int quiet) {
    char names[JSE_MEDIA_MAX_REQUESTS][JSE_MEDIA_NAME_MAX];
    uint32_t n = JSEngineCopyMediaRequests(e, names, JSE_MEDIA_MAX_REQUESTS);
    for (uint32_t i = 0; i < n; i++) {
        char path[1024]; snprintf(path, sizeof path, "%s/%s", dir, names[i]);
        float *chans[JSE_MEDIA_MAX_CHANNELS] = {0}; uint32_t channels = 0, frames = 0; double sr = 0;
        if (read_wav(path, chans, &channels, &frames, &sr)) {
            JSEngineDeliverMedia(e, names[i], channels, frames, sr, (const float *const *)chans, NULL);
            for (uint32_t c = 0; c < channels; c++) free(chans[c]);
            if (!quiet) fprintf(stderr, "[media] delivered %s (%u ch, %u frames)\n", names[i], channels, frames);
        } else {
            JSEngineDeliverMedia(e, names[i], 0, 0, 0, NULL, "no such file, or not a WAV uprender can read");
            if (!quiet) fprintf(stderr, "[media] %s: not found\n", names[i]);
        }
    }
    JSEMediaWrite *w = JSEngineTakeMediaWrites(e);
    while (w) {
        JSEMediaWrite *next = w->next;
        float *inter = malloc((size_t)w->frames * w->channels * sizeof(float));
        for (uint32_t i = 0; i < w->frames; i++) for (uint32_t c = 0; c < w->channels; c++) inter[i * w->channels + c] = w->data[c][i];
        char path[1024]; snprintf(path, sizeof path, "%s/%s", dir, w->name);
        if (write_wav(path, inter, w->frames, w->channels, (uint32_t)w->sampleRate)) { if (!quiet) fprintf(stderr, "[media] wrote %s (%u frames)\n", w->name, w->frames); }
        else fprintf(stderr, "[media] could not write %s\n", path);
        free(inter); JSEngineFreeMediaWrite(w);
        w = next;
    }
    media_set_files(e, dir);
}

static void usage(void) {
    fprintf(stderr,
        "usage: uprender file.js [--sr N] [--frames N] [--blocks N] [--in N] [--out N]\n"
        "                [--runtime runtime.js] [--library library.js] [--swap-library-at <block>:<file.js>]...\n"
        "                [--input silence|sine[:freq[:amp]]|impulse|noise]\n"
        "                [--midi <sample>:<hex>]... [--swap-at <block>:<file.js>]...\n"
        "                [--reset-at <block>]... [--host-reset-at <block>]...\n"
        "                [--wav out.wav] [--expect-rms <ch>:<min>:<max>]... [--quiet]\n"
        "                [--inject <block>:<hexbytes>]...   (MIDI queued the way the UI sends it)\n"
#ifdef _WIN32
        "                [--transport <block>:<playing 0|1>:<bpm>:<quarter notes>[:<loop start>:<loop end>]]...   (the DAW's, from that block on)\n"
#endif
        );
}

#ifdef _WIN32
// The arguments in UTF-8, as everywhere else (argv has them in the system's code page, which may
// not even have the letters), and fopen() told that paths are.
static char **utf8_args(int *argc) {
    setlocale(LC_CTYPE, ".UTF-8");
    wchar_t **wide = CommandLineToArgvW(GetCommandLineW(), argc);
    if (!wide) return NULL;
    char **args = calloc((size_t)*argc + 1, sizeof *args);
    for (int i = 0; args && i < *argc; i++) {
        int n = WideCharToMultiByte(CP_UTF8, 0, wide[i], -1, NULL, 0, NULL, NULL);
        if (!(args[i] = malloc((size_t)n + 1))) return NULL;
        WideCharToMultiByte(CP_UTF8, 0, wide[i], -1, args[i], n, NULL, NULL);
    }
    LocalFree(wide);
    return args;
}
#endif

int main(int argc, char **argv) {
#ifdef _WIN32
    argv = utf8_args(&argc);
    if (!argv) { fprintf(stderr, "cannot read the arguments\n"); return 3; }
#endif
    if (argc < 2) { usage(); return 3; }
    const char *path = NULL;
    double sr = 48000; uint32_t frames = 512, blocks = 200, inCh = 2, outCh = 2;
    const char *inputKind = "silence"; double inFreq = 440, inAmp = 0.5;
    MidiEv midi[MAX_MIDI]; uint32_t nMidi = 0;
#ifdef _WIN32
    typedef struct { uint32_t block; bool playing; double bpm, quarters, loopStart, loopEnd; } TransportAt;
    TransportAt transports[16]; uint32_t nTransports = 0;
    TransportAt now = {0};
#endif
    MidiEv inject[MAX_MIDI]; uint32_t nInject = 0;   // --inject <block>:<hex>: queued like UI MIDI
    Swap swaps[MAX_SWAPS]; uint32_t nSwaps = 0;
    uint32_t resets[MAX_SWAPS]; uint32_t nResets = 0;
    uint32_t hostResets[MAX_SWAPS]; uint32_t nHostResets = 0;
    Expect expects[MAX_EXPECT]; uint32_t nExpect = 0;
    ParamSet paramSets[MAX_EXPECT]; uint32_t nParamSets = 0;
    ExpectDecl expectDecls[MAX_EXPECT]; uint32_t nExpectDecls = 0;
    ExpectValue expectValues[MAX_EXPECT]; uint32_t nExpectValues = 0;
    ExpectValue expectProbes[MAX_EXPECT]; uint32_t nExpectProbes = 0;
    int printDecls = 0;
    const char *wavPath = NULL;
    const char *mediaDir = NULL; int quiet = 0;
    const char *runtimePath = "Extension/Resources/runtime.js"; int runtimeExplicit = 0;
    const char *libraryPath = "Extension/Resources/default-library/library.js"; int libraryExplicit = 0;
    Swap fwSwaps[MAX_SWAPS]; uint32_t nFwSwaps = 0;

    for (int i = 1; i < argc; i++) {
        const char *a = argv[i];
        #define NEXT() (i + 1 < argc ? argv[++i] : (usage(), exit(3), (char *)NULL))
        if (a[0] != '-') { path = a; }
        else if (!strcmp(a, "--fingerprint")) {
            char hex[65];
            const char *dir = NEXT();
            if (UPFingerprintFolder(dir, hex) != 0) { fprintf(stderr, "cannot fingerprint %s\n", dir); return 3; }
            printf("%s\n", hex);
            return 0;
        }
        else if (!strcmp(a, "--sr")) sr = atof(NEXT());
        else if (!strcmp(a, "--frames")) frames = (uint32_t)atoi(NEXT());
        else if (!strcmp(a, "--blocks")) blocks = (uint32_t)atoi(NEXT());
        else if (!strcmp(a, "--in")) inCh = (uint32_t)atoi(NEXT());
        else if (!strcmp(a, "--out")) outCh = (uint32_t)atoi(NEXT());
        else if (!strcmp(a, "--input")) {
            char *spec = NEXT();
            char *c1 = strchr(spec, ':');
            if (c1) { *c1 = '\0'; inFreq = atof(c1 + 1); char *c2 = strchr(c1 + 1, ':'); if (c2) inAmp = atof(c2 + 1); }
            inputKind = spec;
        }
        else if (!strcmp(a, "--midi")) {
            if (nMidi >= MAX_MIDI || !parse_midi(NEXT(), &midi[nMidi])) { fprintf(stderr, "bad --midi\n"); return 3; }
            nMidi++;
        }
#ifdef _WIN32
        else if (!strcmp(a, "--transport")) {
            TransportAt t = {0}; int playing = 0, n = 0, m = 0;
            const char *spec = NEXT();
            bool ok = nTransports < 16 && sscanf(spec, "%u:%d:%lf:%lf%n", &t.block, &playing, &t.bpm, &t.quarters, &n) == 4;
            if (ok && spec[n]) { ok = sscanf(spec + n, ":%lf:%lf%n", &t.loopStart, &t.loopEnd, &m) == 2; n += m; }
            if (!ok || spec[n] || (playing != 0 && playing != 1)) { fprintf(stderr, "bad --transport\n"); return 3; }
            t.playing = playing; transports[nTransports++] = t;
        }
#endif
        else if (!strcmp(a, "--inject")) {   // <block>:<hex>, the UI's path: JSEngineQueueMIDI, delivered at frame 0
            if (nInject >= MAX_MIDI || !parse_midi(NEXT(), &inject[nInject])) { fprintf(stderr, "bad --inject\n"); return 3; }
            nInject++;
        }
        else if (!strcmp(a, "--swap-at") || !strcmp(a, "--switch-at")) {
            int isSwitch = !strcmp(a, "--switch-at");
            char *spec = NEXT(); char *c = strchr(spec, ':');
            if (!c || nSwaps >= MAX_SWAPS) { fprintf(stderr, "bad %s\n", a); return 3; }
            *c = '\0';
            swaps[nSwaps].block = (uint32_t)atoi(spec);
            swaps[nSwaps].source = read_file(c + 1);
            swaps[nSwaps].isSwitch = isSwitch;
            if (!swaps[nSwaps].source) { fprintf(stderr, "cannot read %s\n", c + 1); return 3; }
            nSwaps++;
        }
        else if (!strcmp(a, "--reset-at")) {
            if (nResets >= MAX_SWAPS) { fprintf(stderr, "too many --reset-at\n"); return 3; }
            resets[nResets++] = (uint32_t)atoi(NEXT());
        }
        else if (!strcmp(a, "--host-reset-at")) {
            if (nHostResets >= MAX_SWAPS) { fprintf(stderr, "too many --host-reset-at\n"); return 3; }
            hostResets[nHostResets++] = (uint32_t)atoi(NEXT());
        }
        else if (!strcmp(a, "--param-at")) {
            ParamSet ps;
            if (sscanf(NEXT(), "%u:%u=%f", &ps.block, &ps.index, &ps.value) != 3 || nParamSets >= MAX_EXPECT) { fprintf(stderr, "bad --param-at\n"); return 3; }
            paramSets[nParamSets++] = ps;
        }
        else if (!strcmp(a, "--print-decls")) printDecls = 1;
        else if (!strcmp(a, "--expect-decl")) {
            ExpectDecl ed; char *spec = NEXT();
            // <index>:<name>:<min>:<max>:<default>  (name may not contain ':')
            char *c1 = strchr(spec, ':'); if (!c1) { fprintf(stderr, "bad --expect-decl\n"); return 3; }
            char *c2 = strchr(c1 + 1, ':'); if (!c2) { fprintf(stderr, "bad --expect-decl\n"); return 3; }
            *c1 = '\0'; *c2 = '\0';
            ed.index = (uint32_t)atoi(spec);
            strlcpy(ed.name, c1 + 1, sizeof ed.name);
            if (sscanf(c2 + 1, "%f:%f:%f", &ed.min, &ed.max, &ed.def) != 3 || nExpectDecls >= MAX_EXPECT) { fprintf(stderr, "bad --expect-decl\n"); return 3; }
            expectDecls[nExpectDecls++] = ed;
        }
        else if (!strcmp(a, "--expect-value")) {
            ExpectValue ev;
            if (sscanf(NEXT(), "%u:%f:%f", &ev.index, &ev.min, &ev.max) != 3 || nExpectValues >= MAX_EXPECT) { fprintf(stderr, "bad --expect-value\n"); return 3; }
            expectValues[nExpectValues++] = ev;
        }
        else if (!strcmp(a, "--expect-probe")) {
            ExpectValue ev;
            if (sscanf(NEXT(), "%u:%f:%f", &ev.index, &ev.min, &ev.max) != 3 || nExpectProbes >= MAX_EXPECT) { fprintf(stderr, "bad --expect-probe\n"); return 3; }
            expectProbes[nExpectProbes++] = ev;
        }
        else if (!strcmp(a, "--runtime")) { runtimePath = NEXT(); runtimeExplicit = 1; }
        else if (!strcmp(a, "--library")) { libraryPath = NEXT(); libraryExplicit = 1; if (!strcmp(libraryPath, "none")) libraryPath = NULL; }
        else if (!strcmp(a, "--swap-library-at")) {
            char *spec = NEXT(); char *c = strchr(spec, ':');
            if (!c || nFwSwaps >= MAX_SWAPS) { fprintf(stderr, "bad --swap-library-at\n"); return 3; }
            *c = '\0';
            fwSwaps[nFwSwaps].block = (uint32_t)atoi(spec);
            fwSwaps[nFwSwaps].source = read_file(c + 1);
            if (!fwSwaps[nFwSwaps].source) { fprintf(stderr, "cannot read %s\n", c + 1); return 3; }
            nFwSwaps++;
        }
        else if (!strcmp(a, "--wav")) wavPath = NEXT();
        else if (!strcmp(a, "--media")) mediaDir = NEXT();
        else if (!strcmp(a, "--expect-rms")) {
            char *spec = NEXT(); Expect ex;
            if (sscanf(spec, "%u:%lf:%lf", &ex.ch, &ex.min, &ex.max) != 3 || nExpect >= MAX_EXPECT) { fprintf(stderr, "bad --expect-rms\n"); return 3; }
            expects[nExpect++] = ex;
        }
        else if (!strcmp(a, "--quiet")) quiet = 1;
        else { usage(); return 3; }
        #undef NEXT
    }
    if (!path) { usage(); return 3; }
    if (inCh > JSE_MAX_CHANNELS) inCh = JSE_MAX_CHANNELS;
    if (outCh > JSE_MAX_CHANNELS) outCh = JSE_MAX_CHANNELS;

    char *source = read_file(path);
    if (!source) { fprintf(stderr, "cannot read %s\n", path); return 3; }

    JSEngine *e = JSEngineCreate();
    char *runtime = read_file(runtimePath);
    if (runtime) {
        JSEngineSetRuntimeSource(e, runtime);
        free(runtime);
    } else if (runtimeExplicit) {
        fprintf(stderr, "cannot read runtime %s\n", runtimePath); return 3;
    } else if (!quiet) {
        fprintf(stderr, "note: %s not found; using the built-in minimal runtime\n", runtimePath);
    }
    if (libraryPath) {
        char *lib = read_file(libraryPath);
        if (lib) { JSEngineSetLibrarySource(e, lib, libraryPath); free(lib); }
        else if (libraryExplicit) { fprintf(stderr, "cannot read library %s\n", libraryPath); return 3; }
        else if (!quiet) fprintf(stderr, "note: %s not found; running without a library\n", libraryPath);
    }
    JSEngineSetPendingSource(e, source);
    JSEngineAllocate(e, sr, frames, inCh, outCh);
    if (mediaDir) media_set_files(e, mediaDir);

    double sumsq[JSE_MAX_CHANNELS] = {0}; double peak[JSE_MAX_CHANNELS] = {0};
    uint32_t failedBlocks = 0; int sawError = 0;
    float *wav = wavPath ? calloc((size_t)frames * blocks * outCh, sizeof(float)) : NULL;
    char status[JSE_STATUS_CAP], lib[JSE_STATUS_CAP], lastLib[JSE_STATUS_CAP] = "", log[JSE_LOG_CAP]; bool isErr = false;
    JSEParamDecl decls[JSE_MAX_PARAMS]; memset(decls, 0, sizeof decls); bool declsSeen = false;

    for (uint32_t b = 0; b < blocks; b++) {
        uint64_t blockStart = (uint64_t)b * frames;
        for (uint32_t s = 0; s < nResets; s++) if (resets[s] == b) JSEngineRequestReset(e);
        for (uint32_t s = 0; s < nHostResets; s++) if (hostResets[s] == b) JSEngineRequestHostReset(e);
        for (uint32_t s = 0; s < nSwaps; s++) if (swaps[s].block == b) {
            if (swaps[s].isSwitch) { JSEngineRequestReset(e); JSEngineSetPendingSourceResettingParams(e, swaps[s].source); }   // as UPAudioUnit's switchToSourceCode:
            else JSEngineSetPendingSource(e, swaps[s].source);
        }
        for (uint32_t s = 0; s < nFwSwaps; s++) if (fwSwaps[s].block == b) JSEngineSetLibrarySource(e, fwSwaps[s].source, "library/swapped.js");
        // Like a host: values arrive before the block renders. (At block 0 the
        // first compile applies defaults afterwards, so set from block 1 on.)
        for (uint32_t s = 0; s < nParamSets; s++) if (paramSets[s].block == b) JSEngineSetParamValue(e, paramSets[s].index, paramSets[s].value);

        // inputs
        for (uint32_t ch = 0; ch < inCh; ch++) {
            float *in = JSEngineInputChannel(e, ch);
            for (uint32_t i = 0; i < frames; i++) {
                uint64_t t = blockStart + i; float v = 0;
                if (!strcmp(inputKind, "sine")) v = (float)(inAmp * sin(2 * M_PI * inFreq * (double)t / sr));
                else if (!strcmp(inputKind, "impulse")) v = (t == 0) ? 1.0f : 0.0f;
                else if (!strcmp(inputKind, "noise")) v = frand() * (float)inAmp;
                in[i] = v;
            }
        }
        // midi
        for (uint32_t m = 0; m < nInject; m++) if (inject[m].sample == b) JSEngineQueueMIDI(e, inject[m].bytes, inject[m].len);
        JSEngineClearMIDI(e);
        JSEngineDrainQueuedMIDI(e);
        for (uint32_t m = 0; m < nMidi; m++) {
            if (midi[m].sample >= blockStart && midi[m].sample < blockStart + frames)
                JSEnginePushMIDI(e, (uint32_t)(midi[m].sample - blockStart), midi[m].bytes, midi[m].len);
        }
        // process
#ifdef _WIN32
        if (b > 0 && now.playing) {
            double loop = now.loopEnd - now.loopStart;
            bool inLoop = now.loopEnd != 0 && loop > 0 && now.quarters < now.loopEnd;
            now.quarters += now.bpm / 60.0 * frames / sr;
            // A block can be longer than the loop.
            if (inLoop && now.quarters >= now.loopEnd) now.quarters = now.loopStart + fmod(now.quarters - now.loopStart, loop);
        }
        for (uint32_t t = 0; t < nTransports; t++) if (transports[t].block == b) now = transports[t];
        JSEngineSetTransport(e, now.playing, now.bpm, now.quarters, now.loopStart, now.loopEnd);
#endif
        JSEngineZeroOutputs(e, frames);
        bool ok = JSEngineProcess(e, frames);
        if (!ok) { JSEngineZeroOutputs(e, frames); failedBlocks++; }
        // measure + record
        for (uint32_t ch = 0; ch < outCh; ch++) {
            const float *out = JSEngineOutputChannel(e, ch);
            for (uint32_t i = 0; i < frames; i++) {
                double v = out[i]; sumsq[ch] += v * v; if (fabs(v) > peak[ch]) peak[ch] = fabs(v);
                if (wav) wav[((size_t)blockStart + i) * outCh + ch] = out[i];
            }
        }
        // drain status/log each block so nothing is lost to the fixed buffer
        if (JSEngineCopyStatus(e, status, sizeof(status), &isErr, lib, sizeof(lib), log, sizeof(log))) {
            if (status[0] && !quiet) fprintf(stderr, "[block %u] %s%s\n", b, isErr ? "ERROR: " : "", status);
            if (isErr) sawError = 1;
            if (strcmp(lib, lastLib) != 0) {   // the library channel persists; report changes only
                strlcpy(lastLib, lib, sizeof(lastLib));
                if (lib[0]) { sawError = 1; if (!quiet) fprintf(stderr, "[block %u] LIBRARY ERROR: %s\n", b, lib); }
            }
            if (log[0] && !quiet) fprintf(stderr, "%s", log);
        }
        bool vc = false;
        if (JSEngineCopyParamDecls(e, decls, &vc)) declsSeen = true;
        if (mediaDir) media_service(e, mediaDir, quiet);
    }

    if (printDecls) {
        for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++) {
            if (!decls[i].used) continue;
            printf("param %u \"%s\" min=%g max=%g default=%g step=%g curve=%s unit=\"%s\"%s%s value=%g\n",
                   i, decls[i].name, decls[i].min, decls[i].max, decls[i].def, decls[i].step,
                   decls[i].curve ? "log" : "linear", decls[i].unit,
                   decls[i].choices[0] ? " choices=" : "", decls[i].choices[0] ? decls[i].choices : "",
                   JSEngineGetParamValue(e, i));
        }
    }
    int declFailed = 0;
    for (uint32_t x = 0; x < nExpectDecls; x++) {
        const ExpectDecl *ed = &expectDecls[x];
        const JSEParamDecl *d = ed->index < JSE_MAX_PARAMS ? &decls[ed->index] : NULL;
        if (!declsSeen || !d || !d->used || strcmp(d->name, ed->name) != 0 ||
            fabsf(d->min - ed->min) > 1e-4f || fabsf(d->max - ed->max) > 1e-4f || fabsf(d->def - ed->def) > 1e-4f) {
            fprintf(stderr, "EXPECT FAILED: decl %u expected \"%s\" %g..%g default %g, got %s\"%s\" %g..%g default %g\n",
                    ed->index, ed->name, ed->min, ed->max, ed->def,
                    (d && d->used) ? "" : "(unused) ", d ? d->name : "", d ? d->min : 0, d ? d->max : 0, d ? d->def : 0);
            declFailed = 1;
        }
    }
    for (uint32_t x = 0; x < nExpectValues; x++) {
        float v = JSEngineGetParamValue(e, expectValues[x].index);
        if (v < expectValues[x].min - 1e-5f || v > expectValues[x].max + 1e-5f) {
            fprintf(stderr, "EXPECT FAILED: param %u value %g not in [%g, %g]\n", expectValues[x].index, v, expectValues[x].min, expectValues[x].max);
            declFailed = 1;
        }
    }
    if (nExpectProbes) {
        float probes[JSE_MAX_PROBES];
        JSEngineCopyProbeValues(e, probes);
        for (uint32_t x = 0; x < nExpectProbes; x++) {
            float v = expectProbes[x].index < JSE_MAX_PROBES ? probes[expectProbes[x].index] : 0;
            if (v < expectProbes[x].min - 1e-5f || v > expectProbes[x].max + 1e-5f) {
                fprintf(stderr, "EXPECT FAILED: probe %u value %g not in [%g, %g]\n", expectProbes[x].index, v, expectProbes[x].min, expectProbes[x].max);
                declFailed = 1;
            }
        }
    }

    uint64_t total = (uint64_t)frames * blocks;
    int expectFailed = 0;
    for (uint32_t ch = 0; ch < outCh; ch++) {
        double rms = sqrt(sumsq[ch] / (double)total);
        if (!quiet) printf("ch%u rms=%.6f peak=%.6f\n", ch, rms, peak[ch]);
        for (uint32_t x = 0; x < nExpect; x++) {
            if (expects[x].ch == ch && (rms < expects[x].min || rms > expects[x].max)) {
                fprintf(stderr, "EXPECT FAILED: ch%u rms %.6f not in [%.6f, %.6f]\n", ch, rms, expects[x].min, expects[x].max);
                expectFailed = 1;
            }
        }
    }
    if (failedBlocks && !quiet) fprintf(stderr, "%u of %u blocks produced silence (process() not running)\n", failedBlocks, blocks);
    if (wav && !write_wav(wavPath, wav, frames * blocks, outCh, (uint32_t)sr)) fprintf(stderr, "could not write %s\n", wavPath);

    free(wav); free(source);
    for (uint32_t s = 0; s < nSwaps; s++) free(swaps[s].source);
    for (uint32_t s = 0; s < nFwSwaps; s++) free(fwSwaps[s].source);
    JSEngineDestroy(e);

    if (sawError) return 1;
    if (expectFailed || declFailed) return 2;
    return 0;
}
