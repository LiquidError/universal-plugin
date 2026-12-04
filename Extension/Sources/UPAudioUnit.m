//
//  UPAudioUnit.m
//  UniversalPlugin
//

#import "UPAudioUnit.h"
#import "UPFileSync.h"
#import "UPLibraryMigration.h"
#include <stdatomic.h>
#include <pthread.h>
#include <mach/mach_time.h>
#import "JSEngine.h"
#import <AVFoundation/AVFoundation.h>
#import <CoreAudioKit/CoreAudioKit.h>   // AUAudioUnitViewConfiguration
#import <mach/mach_time.h>

static NSString *const kLastSourceDefaultsKey  = @"UniversalPlugin.lastDSPSource";
static NSString *const kFullStateSourceKey     = @"dspSource";
static NSString *const kFullStateParamDeclsKey = @"paramDecls";
static NSString *const kFullStateVersionKey    = @"stateVersion";
static NSString *const kFullStatePresetNameKey = @"name";      // AUPreset's standard key
static NSString *const kFullStatePatchFileKey  = @"patchFile";
// Before library folders: the file name in library/ ("x.js"; absent = default.js), read
// through the migration's mapping. Never written again.
static NSString *const kFullStateLegacyLibraryKey = @"libraryFile";
// {id, fp?, name}: the library the patch runs with (UPLibraryRef). Absent = a project from
// before library folders.
static NSString *const kFullStateLibraryKey    = @"library";
static NSString *const kFullStateChatKey       = @"claudeChat";    // the chat pane's conversation + settings
static const NSInteger kFullStateVersion       = 3;   // 2: the parameter values are the engine's (1 saved 0 for any knob never touched); 3: they are positions, 0..1 (before: in the patch's units)

// Everything the render block needs, reachable without ObjC messaging.
typedef struct {
    JSEngine *engine;
    AudioBufferList *pullABL;   // capacity JSE_MAX_CHANNELS
    uint32_t inChans;
    uint32_t outChans;
    uint32_t maxFrames;
    _Atomic uint64_t lastRender;   // mach_absolute_time() of the last render call; 0 = never
    _Atomic(uintptr_t) treeSyncThread;   // the thread copying engine values into the tree (its sets aren't the host's)
    _Atomic(uint64_t) nudged;            // slots the host is shown a hair off for a moment (-nudgeSlots:)
    // The published tree's ranges, for parameter events on the render thread (a host sends
    // positions, 0..1). Two copies: the main thread fills the one not in use, then switches.
    struct { _Atomic float min, max, step; _Atomic uint8_t used, curve; } scales[2][JSE_MAX_PARAMS];
    _Atomic uint32_t scalesInUse;
} RenderState;

@interface UPAudioUnit ()
@property (nonatomic, readonly) NSString *lastSourceKey;   // one last-saved patch per kind of component
- (void)pushMediaFiles:(NSArray<NSString *> *)names;
- (void)serviceMedia;
- (void)loadMedia:(NSString *)name deliver:(BOOL)deliver;
- (void)loadMedia:(NSString *)name deliver:(BOOL)deliver completion:(void (^_Nullable)(NSDictionary *info))completion;
- (void)writeMediaNamed:(NSString *)name channels:(NSArray<NSData *> *)channels frames:(uint32_t)frames sampleRate:(double)sampleRate;
@end

@implementation UPAudioUnit {
    JSEngine *_engine;
    RenderState *_rs;
    AUAudioUnitBus *_inputBus;
    AUAudioUnitBus *_outputBus;
    AUAudioUnitBusArray *_inputBusArray;
    AUAudioUnitBusArray *_outputBusArray;
    NSString *_sourceCodeStorage;

    JSEParamDecl _decls[JSE_MAX_PARAMS];    // what the current tree was built from
    NSUInteger _declsGeneration;
    // media/: decoded files by name (NSData of floats per channel, "frames", "sampleRate"),
    // the names the running context asked for (re-delivered when a file changes), and a
    // serial queue for decoding and writing off the main thread.
    NSMutableDictionary<NSString *, NSDictionary *> *_mediaCache;
    NSMutableSet<NSString *> *_mediaRequested;
    dispatch_queue_t _mediaQueue;
    NSString *_declsJSON;
    dispatch_source_t _declPoll;
    AUAudioUnitPreset *_currentPreset;
    UPFileSync *_files;
    NSMutableArray<NSString *> *_pendingHostLog;   // lines logged before a handler exists
    BOOL _announceTrees;                           // set once init is done (-publishTree:)
    NSString *_startSource;   // what this instance started with (-rememberDecls)
    uint32_t _listed;         // +listedParameterCount when this instance was made (-buildTreeFromDecls:)
}

// The parameters the last-saved patch declared, kept with it (-seedDeclsForSource:).
static NSString *UPSourceFingerprint(NSString *source) {
    uint64_t h = 1469598103934665603ULL;   // FNV-1a
    for (const unsigned char *c = (const unsigned char *)(source.UTF8String ?: ""); *c; c++) h = (h ^ *c) * 1099511628211ULL;
    return [NSString stringWithFormat:@"%016llx", h];
}

static BOOL UPSameString(NSString *a, NSString *b) {
    return (a == nil && b == nil) || (a != nil && b != nil && [a isEqualToString:b]);
}

static void UPOnMain(dispatch_block_t block) {
    if (NSThread.isMainThread) block();
    else dispatch_async(dispatch_get_main_queue(), block);
}

- (void)hostLog:(NSString *)format, ... NS_FORMAT_FUNCTION(1, 2) {
    va_list args;
    va_start(args, format);
    NSString *line = [[NSString alloc] initWithFormat:format arguments:args];
    va_end(args);
    void (^handler)(NSString *) = self.hostLogHandler;
    if (!handler) {   // during init, before the view controller is wired up
        if (!_pendingHostLog) _pendingHostLog = [NSMutableArray array];
        if (_pendingHostLog.count < 50) [_pendingHostLog addObject:line];
        return;
    }
    UPOnMain(^{ handler(line); });
}

- (void)setHostLogHandler:(void (^)(NSString *))hostLogHandler {
    _hostLogHandler = [hostLogHandler copy];
    NSArray *pending = _pendingHostLog;
    _pendingHostLog = nil;
    if (_hostLogHandler) for (NSString *line in pending) [self hostLog:@"%@", line];
}

@dynamic sourceCode;
@synthesize paramDeclsGeneration = _declsGeneration;

- (instancetype)initWithComponentDescription:(AudioComponentDescription)componentDescription
                                     options:(AudioComponentInstantiationOptions)options
                                       error:(NSError **)outError {
    self = [super initWithComponentDescription:componentDescription options:options error:outError];
    if (!self) return nil;

    __weak typeof(self) weakSelf = self;
    _engine = JSEngineCreate();
    _rs = calloc(1, sizeof(RenderState));
    _rs->engine = _engine;
    _rs->pullABL = calloc(1, sizeof(AudioBufferList) +
                             (JSE_MAX_CHANNELS - 1) * sizeof(AudioBuffer));

    // The JS runtime (state, __rt, DSP library), evaluated into every context.
    NSURL *runtimeURL = [[NSBundle bundleForClass:[UPAudioUnit class]] URLForResource:@"runtime"
                                                                        withExtension:@"js"];
    NSString *runtime = runtimeURL
        ? [NSString stringWithContentsOfURL:runtimeURL encoding:NSUTF8StringEncoding error:nil] : nil;
    if (runtime.length) {
        JSEngineSetRuntimeSource(_engine, runtime.UTF8String);
    } else {
        NSLog(@"UniversalPlugin: runtime.js missing from bundle; using built-in fallback");
    }

    AVAudioFormat *format = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:44100.0
                                                                           channels:2];
    // The instrument variant (aumu) has no input bus, like other instruments,
    // so hosts don't offer a side-chain picker for it; the effect variants do.
    BOOL isInstrument = (componentDescription.componentType == kAudioUnitType_MusicDevice);
    _inputBus  = isInstrument ? nil : [[AUAudioUnitBus alloc] initWithFormat:format error:nil];
    _outputBus = [[AUAudioUnitBus alloc] initWithFormat:format error:nil];
    _inputBusArray  = [[AUAudioUnitBusArray alloc] initWithAudioUnit:self
                                                             busType:AUAudioUnitBusTypeInput
                                                              busses:_inputBus ? @[_inputBus] : @[]];
    _outputBusArray = [[AUAudioUnitBusArray alloc] initWithAudioUnit:self
                                                             busType:AUAudioUnitBusTypeOutput
                                                              busses:@[_outputBus]];

    // The parameter tree must exist before any host query or state restore.
    memset(_decls, 0, sizeof(_decls));
    _declsJSON = @"[]";
    [self publishTree:[self buildTreeFromDecls:_decls]];

    // Watch for declarations published by compiles (render thread → here).
    _declPoll = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
    dispatch_source_set_timer(_declPoll, dispatch_time(DISPATCH_TIME_NOW, 0),
                              100 * NSEC_PER_MSEC, 20 * NSEC_PER_MSEC);
    dispatch_source_set_event_handler(_declPoll, ^{ [weakSelf pollEngineDecls]; [weakSelf serviceMedia]; });
    dispatch_resume(_declPoll);
    _mediaCache = [NSMutableDictionary dictionary];
    _mediaRequested = [NSMutableSet set];
    _mediaQueue = dispatch_queue_create("com.inkandswitch.UniversalPlugin.media", DISPATCH_QUEUE_SERIAL);

    // The user's folder: libraries, patches, media. Watched for external edits.
    NSURL *resources = [NSBundle bundleForClass:[UPAudioUnit class]].resourceURL;
    _files = [[UPFileSync alloc] initWithBundledDefault:[UPAudioUnit bundledDefaultLibraryURL]
                                           emptyLibrary:[resources URLByAppendingPathComponent:@"empty-library" isDirectory:YES]];
    if (_files.available) {
        for (NSString *note in _files.notes) [self hostLog:@"[files] %@", note];
        [self applyLibrary];
        _files.onLibraryChanged = ^(NSString *source) {
            typeof(self) self_ = weakSelf;
            if (!self_) return;
            [self_ applyLibrary];
            [self_ hostLog:@"[files] the library (%@) changed on disk \xE2\x80\x94 restarting", self_->_files.library.name];
            if (self_->_files.library.note) [self_ hostLog:@"[files] %@", self_->_files.library.note];
            if (self_.libraryChangedHandler) self_.libraryChangedHandler(source ?: @"");
        };
        _files.onLibraryListChanged = ^{
            typeof(self) self_ = weakSelf;
            if (self_ && self_.libraryListChangedHandler) self_.libraryListChangedHandler();
        };
        _files.onLinkedPatchChanged = ^(NSString *source) {
            typeof(self) self_ = weakSelf;
            if (!self_) return;
            if (!source) {
                [self_ hostLog:@"[files] %@ was removed \xE2\x80\x94 unlinked, keeping the code", [UPFileSync displayPathForPatch:self_->_files.linkedPatch]];
                self_->_files.linkedPatch = nil;
                if (self_.patchListChangedHandler) self_.patchListChangedHandler();
                return;
            }
            [self_ adoptLibraryStampIn:source];   // its @library line, before the code
            self_.sourceCode = source;   // hot swap, state kept (a library change restarts anyway)
            [self_ hostLog:@"[files] %@ changed on disk \xE2\x80\x94 reloaded", [UPFileSync displayPathForPatch:self_->_files.linkedPatch]];
            if (self_.linkedSourceChangedHandler) self_.linkedSourceChangedHandler(source);
        };
        _files.onPatchListChanged = ^(NSArray<NSString *> *names) {
            typeof(self) self_ = weakSelf;
            if (self_ && self_.patchListChangedHandler) self_.patchListChangedHandler();
        };
        _files.onExampleListChanged = ^{
            typeof(self) self_ = weakSelf;
            if (self_ && self_.patchListChangedHandler) self_.patchListChangedHandler();
        };
        _files.onMediaChanged = ^(NSArray<NSString *> *names, NSArray<NSString *> *changed) {
            typeof(self) self_ = weakSelf;
            if (!self_) return;
            [self_ pushMediaFiles:names];
            for (NSString *n in changed) {
                [self_->_mediaCache removeObjectForKey:n];
                if ([self_->_mediaRequested containsObject:n]) {
                    [self_ hostLog:@"[media] %@ changed on disk \xE2\x80\x94 reloading", n];
                    [self_ loadMedia:n deliver:YES];
                }
            }
            if (self_.mediaChangedHandler) self_.mediaChangedHandler(names, changed);
        };
        [self pushMediaFiles:[_files mediaNames]];
    }

    // Initial source: the last code saved in this kind of component (convenience), else the
    // starter for it: both effects (the MIDI + audio one too: Live puts it on audio tracks)
    // start from the library's effect starter (what comes in goes out), never from a sound
    // that would replace the track; the instrument from the first example. If the host restores a preset, setFullState: will overwrite this.
    NSString *src = [[NSUserDefaults standardUserDefaults] stringForKey:self.lastSourceKey];
    OSType type = self.componentDescription.componentType;
    if (src.length == 0 && (type == kAudioUnitType_Effect || type == kAudioUnitType_MusicEffect))
        src = [self newPatchSourceNamed:@"Audio effect" kind:@"effect"];   // Live lists both effects as audio effects: they start by passing audio through
    if (src.length == 0) {
        NSString *first = [UPAudioUnit bundledExampleNames].firstObject;   // the default's first example
        src = first ? [self exampleSourceNamed:first] : nil;
    }
    if (src.length == 0) {
        src = @"function process(inputs, outputs, frames) {}\n";
    }
    self.sourceCode = src;
    _listed = (uint32_t)[UPAudioUnit listedParameterCount];
    _startSource = [src copy];
    [self seedDeclsForSource:src];
    _announceTrees = YES;
    return self;
}

