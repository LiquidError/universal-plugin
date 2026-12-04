//
//  UPAudioUnit.h
//  UniversalPlugin
//

#import "UPLibraries.h"
#import <AudioToolbox/AudioToolbox.h>
#import "JSEngine.h"

NS_ASSUME_NONNULL_BEGIN

@interface UPAudioUnit : AUAudioUnit

// How many of the 64 parameter slots a host that lists parameters by itself (Ableton Live,
// when the plug-in is added to a track) is offered: 0, 8, 16 (the default), 32 or 64. Kept
// for every instance made from now on; `listedParameters` is what this instance was made with.
@property (class, nonatomic) NSUInteger listedParameterCount;
@property (nonatomic, readonly) NSUInteger listedParameters;

// Thread-safe. The current DSP source. Setting pushes the code to the engine;
// it takes effect at the top of the next render cycle (compile + init() on the
// render thread). Does NOT touch user defaults — use -saveSourceCode: for that.
@property (atomic, copy, nullable) NSString *sourceCode;

// A user-initiated save (⌘S / Run): sets sourceCode and remembers it as the
// starter source for new instances. Honors resetParamsOnNextSave.
- (void)saveSourceCode:(NSString *)sourceCode;

// Set by Reload (⌥⇧⌘S): the next save is a patch switch, so every parameter
// takes its default. Cleared by the save. Linking a file or picking an example
// switches immediately.
@property (nonatomic, assign) BOOL resetParamsOnNextSave;

// ⇧⌘S / Reset: throw the JS context away at the next render (fresh `state`,
// init() from scratch). Call before saveSourceCode: so both land together.
- (void)resetState;

// A patch switch (an example, a linked file): sets the source into a fresh
// context with every parameter at its default. Does not touch user defaults
// or the linked file.
- (void)switchToSourceCode:(NSString *)sourceCode;

// Set by the view controller. Called on the main thread when the host picks a
// view size (we accept every configuration the host offers, so the window can
// be resized freely instead of scaled proportionally).
@property (nonatomic, copy, nullable) void (^viewSizeHandler)(CGSize size);

// Set by the view controller. Diagnostic lines about host behavior (view
// configurations, presets) that end up in the plug-in's log pane.
@property (nonatomic, copy, nullable) void (^hostLogHandler)(NSString *line);

// Polled by the view controller (20 Hz). Returns YES when something changed.
// `library` is the library's error text, or "" when it loaded fine.
- (BOOL)copyStatus:(NSString *_Nullable *_Nonnull)status
           isError:(BOOL *)isError
           library:(NSString *_Nullable *_Nonnull)library
               log:(NSString *_Nullable *_Nonnull)log;
// Make the next -copyStatus report even if nothing changed (a page that just opened).
- (void)republishStatus;

// DSP load as a fraction of the audio time budget (recent, smoothed; peak).
- (void)getLoad:(float *)recent peak:(float *)peak;

// How long since the host last called the render block (huge if never). The
// host stops calling it when the plug-in is switched off (Logic's power
// button) or the track isn't rendering — then nothing compiles.
- (double)secondsSinceLastRender;

// Main thread. Parse-only checks that don't need the render thread: nil if
// the code parses, else the error text as the engine would report it.
- (nullable NSString *)syntaxErrorInSource:(NSString *)source;    // "compile error (dsp.js:N:C): …"
- (nullable NSString *)syntaxErrorInLibrary:(NSString *)source;   // "library error (library.js:N:C): …"

#pragma mark Files (~/Music/Universal Plug-In/)