// A new instance starts with the last-saved patch, and a host reads the parameters before
// that patch has run: 64 unnamed slots, replaced a moment later (-publishTree: says why a
// replacement is best avoided). So the declarations are kept with the patch they came from
// (-rememberDecls) and the first tree is built from them: right from the start, and the first
// compile changes nothing.
// How many slots a host that lists parameters by itself is offered: a choice in the page's
// settings, for every instance made from now on (a host reads this once, when it creates the
// device, so changing a running instance would change nothing it shows).
static NSString *const kListedParametersKey = @"UniversalPlugin.listedParameters";

+ (NSUInteger)listedParameterCount {
    NSNumber *n = [[NSUserDefaults standardUserDefaults] objectForKey:kListedParametersKey];
    if (![n isKindOfClass:[NSNumber class]]) return 16;
    NSInteger v = n.integerValue;
    return v == 0 || v == 8 || v == 16 || v == 32 || v == 64 ? (NSUInteger)v : 16;
}

+ (void)setListedParameterCount:(NSUInteger)count {
    if (count != 0 && count != 8 && count != 16 && count != 32 && count != 64) return;
    [[NSUserDefaults standardUserDefaults] setObject:@(count) forKey:kListedParametersKey];
}

- (NSUInteger)listedParameters { return _listed; }

- (void)seedDeclsForSource:(NSString *)src {
    NSDictionary *kept = [[NSUserDefaults standardUserDefaults] dictionaryForKey:[self.lastSourceKey stringByAppendingString:@".paramDecls"]];
    if (![kept[@"source"] isEqual:UPSourceFingerprint(src)]) return;
    JSEParamDecl seeded[JSE_MAX_PARAMS];
    if (![UPAudioUnit decls:seeded fromJSON:kept[@"decls"]] || memcmp(seeded, _decls, sizeof(seeded)) == 0) return;
    memcpy(_decls, seeded, sizeof(_decls));
    _declsJSON = [UPAudioUnit jsonFromDecls:_decls];
    [self publishTree:[self buildTreeFromDecls:_decls]];
    _declsGeneration++;
    for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++)   // what the first compile will set: a new instance's knobs are at their defaults
        if (_decls[i].used) JSEngineSetParamValue(_engine, i, _decls[i].def);
    [self syncTreeFromEngine];
}

- (void)rememberDecls {
    NSUserDefaults *defaults = [NSUserDefaults standardUserDefaults];
    NSString *src = self.sourceCode;
    NSString *saved = [defaults stringForKey:self.lastSourceKey];   // only the patch a new instance starts with: the last-saved one, else the starter
    if (!src || ![src isEqualToString:saved.length ? saved : _startSource]) return;
    NSDictionary *keep = @{ @"source": UPSourceFingerprint(src), @"decls": _declsJSON ?: @"[]" };
    NSString *key = [self.lastSourceKey stringByAppendingString:@".paramDecls"];
    if (![keep isEqual:[defaults dictionaryForKey:key]]) [defaults setObject:keep forKey:key];
}

- (void)dealloc {
    if (_declPoll) dispatch_source_cancel(_declPoll);
    if (_rs) {
        free(_rs->pullABL);
        free(_rs);
    }
    JSEngineDestroy(_engine);
}

#pragma mark - Source code

- (void)setSourceCode:(NSString *)sourceCode {
    NSString *copy = [sourceCode copy];
    @synchronized (self) {
        _sourceCodeStorage = copy;
    }
    if (copy) {
        JSEngineSetPendingSource(_engine, copy.UTF8String);
    }
}

- (NSString *)sourceCode {
    @synchronized (self) {
        return _sourceCodeStorage;
    }
}

// Set the source as a patch switch: a fresh context (empty `state`, so nothing
// leaks from the previous patch into a `??=`) and every parameter at its default.
- (void)switchToSourceCode:(NSString *)sourceCode {
    NSString *copy = [sourceCode copy];
    @synchronized (self) {
        _sourceCodeStorage = copy;
    }
    if (copy) {
        JSEngineRequestReset(_engine);
        JSEngineSetPendingSourceResettingParams(_engine, copy.UTF8String);
    }
}

- (void)saveSourceCode:(NSString *)sourceCode {
    if (self.resetParamsOnNextSave) {
        self.resetParamsOnNextSave = NO;
        [self switchToSourceCode:sourceCode];
    } else {
        self.sourceCode = sourceCode;
    }
    if (sourceCode) {
        [[NSUserDefaults standardUserDefaults] setObject:sourceCode forKey:self.lastSourceKey];
        if (_files.linkedPatch) {
            if (![_files writePatch:_files.linkedPatch source:sourceCode]) {
                [self hostLog:@"[files] could not write %@", [UPFileSync displayPathForPatch:_files.linkedPatch]];
            }
        }
    }
}

#pragma mark - Files

- (NSArray<NSString *> *)patchNames { return _files.available ? [_files patchNames] : @[]; }

+ (NSURL *)bundledDefaultLibraryURL {
    return [[NSBundle bundleForClass:[UPAudioUnit class]].resourceURL URLByAppendingPathComponent:@"default-library" isDirectory:YES];
}
+ (NSURL *)bundledExamplesURL {
    return [[self bundledDefaultLibraryURL] URLByAppendingPathComponent:@"examples" isDirectory:YES];
}
+ (NSArray<NSString *> *)bundledExampleNames {
    NSArray *items = [[NSFileManager defaultManager] contentsOfDirectoryAtPath:[self bundledExamplesURL].path error:nil];
    return [[items filteredArrayUsingPredicate:[NSPredicate predicateWithFormat:@"self ENDSWITH '.js' AND NOT (self BEGINSWITH '.')"]]
            sortedArrayUsingSelector:@selector(compare:)];
}

// The library's examples/; the bundled default's when the folder isn't available.
- (NSArray<NSDictionary<NSString *, NSString *> *> *)examples {
    if (_files.available) return [_files examples];
    NSMutableArray *list = [NSMutableArray array];
    for (NSString *n in [UPAudioUnit bundledExampleNames])
        [list addObject:@{ @"name": n, @"title": [UPFileSync titleOfExample:[self exampleSourceNamed:n] name:n] }];
    return list;
}
- (NSString *)exampleSourceNamed:(NSString *)name {
    if (![UPFileSync isValidFileName:name]) return nil;
    NSString *src = _files.available ? [_files readExample:name] : nil;
    if (!src && !_files.available) src = [NSString stringWithContentsOfURL:[[UPAudioUnit bundledExamplesURL] URLByAppendingPathComponent:name]
                                             encoding:NSUTF8StringEncoding error:nil];
    return src.length ? src : nil;
}
- (NSArray<NSDictionary *> *)otherExamples { return _files.available ? [_files otherExamples] : @[]; }
- (NSString *)exampleSourceNamed:(NSString *)name inLibrary:(NSString *)ident {
    if (ident.length && _files.available) {
        UPLibraryRef *ref = [_files.libraries refForPicking:ident];
        UPResolvedLibrary *lib = ref ? [_files.libraries resolve:ref] : nil;
        if (!lib || ![UPFileSync isValidFileName:name] ||
            ![[NSFileManager defaultManager] fileExistsAtPath:[lib.examplesURL URLByAppendingPathComponent:name].path]) return nil;
        [self useLibraryRef:ref why:[NSString stringWithFormat:@"for its example %@", name]];
    }
    return [self exampleSourceNamed:name];
}
- (NSString *)linkedPatch { return _files.linkedPatch; }
- (NSString *)folderPath { return _files.available ? _files.folderURL.path : nil; }

- (NSString *)linkPatchNamed:(NSString *)name {
    if (!_files.available) return nil;
    NSString *src = [_files readPatch:name];
    if (!src) return nil;
    _files.linkedPatch = name;
    self.resetParamsOnNextSave = NO;
    [self adoptLibraryStampIn:src];          // the patch's library first: one restart for both
    [self switchToSourceCode:src];           // a different patch: parameters start at their defaults
    [self hostLog:@"[files] linked to %@", [UPFileSync displayPathForPatch:name]];
    return src;
}

// The ref a source's `// @library:` line asks for; a line from before library folders
// (`x.js`) through the migration's mapping; nil = no line (or an old name we can't map).
- (UPLibraryRef *)refInSource:(NSString *)source hasLine:(BOOL *)hasLine {
    NSString *legacy = nil;
    UPLibraryRef *ref = [UPLibraries refInSource:source legacyName:&legacy];
    if (hasLine) *hasLine = ref || legacy;
    if (ref || !legacy) return ref;
    UPLibraryRef *mapped = _files.available ? [UPLibraryMigration mappingInRoot:_files.folderURL][legacy] : nil;
    if (!mapped) [self hostLog:@"[files] the patch names library/%@ (from before library folders), which this Mac never had \xE2\x80\x94 using the default library", legacy];
    return mapped;
}

// A patch's `// @library:` line names the library it runs with; no line = the current
// default. Adopts that as this instance's library and applies it; the library handler tells
// the page. YES when what runs changed.
- (BOOL)adoptLibraryStampIn:(NSString *)source {
    if (!_files.available) return NO;
    return [self useLibraryRef:[self refInSource:source hasLine:NULL] why:@"as the patch asks"];
}

// Point this instance at `ref`; if that resolves to another folder, load it and tell the page.
- (BOOL)useLibraryRef:(UPLibraryRef *)ref why:(NSString *)why {
    UPResolvedLibrary *before = _files.library;
    _files.libraryRef = ref;
    UPResolvedLibrary *now = _files.library;
    if (now.note) [self hostLog:@"[files] %@", now.note];
    if ([now isSameLibraryAs:before]) return NO;
    [self applyLibrary];
    [self hostLog:@"[files] using the library %@ (%@), %@ \xE2\x80\x94 restarting", now.name, now.ref, why];
    void (^h)(NSString *) = self.libraryChangedHandler;
    if (h) { NSString *libSrc = self.librarySource; UPOnMain(^{ h(libSrc); }); }
    return YES;
}

- (BOOL)createPatchNamed:(NSString *)name source:(NSString *)source {
    if (!_files.available || ![UPFileSync isValidFileName:name] || !source) return NO;
    if ([_files readPatch:name]) return NO;   // exists: link instead
    _files.linkedPatch = name;
    if (![_files writePatch:name source:source]) { _files.linkedPatch = nil; return NO; }
    [self hostLog:@"[files] created patches/%@", name];
    return YES;
}

// One "last code" per kind of component, so an audio effect never opens with the instrument's
// synth. The instrument keeps the original key (docs/development.md: auval reads it).
- (NSString *)lastSourceKey {
    OSType t = self.componentDescription.componentType;
    return t == kAudioUnitType_Effect ? [kLastSourceDefaultsKey stringByAppendingString:@".aufx"]
         : t == kAudioUnitType_MusicEffect ? [kLastSourceDefaultsKey stringByAppendingString:@".aumf"]
         : kLastSourceDefaultsKey;
}

- (NSURL *)starterURL:(NSString *)kind {
    NSURL *folder = _files.available ? _files.library.folder : [UPAudioUnit bundledDefaultLibraryURL];
    return [folder URLByAppendingPathComponent:[NSString stringWithFormat:@"new-%@.js", kind]];
}

- (NSDictionary<NSString *, NSNumber *> *)starterKinds {
    NSMutableDictionary *d = [NSMutableDictionary dictionary];
    for (NSString *k in @[@"sound", @"synth", @"effect"])
        d[k] = @([[NSFileManager defaultManager] fileExistsAtPath:[self starterURL:k].path]);
    return d;
}

- (NSString *)newPatchSourceNamed:(NSString *)name kind:(NSString *)kind {
    // synth (plays MIDI), sound (plays by itself), effect (changes its input); anything else:
    // what suits this component. The starter is the library's; the patch names that library.
    if (![@[@"synth", @"sound", @"effect"] containsObject:kind ?: @""])
        kind = self.componentDescription.componentType == kAudioUnitType_Effect ? @"effect" : @"synth";
    NSString *src = [NSString stringWithContentsOfURL:[self starterURL:kind] encoding:NSUTF8StringEncoding error:nil];
    if (!src) return nil;   // this library has no starter of that kind
    src = [src stringByReplacingOccurrencesOfString:@"{{name}}" withString:name.stringByDeletingPathExtension];
    return [self sourceByStamping:src];
}

- (NSString *)sourceByStamping:(NSString *)source {
    if (!_files.available || !source) return source;
    return [UPLibraries source:source withStampLine:self.libraryStampLine];
}

- (BOOL)deletePatchNamed:(NSString *)name {
    if (!_files.available) return NO;
    BOOL linked = [name isEqualToString:_files.linkedPatch];
    if (![_files deletePatch:name]) { [self hostLog:@"[files] could not delete patches/%@", name]; return NO; }
    if (linked) _files.linkedPatch = nil;   // the code stays in the editor and the project
    [self hostLog:@"[files] deleted patches/%@ (a copy is in history/%@/)%@", name, [UPFileSync stemForPatch:name], linked ? @"; unlinked" : @""];
    return YES;
}

- (void)unlinkPatch {
    if (_files.linkedPatch) [self hostLog:@"[files] unlinked from %@ (code stays in the project)", [UPFileSync displayPathForPatch:_files.linkedPatch]];
    _files.linkedPatch = nil;
}

#pragma mark - Claude

- (NSString *)patchSourceNamed:(NSString *)name { return _files.available ? [_files readPatch:name] : nil; }
- (NSString *)snapshotLinkedPatch { return _files.available && _files.linkedPatch ? [_files snapshotPatch:_files.linkedPatch] : nil; }
- (NSString *)snapshotLibrary { return _files.available && _files.library.editable ? [_files snapshotLibrary] : nil; }
- (BOOL)isLibraryUnchanged:(NSString *)source {
    NSString *cur = _files.available ? [_files readLibrary] : nil;
    return source && cur && [source isEqualToString:cur];
}
- (NSString *)stemForFile:(NSString *)file {
    if ([file isEqualToString:@"library"]) return _files.library ? [UPFileSync stemForLibrary:_files.library] : nil;
    return _files.linkedPatch ? [UPFileSync stemForPatch:_files.linkedPatch] : nil;
}
- (NSArray<NSString *> *)versionsOfFile:(NSString *)file {
    NSString *stem = [self stemForFile:file];
    return _files.available && stem ? [_files versionsForStem:stem] : @[];
}
- (NSString *)versionSource:(NSString *)version ofFile:(NSString *)file {
    NSString *stem = [self stemForFile:file];
    return _files.available && stem ? [_files readVersion:version forStem:stem] : nil;
}
- (void)copyProbeValues:(float *)out { JSEngineCopyProbeValues(_engine, out); }
- (double)sampleRate { return _outputBus.format.sampleRate; }
- (NSUInteger)inputChannels { return _inputBus.format.channelCount; }
- (NSUInteger)outputChannels { return _outputBus.format.channelCount; }

- (NSString *)componentKind {
    OSType t = self.componentDescription.componentType;
    if (t == kAudioUnitType_MusicDevice) return @"instrument (aumu: MIDI in, no audio input)";
    if (t == kAudioUnitType_MusicEffect) return @"MIDI-controlled effect (aumf: MIDI in, audio in via side chain)";
    return @"audio effect (aufx: audio in, no MIDI)";
}
- (NSString *)formatDescription {
    return [NSString stringWithFormat:@"%.0f Hz, %u in / %u out",
            _outputBus.format.sampleRate, (unsigned)_inputBus.format.channelCount, (unsigned)_outputBus.format.channelCount];
}

#pragma mark - Library

// Load the library in use into the engine: a context restart at the next
// render (or nothing, if the content is unchanged). Values are kept by name. Every library's
// code is "library.js" in error positions; the page and the status say which library it is.
- (void)applyLibrary {
    NSString *src = _files.available ? [_files readLibrary] : nil;
    JSEngineSetLibrarySource(_engine, src.UTF8String ?: "", "library.js");
}

- (UPResolvedLibrary *)library { return _files.available ? _files.library : nil; }
// The library menu's rows, each with the top-level names its library.js declares (`names`),
// so the page can say which names a patch would lose by switching ("EnvelopeProbe isn't in it").
- (NSArray<NSDictionary *> *)libraryListing {
    if (!_files.available) return @[];
    static NSRegularExpression *decl;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        decl = [NSRegularExpression regularExpressionWithPattern:@"^(?:class|const|let|var|function\\*?|async\\s+function)\\s+([A-Za-z_$][\\w$]*)"
                                                         options:NSRegularExpressionAnchorsMatchLines error:nil];
    });
    NSMutableArray *out = [NSMutableArray array];
    for (NSDictionary *entry in [_files.libraries listing]) {
        UPLibraryRef *ref = [_files.libraries refForPicking:entry[@"id"]];
        UPResolvedLibrary *lib = ref ? [_files.libraries resolve:ref] : nil;
        NSString *src = lib.folder ? [NSString stringWithContentsOfURL:[lib.folder URLByAppendingPathComponent:@"library.js"] encoding:NSUTF8StringEncoding error:nil] : nil;
        NSMutableOrderedSet *names = [NSMutableOrderedSet orderedSet];
        if (src) for (NSTextCheckingResult *m in [decl matchesInString:src options:0 range:NSMakeRange(0, src.length)])
            [names addObject:[src substringWithRange:[m rangeAtIndex:1]]];
        NSMutableDictionary *row = [entry mutableCopy];
        row[@"names"] = names.array;
        [out addObject:row];
    }
    return out;
}
- (NSString *)librarySource { return (_files.available ? [_files readLibrary] : nil) ?: @""; }
- (NSString *)libraryStampLine { return _files.available ? [UPLibraries stampLineFor:_files.library] : @""; }