// Names of patches/*.js, sorted. Empty if the folder isn't available.
@property (nonatomic, readonly) NSArray<NSString *> *patchNames;
// The file this instance is linked to ("name.js" in patches/, "examples/name.js"), or nil.
@property (nonatomic, readonly, nullable) NSString *linkedPatch;
// The Examples menu: [{name, title}] from the library's examples/ (the bundled default's if
// the folder is unavailable).
@property (nonatomic, readonly) NSArray<NSDictionary<NSString *, NSString *> *> *examples;
- (nullable NSString *)exampleSourceNamed:(NSString *)name;
// The other libraries' examples ([{id, name, examples}], UPFileSync's otherExamples), and
// loading one: the instance switches to that library first, then to the example.
@property (nonatomic, readonly) NSArray<NSDictionary *> *otherExamples;
- (nullable NSString *)exampleSourceNamed:(NSString *)name inLibrary:(nullable NSString *)ident;
// The folder path, for display. nil if unavailable.
@property (nonatomic, readonly, nullable) NSString *folderPath;

// Link to an existing patch file: its contents become the source (compiled
// with state kept). Returns the source, or nil if it couldn't be read.
- (nullable NSString *)linkPatchNamed:(NSString *)name;
// The library a source names in its `// @library:` line (none = the default) becomes this
// instance's library; the library handler tells the page. YES when that changed anything.
- (BOOL)adoptLibraryStampIn:(NSString *)source;
// Create patches/<name> with the given source and link to it.
- (BOOL)createPatchNamed:(NSString *)name source:(NSString *)source;
// What + New starts from: the library's starter of that kind (sound, synth, effect; anything
// else: what suits this component), titled `name` and naming the library. nil if the library
// has no starter of that kind.
- (nullable NSString *)newPatchSourceNamed:(NSString *)name kind:(NSString *)kind;
// Which starters the library has: {sound: YES, synth: NO, effect: YES}.
@property (nonatomic, readonly) NSDictionary<NSString *, NSNumber *> *starterKinds;
// The source with its `// @library:` line set to this instance's library (an example loaded
// into the editor, a new patch).
- (NSString *)sourceByStamping:(NSString *)source;
// Moves the file into history/ (see UPFileSync); the linked patch is unlinked first (its code
// stays).
- (BOOL)deletePatchNamed:(NSString *)name;
- (void)unlinkPatch;

// Called on the main thread when the linked file changed on disk (source is
// the new code, already compiling) or when the patch list changed.
@property (nonatomic, copy, nullable) void (^linkedSourceChangedHandler)(NSString *source);
/// The host restored a state (setFullState:) whose code differs from what the page may be
/// showing: a host that creates the view before restoring the state (Live) would otherwise
/// leave the page on the project's old copy while the engine runs the restored one.
@property (nonatomic, copy, nullable) void (^sourceRestoredHandler)(NSString *source);
@property (nonatomic, copy, nullable) void (^patchListChangedHandler)(void);

#pragma mark Media (~/Music/Universal Plug-In/media/)

// Names of the files in media/, sorted (any regular file; decoded on request).
@property (nonatomic, readonly) NSArray<NSString *> *mediaNames;
// Decode media/<name> for the page's UI realm (cached): completion on the main thread with
// {name, sampleRate, frames, channels: [base64 of float32 bytes…]} or {name, error}.
- (void)mediaDataNamed:(NSString *)name completion:(void (^)(NSDictionary *info))completion;
// Write media/<name> as a 32-bit float WAV from base64 float32 channels (the UI realm's write).
- (void)writeMediaNamed:(NSString *)name channelsBase64:(NSArray<NSString *> *)channels sampleRate:(double)sampleRate;
// Main thread: the listing changed (names) and these files' contents changed.
@property (nonatomic, copy, nullable) void (^mediaChangedHandler)(NSArray<NSString *> *names, NSArray<NSString *> *changed);

#pragma mark Library (library folders: UPLibraries)

// What runs (nil if the folder isn't available): its name, whether it's yours / editable.
@property (nonatomic, readonly, nullable) UPResolvedLibrary *library;
// The library menu: [{id, name, yours}] (UPLibraries -listing).
@property (nonatomic, readonly) NSArray<NSDictionary *> *libraryListing;
// Its library.js, for the editor ("" when there is none).
@property (nonatomic, readonly) NSString *librarySource;
// The `// @library:` line a patch on it carries.
@property (nonatomic, readonly) NSString *libraryStampLine;