- (BOOL)selectLibraryId:(NSString *)ident {
    if (!_files.available) return NO;
    UPLibraryRef *ref = [_files.libraries refForPicking:ident];
    if (!ref) { [self hostLog:@"[files] no library %@", ident]; return NO; }
    [self useLibraryRef:ref why:@"picked in the menu"];
    return YES;
}

- (NSString *)createLibraryNamed:(NSString *)name {
    if (!_files.available) return nil;
    NSString *ident = [_files.libraries createLibraryNamed:name];
    if (!ident) { [self hostLog:@"[files] could not create a library named %@", name]; return nil; }
    [_files libraryFoldersChanged];
    [self useLibraryRef:[UPLibraryRef refWithId:ident fingerprint:nil] why:@"new"];
    return ident;
}

- (NSString *)copyLibraryNamed:(NSString *)name {
    if (!_files.available) return nil;
    UPResolvedLibrary *from = _files.library;
    NSString *ident = [_files.libraries copyLibrary:from named:name];
    if (!ident) { [self hostLog:@"[files] could not copy the library %@", from.name]; return nil; }
    [_files libraryFoldersChanged];
    [self useLibraryRef:[UPLibraryRef refWithId:ident fingerprint:nil] why:[NSString stringWithFormat:@"a copy of %@", from.name]];
    return ident;
}

- (BOOL)renameLibrary:(NSString *)ident to:(NSString *)name {
    if (!_files.available || ![_files.libraries renameLibrary:ident to:name]) return NO;
    [self hostLog:@"[files] renamed the library %@ to %@", ident, name];
    [_files libraryFoldersChanged];
    return YES;
}

- (BOOL)deleteLibraryId:(NSString *)ident {
    if (!_files.available) return NO;
    BOOL inUse = [_files.library.ref.ident isEqualToString:ident] && _files.library.yours;
    if (![_files.libraries deleteLibrary:ident]) { [self hostLog:@"[files] could not delete the library %@", ident]; return NO; }
    [self hostLog:@"[files] deleted the library %@ (the folder is in backups/deleted libraries/)", ident];
    if (inUse) [self useLibraryRef:nil why:@"the library in use was deleted"];
    [_files libraryFoldersChanged];
    return YES;
}

- (BOOL)saveLibrarySource:(NSString *)source reload:(BOOL)reload {
    if (!_files.available || !source) return NO;
    if (!_files.library.editable) {
        [self hostLog:@"[files] the library %@ is frozen \xE2\x80\x94 not saved (Make my own copy to change it)", _files.library.name];
        return NO;
    }
    if (![_files writeLibrarySource:source]) {
        [self hostLog:@"[files] could not write %@/library.js", _files.library.folder.lastPathComponent];
        return NO;
    }
    [self applyLibrary];
    if (reload) {
        self.resetParamsOnNextSave = NO;
        [self switchToSourceCode:self.sourceCode];   // recompiled in the fresh context with knobs at defaults
    }
    return YES;
}

- (void)resetState {
    JSEngineRequestReset(_engine);
}

// Host-initiated reset (transport stop, etc.). May arrive off the render
// thread, so it's a flag the render thread picks up.
- (void)reset {
    [super reset];
    JSEngineRequestHostReset(_engine);
}

- (void)getLoad:(float *)recent peak:(float *)peak {
    JSEngineGetLoad(_engine, recent, peak);
}

- (double)secondsSinceLastRender {
    uint64_t last = atomic_load_explicit(&_rs->lastRender, memory_order_relaxed);
    if (!last || _rs->maxFrames == 0) return 1e9;   // never, or render resources released
    static mach_timebase_info_data_t tb;
    if (!tb.denom) mach_timebase_info(&tb);
    uint64_t now = mach_absolute_time();
    return (now > last ? (double)(now - last) : 0) * tb.numer / tb.denom / 1e9;
}

- (NSString *)syntaxErrorInSource:(NSString *)source {
    char err[JSE_STATUS_CAP];
    if (!source || JSEngineCheckSyntax(source.UTF8String, true, "dsp.js", err, sizeof(err))) return nil;
    return [NSString stringWithUTF8String:err] ?: @"compile error";
}

- (NSString *)syntaxErrorInLibrary:(NSString *)source {
    char err[JSE_STATUS_CAP];
    if (!source || JSEngineCheckSyntax(source.UTF8String, false, "library.js", err, sizeof(err))) return nil;
    return [NSString stringWithUTF8String:err] ?: @"library error";
}

- (BOOL)copyStatus:(NSString **)status isError:(BOOL *)isError library:(NSString **)library log:(NSString **)log {
    char statusBuf[JSE_STATUS_CAP], libBuf[JSE_STATUS_CAP];
    char logBuf[JSE_LOG_CAP];
    bool err = false;
    if (!JSEngineCopyStatus(_engine, statusBuf, sizeof(statusBuf), &err, libBuf, sizeof(libBuf), logBuf, sizeof(logBuf))) {
        return NO;
    }
    *status = [NSString stringWithUTF8String:statusBuf] ?: @"";
    *isError = err ? YES : NO;
    *library = [NSString stringWithUTF8String:libBuf] ?: @"";
    *log = logBuf[0] ? [NSString stringWithUTF8String:logBuf] : nil;
    return YES;
}

- (void)republishStatus { JSEngineRepublishStatus(_engine); }

#pragma mark - Parameters

static NSArray<NSString *> *UPChoiceLabels(const JSEParamDecl *d) {
    if (!d->choices[0]) return nil;
    NSString *joined = [NSString stringWithUTF8String:d->choices] ?: @"";
    return [joined componentsSeparatedByString:@"\x1f"];
}

// A parameter's value as the knob in our window shows it (the library's Knob.fmt): the choice's
// label, On/Off, a whole number for whole steps, else three significant digits; then the unit.
static NSString *UPValueText(const JSEParamDecl *d, float v) {
    NSArray<NSString *> *labels = UPChoiceLabels(d);
    if (labels) {
        NSInteger idx = (NSInteger)lroundf(v);
        return idx >= 0 && idx < (NSInteger)labels.count ? labels[idx] : @"";
    }
    if (!d->unit[0] && d->step == 1 && d->min == 0 && d->max == 1) return v >= 0.5f ? @"On" : @"Off";
    NSString *num;
    if (d->step > 0 && fmodf(d->step, 1.0f) == 0) num = [NSString stringWithFormat:@"%ld", lroundf(v)];
    else if (v == 0 || !isfinite(v)) num = @"0";
    else {
        int decimals = 2 - (int)floor(log10(fabs((double)v)));   // three significant digits, never an exponent
        if (decimals <= 0) {
            double unit = pow(10, -decimals);
            num = [NSString stringWithFormat:@"%.0f", round(v / unit) * unit];
        } else {
            num = [NSString stringWithFormat:@"%.*f", decimals > 8 ? 8 : decimals, (double)v];
            while ([num hasSuffix:@"0"]) num = [num substringToIndex:num.length - 1];
            if ([num hasSuffix:@"."]) num = [num substringToIndex:num.length - 1];
        }
    }
    return d->unit[0] ? [NSString stringWithFormat:@"%@ %s", num, d->unit] : num;
}

// Installs a tree. A parameter's name and range can't be changed, so new declarations mean a
// new tree — and that is fragile with hosts that use the AUv2 API, which Live and Logic both
// do (checked with Tools/auparams, a host that reads the list once, as Live does):
//   - Apple's bridge forwards no "parameter list changed" for a replaced tree (currentPreset,
//     latency, fullState… cross it; parameterTree does not);
//   - worse, the host's side of the bridge drops what we send about parameters from the
//     moment the tree is replaced until the host next asks for the list. A knob moved in our
//     window then never reached the host: nothing recorded as automation, nothing learned by
//     Live's Configure, no feedback to a control surface.
// What does cross is "the preset changed", the AUv2 way of saying every parameter may have
// changed: Live answers it by reading the parameter list again (and Logic by refreshing its
// controls), which puts the bridge back in step. So every replacement is followed by that
// announcement — and replacements are kept rare (-seedDeclsForSource:).
- (void)publishTree:(AUParameterTree *)tree {
    uint32_t next = (atomic_load(&_rs->scalesInUse) + 1) & 1;   // the ranges that go with it (always _decls)
    for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++) {
        const JSEParamDecl *d = &_decls[i];
        atomic_store_explicit(&_rs->scales[next][i].min, d->min, memory_order_relaxed);
        atomic_store_explicit(&_rs->scales[next][i].max, d->max, memory_order_relaxed);
        atomic_store_explicit(&_rs->scales[next][i].step, d->step, memory_order_relaxed);
        atomic_store_explicit(&_rs->scales[next][i].curve, d->curve, memory_order_relaxed);
        atomic_store_explicit(&_rs->scales[next][i].used, d->used ? 1 : 0, memory_order_relaxed);
    }
    atomic_store(&_rs->scalesInUse, next);
    self.parameterTree = tree;
    if (!_announceTrees) return;   // init: no host yet
    __weak UPAudioUnit *weakSelf = self;
    dispatch_async(dispatch_get_main_queue(), ^{   // after the tree's own notification has gone out
        [weakSelf willChangeValueForKey:@"currentPreset"];
        [weakSelf didChangeValueForKey:@"currentPreset"];
    });
}

// Builds a full tree of JSE_MAX_PARAMS parameters with stable identifiers and
// addresses. The implementor blocks capture only the C engine pointer and a
// copy of the declarations — never self.
//
// **Every parameter is shown to the host as a position, 0..1, whatever the patch declared**
// (JSEParamFromPosition / JSEParamToPosition in JSEngine.h convert; the engine and the page
// keep the patch's units), with the same flags and unit in every slot, and the patch's own
// text for a value ("600 Hz", "Square") through the string callbacks. Why: a host using the
// AUv2 API gets a parameter's range from AudioToolbox, which keeps the first answer for the
// life of the instance (AUParameterCache, dropped only on "parameter list changed" — the one
// notification Apple's bridge never sends for a replaced tree, see -publishTree:). Live maps a
// controller's knob and its own slider through that cache (AUParameterValueFromLinear), so
// with real ranges a patch change left it sending the previous patch's numbers: a cutoff of
// 300..2400 Hz driven with 0..1. With one range for everything there is nothing to go stale,
// and a knob bound to slot N works for the Nth parameter of any patch. The price: a host's
// automation lane is drawn 0..1 (its value text is still ours).
//
// **ExpertMode marks the slots a host should not list by itself: slot N and up, N being
// +listedParameterCount when the instance was made (16 unless the user chose otherwise) —
// never "the slots this patch doesn't use".** When Live creates a device it lists by itself
// (no Configure) the parameters that are readable, writable, min < max and neither ExpertMode
// nor NonRealTime — if there are 1 to 64 of them (its `-_PluginAutoPopulateThreshold`, default
// 64; read from Live 12's binary: the count at 0x103056274, the decision at 0x103178768). It
// does this once, at creation, and never adds one later. So the first N slots are offered,
// whatever the patch: a controller's first bank is the first eight parameters of whatever
// patch is loaded. With ExpertMode on the unused slots (as it once was) Live listed only what
// the first tree used — nothing at all for an instance that started without declarations.
// ExpertMode does not stop Configure: a slot past N is added by moving its knob.
//
// **The host's name for slot i is "Knob i+1", whatever the patch calls it.** Live reads a
// parameter's name once, when the parameter enters its device, and keeps it: with the patch's
// names, a device made while a 303 patch was loaded went on saying "Wave, Cutoff, Resonance"
// over another patch's Cutoff, Resonance and Release (the user took it for an off-by-one).
// Nothing we can send makes it read them again (see CLAUDE.md). A name that can't go stale
// beats one that is right until the first patch change; the value's text ("1500 Hz") is ours
// at every change, and the plug-in's own window names the knobs.
// Never go above 64 parameters: with 65 offered Live lists none.
- (AUParameterTree *)buildTreeFromDecls:(const JSEParamDecl *)decls {
    NSMutableArray<AUParameter *> *params = [NSMutableArray arrayWithCapacity:JSE_MAX_PARAMS];
    for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++) {
        NSString *identifier = [NSString stringWithFormat:@"p%u", i];
        AudioUnitParameterOptions flags = kAudioUnitParameterFlag_IsReadable |
                                          kAudioUnitParameterFlag_IsWritable |
                                          kAudioUnitParameterFlag_CanRamp |
                                          kAudioUnitParameterFlag_IsHighResolution |
                                          kAudioUnitParameterFlag_ValuesHaveStrings;
        NSString *name = [NSString stringWithFormat:@"Knob %u", i + 1];   // never the patch's name: see above
        [params addObject:[AUParameterTree createParameterWithIdentifier:identifier
                                                                    name:name
                                                                 address:i
                                                                     min:0
                                                                     max:1
                                                                    unit:kAudioUnitParameterUnit_Generic
                                                                unitName:nil
                                                                   flags:i < _listed ? flags : flags | kAudioUnitParameterFlag_ExpertMode
                                                            valueStrings:nil
                                                     dependentParameters:nil]];
    }
    AUParameterTree *tree = [AUParameterTree createTreeWithChildren:params];

    JSEngine *engine = _engine;
    RenderState *rs = _rs;
    NSData *declData = [NSData dataWithBytes:decls length:sizeof(JSEParamDecl) * JSE_MAX_PARAMS];

    tree.implementorValueObserver = ^(AUParameter *param, AUValue value) {
        uint32_t i = (uint32_t)param.address;
        if (i >= JSE_MAX_PARAMS) return;
        if (atomic_load(&rs->treeSyncThread) == (uintptr_t)pthread_self()) return;   // our own copy of the engine's value
        JSEngineSetParamValue(engine, i, JSEParamFromPosition((const JSEParamDecl *)declData.bytes + i, value));
    };
    tree.implementorValueProvider = ^AUValue(AUParameter *param) {
        uint32_t i = (uint32_t)param.address;
        if (i >= JSE_MAX_PARAMS) return 0;
        float at = JSEParamToPosition((const JSEParamDecl *)declData.bytes + i, JSEngineGetParamValue(engine, i));
        if (atomic_load_explicit(&rs->nudged, memory_order_relaxed) >> i & 1) at += at < 0.5f ? 0.002f : -0.002f;
        return at;
    };
    tree.implementorStringFromValueCallback = ^NSString *(AUParameter *param, const AUValue *valuePtr) {
        uint32_t i = (uint32_t)param.address;
        if (i >= JSE_MAX_PARAMS) return @"";
        const JSEParamDecl *d = (const JSEParamDecl *)declData.bytes + i;
        if (!d->used) return @"";
        return UPValueText(d, JSEParamFromPosition(d, valuePtr ? *valuePtr : param.value));
    };
    tree.implementorValueFromStringCallback = ^AUValue(AUParameter *param, NSString *string) {
        uint32_t i = (uint32_t)param.address;
        if (i >= JSE_MAX_PARAMS) return 0;
        const JSEParamDecl *d = (const JSEParamDecl *)declData.bytes + i;
        NSString *text = [string stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
        NSArray<NSString *> *labels = UPChoiceLabels(d);
        float v = text.floatValue;   // "600 Hz" reads as 600
        if (labels) {
            for (NSUInteger k = 0; k < labels.count; k++)
                if ([labels[k] caseInsensitiveCompare:text] == NSOrderedSame) { v = (float)k; break; }
        } else if ([text caseInsensitiveCompare:@"on"] == NSOrderedSame) v = d->max;
        else if ([text caseInsensitiveCompare:@"off"] == NSOrderedSame) v = d->min;
        return JSEParamToPosition(d, v);
    };
    return tree;
}

// A tree whose parameters have the patch's own ranges, as every tree had before state version
// 3: only for reading such a state (the base class clamps restored values to the tree's
// ranges, and those values are in the patch's units). Never left in place.
- (AUParameterTree *)buildLegacyTreeFromDecls:(const JSEParamDecl *)decls {
    NSMutableArray<AUParameter *> *params = [NSMutableArray arrayWithCapacity:JSE_MAX_PARAMS];
    for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++) {
        const JSEParamDecl *d = &decls[i];
        BOOL ranged = d->used && d->max > d->min;
        [params addObject:[AUParameterTree createParameterWithIdentifier:[NSString stringWithFormat:@"p%u", i]
                                                                    name:[NSString stringWithFormat:@"p%u", i]
                                                                 address:i
                                                                     min:ranged ? d->min : 0
                                                                     max:ranged ? d->max : 1
                                                                    unit:kAudioUnitParameterUnit_Generic
                                                                unitName:nil
                                                                   flags:kAudioUnitParameterFlag_IsReadable | kAudioUnitParameterFlag_IsWritable
                                                            valueStrings:nil
                                                     dependentParameters:nil]];
    }
    AUParameterTree *tree = [AUParameterTree createTreeWithChildren:params];
    JSEngine *engine = _engine;
    tree.implementorValueObserver = ^(AUParameter *param, AUValue value) {
        if (param.address >= JSE_MAX_PARAMS) return;
        float v = value < param.minValue ? param.minValue : value > param.maxValue ? param.maxValue : value;
        JSEngineSetParamValue(engine, (uint32_t)param.address, v);
    };
    return tree;
}

+ (NSString *)jsonFromDecls:(const JSEParamDecl *)decls {
    NSMutableArray *arr = [NSMutableArray array];
    for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++) {
        const JSEParamDecl *d = &decls[i];
        if (!d->used) continue;
        NSMutableDictionary *o = [NSMutableDictionary dictionary];
        o[@"i"] = @(i);
        o[@"name"] = [NSString stringWithUTF8String:d->name] ?: @"";
        o[@"min"] = @(d->min); o[@"max"] = @(d->max); o[@"def"] = @(d->def);
        o[@"step"] = @(d->step);
        o[@"curve"] = d->curve == 1 ? @"log" : @"linear";
        o[@"unit"] = [NSString stringWithUTF8String:d->unit] ?: @"";
        NSArray *labels = UPChoiceLabels(d);
        if (labels) o[@"choices"] = labels;
        [arr addObject:o];
    }
    NSData *data = [NSJSONSerialization dataWithJSONObject:arr options:0 error:nil];
    return data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : @"[]";
}

+ (BOOL)decls:(JSEParamDecl *)out fromJSON:(NSString *)json {
    if (![json isKindOfClass:[NSString class]]) return NO;
    NSArray *arr = [NSJSONSerialization JSONObjectWithData:[json dataUsingEncoding:NSUTF8StringEncoding]
                                                   options:0 error:nil];
    if (![arr isKindOfClass:[NSArray class]]) return NO;
    memset(out, 0, sizeof(JSEParamDecl) * JSE_MAX_PARAMS);
    for (NSDictionary *o in arr) {
        if (![o isKindOfClass:[NSDictionary class]]) continue;
        NSInteger i = [o[@"i"] integerValue];
        if (i < 0 || i >= JSE_MAX_PARAMS) continue;
        JSEParamDecl *d = &out[i];
        d->used = true;
        strlcpy(d->name, [o[@"name"] isKindOfClass:[NSString class]] ? [o[@"name"] UTF8String] : "", sizeof(d->name));
        d->min = [o[@"min"] floatValue]; d->max = [o[@"max"] floatValue]; d->def = [o[@"def"] floatValue];
        d->step = [o[@"step"] floatValue];
        d->curve = [o[@"curve"] isEqual:@"log"] ? 1 : 0;
        strlcpy(d->unit, [o[@"unit"] isKindOfClass:[NSString class]] ? [o[@"unit"] UTF8String] : "", sizeof(d->unit));
        if ([o[@"choices"] isKindOfClass:[NSArray class]]) {
            strlcpy(d->choices, [[o[@"choices"] componentsJoinedByString:@"\x1f"] UTF8String], sizeof(d->choices));
        }
        if (!(d->min < d->max)) d->max = d->min + 1;
    }
    return YES;
}