// Pick a library from the menu (yours: live; default: the current one; another: its newest
// version) and load it: the context restarts, parameter values are kept by name.
- (BOOL)selectLibraryId:(NSString *)ident;
// New library…: an empty library of yours; Make my own copy: one with the files of the library
// in use. Either way this instance switches to it. Returns its id.
- (nullable NSString *)createLibraryNamed:(NSString *)name;
- (nullable NSString *)copyLibraryNamed:(NSString *)name;
- (BOOL)renameLibrary:(NSString *)ident to:(NSString *)name;
// Yours only; an instance on it goes to the default.
- (BOOL)deleteLibraryId:(NSString *)ident;
// A save from the library editor: writes library.js of the library in use and loads it.
// reload: parameters to their defaults as well. NO if it's frozen (nothing written).
- (BOOL)saveLibrarySource:(NSString *)source reload:(BOOL)reload;

// Called on the main thread when the library in use changed — on disk, or by
// a restored preset (source is the new code, already loading) — and when the
// library listing changed.
@property (nonatomic, copy, nullable) void (^libraryChangedHandler)(NSString *source);
@property (nonatomic, copy, nullable) void (^libraryListChangedHandler)(void);

#pragma mark Claude (the chat pane; see UPClaudeSession)

// The conversation and its settings, as JSON, saved with the project under
// `claudeChat`. Written by the session, read back when the window opens.
@property (atomic, copy, nullable) NSString *chatStateJSON;
// Another patch file, for Claude's read_patch tool. nil if it doesn't exist.
- (nullable NSString *)patchSourceNamed:(NSString *)name;
// Copies of the files as they are now, into history/ (nil if no file on disk).
- (nullable NSString *)snapshotLinkedPatch;
- (nullable NSString *)snapshotLibrary;
- (BOOL)isLibraryUnchanged:(NSString *)source;     // saving it would be a no-op
// Saved versions of the linked patch / the library in use, newest first; and one of them.
- (NSArray<NSString *> *)versionsOfFile:(NSString *)file;              // "patch" | "library"
- (nullable NSString *)versionSource:(NSString *)version ofFile:(NSString *)file;
// For the prompt: "instrument (aumu)" etc., and "48000 Hz, 0 in / 2 out".
@property (nonatomic, readonly) NSString *componentKind;
@property (nonatomic, readonly) NSString *formatDescription;

#pragma mark Parameters

// Bumps whenever the declared parameters (names/ranges) change. Main thread.
@property (nonatomic, readonly) NSUInteger paramDeclsGeneration;

// JSON array of the declared slots: [{i, name, min, max, def, step, curve, unit, choices}].
@property (nonatomic, readonly, copy) NSString *paramDeclsJSON;

// Current values of all JSE_MAX_PARAMS slots.
- (void)copyParamValues:(float *)out;
// The patch's probe slots (numbers for its UI), JSE_MAX_PROBES of them.
- (void)copyProbeValues:(float *)out;
// For the UI realm's globals.
@property (nonatomic, readonly) double sampleRate;
@property (nonatomic, readonly) NSUInteger inputChannels;
@property (nonatomic, readonly) NSUInteger outputChannels;

// From the plug-in's own UI. Goes through the AUParameter so the host sees it
// (and records automation). gesture: "begin" | "move" | "end" | nil.
- (void)setParamValue:(float)value atIndex:(NSUInteger)index gesture:(nullable NSString *)gesture;
// MIDI from the plug-in's own UI (the library's keyboard widget): reaches the patch's
// onMidi() at the start of the next block, like a note from the host.
- (void)queueMIDIStatus:(uint8_t)status data1:(uint8_t)data1 data2:(uint8_t)data2;

@end

NS_ASSUME_NONNULL_END