#pragma mark - Media

- (NSArray<NSString *> *)mediaNames { return _files.available ? [_files mediaNames] : @[]; }

- (void)pushMediaFiles:(NSArray<NSString *> *)names {
    NSData *json = [NSJSONSerialization dataWithJSONObject:names ?: @[] options:0 error:nil];
    if (json) JSEngineSetMediaFiles(_engine, [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding].UTF8String);
}

// Main thread, 10 Hz: what the patch asked for (media() names) and what it wants written.
- (void)serviceMedia {
    char names[JSE_MEDIA_MAX_REQUESTS][JSE_MEDIA_NAME_MAX];
    uint32_t n = JSEngineCopyMediaRequests(_engine, names, JSE_MEDIA_MAX_REQUESTS);
    for (uint32_t i = 0; i < n; i++) {
        NSString *name = [NSString stringWithUTF8String:names[i]];
        [_mediaRequested addObject:name];
        [self loadMedia:name deliver:YES];
    }
    JSEMediaWrite *w = JSEngineTakeMediaWrites(_engine);
    while (w) {
        JSEMediaWrite *next = w->next;
        NSString *name = [NSString stringWithUTF8String:w->name];
        NSMutableArray *chans = [NSMutableArray array];
        for (uint32_t c = 0; c < w->channels; c++) [chans addObject:[NSData dataWithBytesNoCopy:w->data[c] length:(size_t)w->frames * sizeof(float) freeWhenDone:YES]];
        for (uint32_t c = 0; c < w->channels; c++) w->data[c] = NULL;   // the NSData own them now
        uint32_t frames = w->frames; double sr = w->sampleRate;
        JSEngineFreeMediaWrite(w);
        [self writeMediaNamed:name channels:chans frames:frames sampleRate:sr];
        w = next;
    }
}

// Decode (cached) on the media queue; then deliver to the engine and/or call back on main.
- (void)loadMedia:(NSString *)name deliver:(BOOL)deliver completion:(void (^)(NSDictionary *info))completion {
    NSDictionary *cached = _mediaCache[name];
    __weak typeof(self) weakSelf = self;
    void (^finish)(NSDictionary *) = ^(NSDictionary *info) {
        typeof(self) s = weakSelf; if (!s) return;
        if (!info[@"error"]) s->_mediaCache[name] = info;
        if (deliver) {
            NSArray<NSData *> *chans = info[@"channels"];
            const float *ptrs[JSE_MEDIA_MAX_CHANNELS] = {0};
            for (NSUInteger c = 0; c < chans.count && c < JSE_MEDIA_MAX_CHANNELS; c++) ptrs[c] = chans[c].bytes;
            JSEngineDeliverMedia(s->_engine, name.UTF8String, (uint32_t)MIN(chans.count, JSE_MEDIA_MAX_CHANNELS), [info[@"frames"] unsignedIntValue],
                                 [info[@"sampleRate"] doubleValue], ptrs, [info[@"error"] UTF8String]);
            if (info[@"error"]) [s hostLog:@"[media] %@: %@", name, info[@"error"]];
        }
        if (completion) completion(info);
    };
    if (cached) { finish(cached); return; }
    if (!_files.available) { finish(@{ @"name": name, @"error": @"the Universal Plug-In folder is not available" }); return; }
    UPFileSync *files = _files;
    dispatch_async(_mediaQueue, ^{
        uint32_t frames = 0; double sr = 0; NSString *err = nil;
        NSArray<NSData *> *chans = [files readMedia:name frames:&frames sampleRate:&sr error:&err];
        NSDictionary *info = chans ? @{ @"name": name, @"channels": chans, @"frames": @(frames), @"sampleRate": @(sr) }
                                   : @{ @"name": name, @"error": err ?: @"cannot read" };
        dispatch_async(dispatch_get_main_queue(), ^{ finish(info); });
    });
}
- (void)loadMedia:(NSString *)name deliver:(BOOL)deliver { [self loadMedia:name deliver:deliver completion:nil]; }

- (void)mediaDataNamed:(NSString *)name completion:(void (^)(NSDictionary *info))completion {
    [self loadMedia:name deliver:NO completion:^(NSDictionary *info) {
        if (info[@"error"]) { completion(@{ @"name": name, @"error": info[@"error"] }); return; }
        NSMutableArray *b64 = [NSMutableArray array];
        for (NSData *d in info[@"channels"]) [b64 addObject:[d base64EncodedStringWithOptions:0]];
        completion(@{ @"name": name, @"sampleRate": info[@"sampleRate"], @"frames": info[@"frames"], @"channels": b64 });
    }];
}

- (void)writeMediaNamed:(NSString *)name channels:(NSArray<NSData *> *)channels frames:(uint32_t)frames sampleRate:(double)sampleRate {
    if (!_files.available) { [self hostLog:@"[media] cannot write %@: the folder is not available", name]; return; }
    UPFileSync *files = _files;
    __weak typeof(self) weakSelf = self;
    dispatch_async(_mediaQueue, ^{
        NSString *err = nil;
        BOOL ok = [files writeMedia:name channels:channels frames:frames sampleRate:sampleRate error:&err];
        dispatch_async(dispatch_get_main_queue(), ^{
            typeof(self) s = weakSelf; if (!s) return;
            if (ok) { [s->_mediaCache removeObjectForKey:name]; [s hostLog:@"[media] wrote media/%@ (%.1f s, %lu ch)", name, frames / MAX(sampleRate, 1.0), (unsigned long)channels.count]; }
            else [s hostLog:@"[media] could not write %@: %@", name, err ?: @""];
        });
    });
}

- (void)writeMediaNamed:(NSString *)name channelsBase64:(NSArray<NSString *> *)channels sampleRate:(double)sampleRate {
    NSMutableArray *chans = [NSMutableArray array];
    uint32_t frames = 0;
    for (NSString *b in channels) {
        NSData *d = [[NSData alloc] initWithBase64EncodedString:b options:NSDataBase64DecodingIgnoreUnknownCharacters];
        if (!d) continue;
        uint32_t f = (uint32_t)(d.length / sizeof(float));
        frames = chans.count == 0 ? f : MIN(frames, f);
        [chans addObject:d];
    }
    if (!chans.count || !frames) { [self hostLog:@"[media] could not write %@: no data", name]; return; }
    [self writeMediaNamed:name channels:chans frames:frames sampleRate:sampleRate > 0 ? sampleRate : [self sampleRate]];
}

// Main thread. Adopts declarations published by the last compile.
- (void)pollEngineDecls {
    JSEParamDecl fresh[JSE_MAX_PARAMS];
    bool valuesChanged = false;
    if (!JSEngineCopyParamDecls(_engine, fresh, &valuesChanged)) return;
    BOOL treeChanged = memcmp(fresh, _decls, sizeof(fresh)) != 0;
    uint64_t redeclared = 0;   // the slots whose declaration changed
    if (treeChanged) {
        for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++)
            if (memcmp(&fresh[i], &_decls[i], sizeof(JSEParamDecl)) != 0) redeclared |= 1ull << i;
        memcpy(_decls, fresh, sizeof(_decls));
        _declsJSON = [UPAudioUnit jsonFromDecls:_decls];
        [self publishTree:[self buildTreeFromDecls:_decls]];
        _declsGeneration++;
    }
    [self rememberDecls];
    if (valuesChanged || treeChanged) {
        [self syncTreeFromEngine];
        [self willChangeValueForKey:@"allParameterValues"];
        [self didChangeValueForKey:@"allParameterValues"];
    }
    if (redeclared) [self nudgeSlots:redeclared];
}

// Live keeps the text under one of its sliders until the slider's value changes, so after a
// patch change a slot that sits where it sat (a switch at its first choice, a knob at its
// minimum, a slot no longer used) went on showing the previous patch's text. Nothing asks an
// AUv2 host to read text again, so every slot whose declaration changed is shown a hair off
// its position for a moment, then where it is: two value events, far enough apart that a
// host's listener doesn't merge them (auparams listens at 50 ms; Live's interval isn't
// known). The hair is in the tree's value provider, because a v2 host is given what the
// provider says, not the value that was set. The engine never sees it (treeSyncThread), a
// stepped parameter's text is the same a hair away, and -fullState ends it first. Live then
// shows the new text (seen by the user, Live 12 Lite).
- (void)nudgeSlots:(uint64_t)slots {
    NSUInteger generation = _declsGeneration;
    __weak UPAudioUnit *weakSelf = self;
    void (^send)(BOOL) = ^(BOOL away) {
        UPAudioUnit *s = weakSelf;
        if (!s) return;
        BOOL current = s->_declsGeneration == generation;   // replaced again: that tree's nudge follows
        if (away && !current) return;
        atomic_store(&s->_rs->nudged, away ? slots : 0);
        if (!current) return;
        float values[JSE_MAX_PARAMS];
        JSEngineCopyParamValues(s->_engine, values);
        AUParameterTree *tree = s.parameterTree;
        atomic_store(&s->_rs->treeSyncThread, (uintptr_t)pthread_self());
        for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++) {
            if (!(slots >> i & 1)) continue;
            float at = JSEParamToPosition(&s->_decls[i], values[i]);   // where it is now (a knob may have moved since)
            [[tree parameterWithAddress:i] setValue:!away ? at : at < 0.5f ? at + 0.002f : at - 0.002f originator:nil];
        }
        atomic_store(&s->_rs->treeSyncThread, 0);
    };
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.4 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{ send(YES); });
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.7 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{ send(NO); });
}

// The engine owns the values (a compile sets defaults and carries values by name on the
// render thread); a rebuilt tree's parameters start at 0. The base class's fullState and the
// host read the tree, so it gets the engine's values — otherwise a project saves zeros and
// restores every knob at its minimum (a synth with its cutoff and release at the bottom).
- (void)syncTreeFromEngine {
    float values[JSE_MAX_PARAMS];
    JSEngineCopyParamValues(_engine, values);
    AUParameterTree *tree = self.parameterTree;
    atomic_store(&_rs->treeSyncThread, (uintptr_t)pthread_self());
    for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++) {   // unused slots too: the engine puts them at 0 on every compile
        AUParameter *p = [tree parameterWithAddress:i];
        if (!p) continue;
        // The tree holds positions. One that already means this value stays where the host
        // put it (a stepped parameter: anywhere in its step), so nothing is announced twice.
        float at = p.value, want = JSEParamToPosition(&_decls[i], values[i]);
        if (at == want || (at >= 0 && at <= 1 && JSEParamFromPosition(&_decls[i], at) == values[i])) continue;
        [p setValue:want originator:nil];
    }
    atomic_store(&_rs->treeSyncThread, 0);
}

- (void)copyParamValues:(float *)out {
    JSEngineCopyParamValues(_engine, out);
}

- (void)setParamValue:(float)value atIndex:(NSUInteger)index gesture:(NSString *)gesture {
    if (index >= JSE_MAX_PARAMS) return;
    const JSEParamDecl *d = &_decls[index];
    if (d->used) value = value < d->min ? d->min : value > d->max ? d->max : value;
    BOOL begin = [gesture isEqualToString:@"begin"], end = [gesture isEqualToString:@"end"];
    float before = JSEngineGetParamValue(_engine, (uint32_t)index);
    JSEngineSetParamValue(_engine, (uint32_t)index, value);
    // A touch or a release by itself reaches an AUv2 host as a gesture with no value, so a
    // click that sets a value (a switch, the first point of a drag) was never recorded: the
    // value goes as its own event, between the two.
    AUParameter *p = [self.parameterTree parameterWithAddress:(AUParameterAddress)index];
    if (!p) return;
    uint64_t now = mach_absolute_time();
    atomic_store(&_rs->treeSyncThread, (uintptr_t)pthread_self());   // the engine has it: the tree's observer stays out
    float from = JSEParamToPosition(d, before), to = JSEParamToPosition(d, value);   // the host's numbers are positions
    if (begin) [p setValue:from originator:nil atHostTime:now eventType:AUParameterAutomationEventTypeTouch];
    if (!end || value != before) [p setValue:to originator:nil atHostTime:now eventType:AUParameterAutomationEventTypeValue];
    if (end) [p setValue:to originator:nil atHostTime:now eventType:AUParameterAutomationEventTypeRelease];
    atomic_store(&_rs->treeSyncThread, 0);
}

- (void)queueMIDIStatus:(uint8_t)status data1:(uint8_t)data1 data2:(uint8_t)data2 {
    if (!_rs || !_rs->engine) return;
    uint8_t bytes[3] = { status, (uint8_t)(data1 & 0x7f), (uint8_t)(data2 & 0x7f) };
    uint8_t type = status & 0xf0;
    uint32_t len = (type == 0xC0 || type == 0xD0) ? 2 : 3;
    JSEngineQueueMIDI(_rs->engine, bytes, len);
}

#pragma mark - Preset / project persistence

// The host's "present preset": Logic sets it on Save As / when loading a user
// preset and expects us to keep it and report it back (otherwise the header
// says "untitled"). We have no factory presets; every preset is a user preset
// whose contents are the fullState.
- (AUAudioUnitPreset *)currentPreset {
    return _currentPreset;
}

- (void)setCurrentPreset:(AUAudioUnitPreset *)currentPreset {
    _currentPreset = currentPreset;
    [self hostLog:@"[host] preset → %@ (#%ld)", currentPreset.name ?: @"(nil)", (long)currentPreset.number];
}

// Hosts pass MPE (one note per channel, with per-note bend/pressure/CC 74) only
// to audio units that say so. What we do with it is up to the library's Synth.
- (BOOL)supportsMPE { return YES; }

- (NSArray<AUAudioUnitPreset *> *)factoryPresets {
    return @[];
}

- (NSDictionary<NSString *, id> *)fullState {
    atomic_store(&_rs->nudged, 0);   // never save a position a hair off (-nudgeSlots:)
    [self syncTreeFromEngine];
    NSMutableDictionary *state = [[super fullState] mutableCopy]    // includes parameter values
        ?: [NSMutableDictionary dictionary];
    state[kFullStateVersionKey] = @(kFullStateVersion);
    NSString *src = self.sourceCode;
    if (src) state[kFullStateSourceKey] = src;
    state[kFullStateParamDeclsKey] = _declsJSON ?: @"[]";
    if (_currentPreset.name.length) state[kFullStatePresetNameKey] = _currentPreset.name;
    if (_files.linkedPatch) state[kFullStatePatchFileKey] = _files.linkedPatch;
    if (_files.available) state[kFullStateLibraryKey] = [_files.library.ref dictionaryWithName:_files.library.name];
    NSString *chat = self.chatStateJSON;
    if (chat.length) state[kFullStateChatKey] = chat;
    return state;
}

- (void)setFullState:(NSDictionary<NSString *, id> *)fullState {
    NSString *presetName = fullState[kFullStatePresetNameKey];
    if ([presetName isKindOfClass:[NSString class]] && presetName.length) {
        AUAudioUnitPreset *p = [[AUAudioUnitPreset alloc] init];
        p.name = presetName;
        p.number = -1;
        _currentPreset = p;
    }
    // 1. Ranges first: the saved values are positions along them (state version 3; before,
    //    the values themselves, which the base class clamps to the tree's ranges).
    id version = fullState[kFullStateVersionKey];
    BOOL positions = [version isKindOfClass:[NSNumber class]] && [version integerValue] >= 3;
    JSEParamDecl restored[JSE_MAX_PARAMS];
    BOOL haveDecls = [UPAudioUnit decls:restored fromJSON:fullState[kFullStateParamDeclsKey]];
    BOOL newDecls = haveDecls && memcmp(restored, _decls, sizeof(restored)) != 0;
    if (newDecls) {
        memcpy(_decls, restored, sizeof(_decls));
        _declsJSON = [UPAudioUnit jsonFromDecls:_decls];
        _declsGeneration++;
    }
    // 2. Values → implementorValueObserver → engine slots.
    if (positions) {
        if (newDecls) [self publishTree:[self buildTreeFromDecls:_decls]];
        [super setFullState:fullState];
    } else {   // an older state, read through a tree like the one it was saved from
        self.parameterTree = [self buildLegacyTreeFromDecls:_decls];
        [super setFullState:fullState];
        [self publishTree:[self buildTreeFromDecls:_decls]];
        [self syncTreeFromEngine];
    }
    // Version 1 saved 0 for every knob the user never touched (the tree wasn't kept in step with
    // the engine), restored as each range's bottom: a synth with its cutoff and release at the
    // minimum, all but silent. A knob sitting exactly where 0 clamps to takes its default.
    if (haveDecls && (![version isKindOfClass:[NSNumber class]] || [version integerValue] < 2)) {
        NSMutableArray *names = [NSMutableArray array];
        for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++) {
            const JSEParamDecl *d = &_decls[i];
            if (!d->used) continue;
            float zero = 0 < d->min ? d->min : 0 > d->max ? d->max : 0;
            if (JSEngineGetParamValue(_engine, i) != zero || zero == d->def) continue;
            JSEngineSetParamValue(_engine, i, d->def);
            [names addObject:[NSString stringWithUTF8String:d->name] ?: @"?"];
        }
        if (names.count) [self hostLog:@"[host] an older project: %@ restored at %@ default%@",
                                       [names componentsJoinedByString:@", "], names.count == 1 ? @"its" : @"their", names.count == 1 ? @"" : @"s"];
        [self syncTreeFromEngine];
    }
    // 3. Source, with the restored names seeded so the first compile keeps the
    //    restored values instead of applying defaults. If the project was
    //    linked to a patch file that still exists, the file wins (that's the
    //    point of linking); otherwise the embedded source is used.
    NSString *src = fullState[kFullStateSourceKey];
    NSString *patch = fullState[kFullStatePatchFileKey];
    NSString *newLink = nil;
    if ([patch isKindOfClass:[NSString class]] && _files.available && [UPFileSync isValidPatchPath:patch]) {
        NSString *fileSrc = [_files readPatch:patch];
        if (fileSrc) {
            newLink = patch;
            if (![fileSrc isEqualToString:src]) [self hostLog:@"[files] %@ differs from the project's copy \xE2\x80\x94 using the file", [UPFileSync displayPathForPatch:patch]];
            src = fileSrc;
        } else {
            [self hostLog:@"[files] %@ not found \xE2\x80\x94 using the project's copy, unlinked", [UPFileSync displayPathForPatch:patch]];
        }
    }
    if (_files.available && !UPSameString(newLink, _files.linkedPatch)) {
        _files.linkedPatch = newLink;   // a state without a link unlinks
        void (^h)(void) = self.patchListChangedHandler;
        if (h) UPOnMain(h);
    }
    NSString *chat = fullState[kFullStateChatKey];
    self.chatStateJSON = [chat isKindOfClass:[NSString class]] ? chat : nil;
    // The library: the patch's own `// @library:` line wins; else the project's `library`;
    // else (a project from before library folders) its `libraryFile`, or default.js, through
    // the migration's mapping; else the current default.
    if (_files.available) {
        BOOL hasLine = NO;
        UPLibraryRef *ref = [self refInSource:[src isKindOfClass:[NSString class]] ? src : nil hasLine:&hasLine];
        if (!hasLine) {
            id saved = fullState[kFullStateLibraryKey];
            if (saved) ref = [UPLibraryRef refFromObject:saved];
            else {
                NSString *old = fullState[kFullStateLegacyLibraryKey];
                ref = [UPLibraryMigration mappingInRoot:_files.folderURL][[old isKindOfClass:[NSString class]] ? old : @"default.js"];
            }
        }
        [self useLibraryRef:ref why:@"as the project says"];
    }
    if ([src isKindOfClass:[NSString class]] && src.length > 0) {
        @synchronized (self) {
            _sourceCodeStorage = [src copy];
        }
        JSEngineSetPendingSourceWithDecls(_engine, src.UTF8String, haveDecls ? _decls : NULL);
        // Tell a page that is already up (Live shows the view before it restores the state):
        // it would keep showing the project's old copy, and its ui() realm would run it.
        void (^sh)(NSString *) = self.sourceRestoredHandler;
        if (sh) { NSString *restored = src; UPOnMain(^{ sh(restored); }); }
    }
}

#pragma mark - Buses

- (AUAudioUnitBusArray *)inputBusses  { return _inputBusArray; }
- (AUAudioUnitBusArray *)outputBusses { return _outputBusArray; }

// The channel configurations hosts may offer (pairs of input/output counts).
// Without this Logic's submenu guesses "Mono" only. The JS side reads the real
// configuration through inputs.length / outputs.length.
- (NSArray<NSNumber *> *)channelCapabilities {
    if (!_inputBus) {
        return @[ @0, @2,  @0, @1 ];                       // instrument: stereo or mono out
    }
    return @[ @2, @2,  @1, @1,  @1, @2 ];                  // effect: stereo, mono, mono→stereo
}

- (BOOL)supportsChannels:(NSUInteger)in out:(NSUInteger)out {
    NSArray<NSNumber *> *caps = self.channelCapabilities;
    for (NSUInteger i = 0; i + 1 < caps.count; i += 2) {
        if (caps[i].unsignedIntegerValue == in && caps[i + 1].unsignedIntegerValue == out) return YES;
    }
    return NO;
}

// Per-bus check: float, non-interleaved, one or two channels.
- (BOOL)shouldChangeToFormat:(AVAudioFormat *)format forBus:(AUAudioUnitBus *)bus {
    if (format.commonFormat != AVAudioPCMFormatFloat32 || format.isInterleaved) return NO;
    NSUInteger ch = format.channelCount;
    return ch == 1 || ch == 2;
}

#pragma mark - View configurations (free resizing)

// How Logic sizes AUv3 views (measured, Sept 2026): it offers "0x0" (= the
// plug-in's own preferred size) plus fixed 4:3 sizes (1024x768, 1366x1024).
// If we accept only 0x0, the window is fixed at our preferred size and the
// window corner merely zooms the view; preferredContentSize changes after
// creation are ignored. If we also accept the fixed sizes, Logic lets the user
// drag the window freely between them, interpolating — locked to 4:3, but a
// real resize (our view re-lays out). The latter is the better deal, so we
// accept everything. The page is a flex layout and is fine at any size.
- (NSIndexSet *)supportedViewConfigurations:(NSArray<AUAudioUnitViewConfiguration *> *)availableViewConfigurations {
    NSMutableArray *desc = [NSMutableArray array];
    for (AUAudioUnitViewConfiguration *c in availableViewConfigurations) {
        [desc addObject:[NSString stringWithFormat:@"%gx%g%@", c.width, c.height, c.hostHasController ? @" (host controller)" : @""]];
    }
    [self hostLog:@"[host] offers view configurations: %@ — accepting all", [desc componentsJoinedByString:@", "]];
    return [NSIndexSet indexSetWithIndexesInRange:NSMakeRange(0, availableViewConfigurations.count)];
}

- (void)selectViewConfiguration:(AUAudioUnitViewConfiguration *)viewConfiguration {
    CGSize size = CGSizeMake(viewConfiguration.width, viewConfiguration.height);
    void (^handler)(CGSize) = self.viewSizeHandler;
    if (!handler) return;
    if (NSThread.isMainThread) handler(size);
    else dispatch_async(dispatch_get_main_queue(), ^{ handler(size); });
}

#pragma mark - Render resources

- (BOOL)allocateRenderResourcesAndReturnError:(NSError **)outError {
    uint32_t inChans  = _inputBus ? (uint32_t)_inputBus.format.channelCount : 0;
    uint32_t outChans = (uint32_t)_outputBus.format.channelCount;
    if (![self supportsChannels:inChans out:outChans]) {
        if (outError) {
            *outError = [NSError errorWithDomain:NSOSStatusErrorDomain
                                            code:kAudioUnitErr_FormatNotSupported
                                        userInfo:@{ NSLocalizedDescriptionKey:
                                            [NSString stringWithFormat:@"%u in / %u out is not a supported channel configuration", inChans, outChans] }];
        }
        return NO;
    }
    if (![super allocateRenderResourcesAndReturnError:outError]) return NO;

    double sampleRate = _outputBus.format.sampleRate;
    uint32_t maxFrames = (uint32_t)self.maximumFramesToRender;
    if (inChans  > JSE_MAX_CHANNELS) inChans  = JSE_MAX_CHANNELS;
    if (outChans > JSE_MAX_CHANNELS) outChans = JSE_MAX_CHANNELS;

    JSEngineAllocate(_engine, sampleRate, maxFrames, inChans, outChans);
    _rs->inChans = inChans;
    _rs->outChans = outChans;
    _rs->maxFrames = maxFrames;
    return YES;
}

- (void)deallocateRenderResources {
    JSEngineDeallocate(_engine);
    _rs->maxFrames = 0;
    [super deallocateRenderResources];
}

#pragma mark - Render

- (AUInternalRenderBlock)internalRenderBlock {
    // Capture only the C struct — no ObjC messaging on the render thread.
    RenderState *rs = _rs;

    return ^AUAudioUnitStatus(AudioUnitRenderActionFlags *actionFlags,
                              const AudioTimeStamp *timestamp,
                              AUAudioFrameCount frameCount,
                              NSInteger outputBusNumber,
                              AudioBufferList *outputData,
                              const AURenderEvent *realtimeEventListHead,
                              AURenderPullInputBlock pullInputBlock) {
        JSEngine *engine = rs->engine;
        if (rs->maxFrames == 0) return kAudioUnitErr_Uninitialized;
        if (frameCount > rs->maxFrames) return kAudioUnitErr_TooManyFramesToProcess;

        // ---- Events: MIDI into the shared Uint8Array; parameters into the slots ----
        JSEngineClearMIDI(engine);
        JSEngineDrainQueuedMIDI(engine);   // the plug-in's own UI (keyboard widget), at frame 0
        for (const AURenderEvent *event = realtimeEventListHead;
             event != NULL; event = event->head.next) {
            if (event->head.eventType == AURenderEventMIDI) {
                const AUMIDIEvent *midi = &event->MIDI;
                int64_t now = (int64_t)timestamp->mSampleTime;
                int64_t when = midi->eventSampleTime;
                uint32_t offset = 0;
                if (when > now && frameCount > 0) {
                    int64_t d = when - now;
                    offset = (d >= (int64_t)frameCount) ? frameCount - 1 : (uint32_t)d;
                }
                JSEnginePushMIDI(engine, offset, midi->data, midi->length);
            } else if (event->head.eventType == AURenderEventParameter ||
                       event->head.eventType == AURenderEventParameterRamp) {
                // Host automation arrives here. Ramps: take the target; JS
                // smooths per sample via param.next().
                const AUParameterEvent *pe = &event->parameter;
                if (pe->parameterAddress < JSE_MAX_PARAMS) {   // a position, 0..1 → the patch's units
                    uint32_t a = (uint32_t)pe->parameterAddress;
                    uint32_t w = atomic_load_explicit(&rs->scalesInUse, memory_order_relaxed) & 1;
                    float v = JSEParamValueAt(atomic_load_explicit(&rs->scales[w][a].used, memory_order_relaxed),
                                              atomic_load_explicit(&rs->scales[w][a].min, memory_order_relaxed),
                                              atomic_load_explicit(&rs->scales[w][a].max, memory_order_relaxed),
                                              atomic_load_explicit(&rs->scales[w][a].step, memory_order_relaxed),
                                              atomic_load_explicit(&rs->scales[w][a].curve, memory_order_relaxed), pe->value);
                    JSEngineSetParamValue(engine, a, v);
                }
            }
        }

        // ---- Input: pull directly into the engine's stable buffers ----
        bool haveInput = false;
        if (pullInputBlock != NULL && rs->inChans > 0) {
            AudioBufferList *abl = rs->pullABL;
            abl->mNumberBuffers = rs->inChans;
            for (UInt32 ch = 0; ch < rs->inChans; ch++) {
                abl->mBuffers[ch].mNumberChannels = 1;
                abl->mBuffers[ch].mDataByteSize = frameCount * sizeof(float);
                abl->mBuffers[ch].mData = JSEngineInputChannel(engine, ch);
            }
            AudioUnitRenderActionFlags pullFlags = 0;
            AUAudioUnitStatus err = pullInputBlock(&pullFlags, timestamp,
                                                   frameCount, 0, abl);
            if (err == noErr) {
                haveInput = true;
                // Defensive: if the upstream swapped in its own pointers,
                // copy back into our stable buffers.
                for (UInt32 ch = 0; ch < rs->inChans; ch++) {
                    float *dst = JSEngineInputChannel(engine, ch);
                    void *src = abl->mBuffers[ch].mData;
                    if (src != NULL && src != dst) {
                        memcpy(dst, src, frameCount * sizeof(float));
                    }
                }
            }
        }
        if (!haveInput) {
            JSEngineZeroInputs(engine, frameCount);
        }

        // ---- Run user JS ----
        JSEngineZeroOutputs(engine, frameCount);
        // The heartbeat: only a block that really runs counts (a host may keep
        // ticking a switched-off plug-in whose resources it released).
        atomic_store_explicit(&rs->lastRender, mach_absolute_time(), memory_order_relaxed);
        bool ok = JSEngineProcess(engine, frameCount);
        if (!ok) {
            // process() failed or isn't compiled yet: guarantee silence even
            // if it partially wrote before throwing.
            JSEngineZeroOutputs(engine, frameCount);
        }

        // ---- Output: hand the host our pointers, or copy if it insists ----
        if (rs->outChans == 0) {
            for (UInt32 ch = 0; ch < outputData->mNumberBuffers; ch++) {
                if (outputData->mBuffers[ch].mData) {
                    memset(outputData->mBuffers[ch].mData, 0, frameCount * sizeof(float));
                }
            }
            *actionFlags |= kAudioUnitRenderAction_OutputIsSilence;
            return noErr;
        }
        for (UInt32 ch = 0; ch < outputData->mNumberBuffers; ch++) {
            UInt32 srcCh = (ch < rs->outChans) ? ch : rs->outChans - 1;
            float *src = JSEngineOutputChannel(engine, srcCh);
            outputData->mBuffers[ch].mDataByteSize = frameCount * sizeof(float);
            if (outputData->mBuffers[ch].mData == NULL) {
                outputData->mBuffers[ch].mData = src;          // zero-copy
            } else if (outputData->mBuffers[ch].mData != src) {
                memcpy(outputData->mBuffers[ch].mData, src,
                       frameCount * sizeof(float));            // one small copy
            }
        }
        return noErr;
    };
}

@end
