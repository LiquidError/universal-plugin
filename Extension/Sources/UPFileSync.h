//
//  UPFileSync.h
//  UniversalPlugin
//
//  The user's folder: ~/Music/Universal Plug-In/
//      libraries/, library-versions/   library folders (UPLibraries); each instance runs one,
//                        `library`, whose examples/ is the Examples menu
//      patches/*.js      patch files an instance can be linked to
//      media/*           audio files a patch reads with media(name) and writes with media.write
//      history/          snapshots before a change
//
//  Creates the folder on first use (migrating library/ and examples/ from before library
//  folders, UPLibraryMigration), and watches it so external edits reach the running plug-in.
//  Main thread only; callbacks arrive on the main queue.
//

#import <Foundation/Foundation.h>
#import "UPLibraries.h"

NS_ASSUME_NONNULL_BEGIN

@interface UPFileSync : NSObject

@property (nonatomic, readonly) NSURL *folderURL;
@property (nonatomic, readonly) NSURL *patchesURL;
@property (nonatomic, readonly) NSURL *mediaURL;         // the media/ directory
@property (nonatomic, readonly) BOOL available;          // folder exists / could be created
@property (nonatomic, readonly, nullable) UPLibraries *libraries;   // nil if not available
// What -init did (the default installed, the migration), for the log.
@property (nonatomic, readonly) NSArray<NSString *> *notes;

// "name.js" inside patches/, "examples/name.js" inside the library's examples/ (the Debug
// build links examples so Save writes them), or nil. Setting it starts watching that file.
@property (nonatomic, copy, nullable) NSString *linkedPatch;

// What this instance asks for (nil = the current default). Setting it re-resolves `library`;
// the caller applies the switch (no callback).
@property (nonatomic, copy, nullable) UPLibraryRef *libraryRef;
// What runs. Never nil while available.
@property (nonatomic, readonly, nullable) UPResolvedLibrary *library;

// The library in use changed on disk: its code, or the folder it resolves to (a library
// deleted or added). source = its library.js ("" if none).
@property (nonatomic, copy, nullable) void (^onLibraryChanged)(NSString *source);
// The library menu (UPLibraries -listing) changed: a library added, removed or renamed.
@property (nonatomic, copy, nullable) void (^onLibraryListChanged)(void);
// The linked patch changed on disk (nil = removed).
@property (nonatomic, copy, nullable) void (^onLinkedPatchChanged)(NSString *_Nullable source);
// patches/ listing changed.
@property (nonatomic, copy, nullable) void (^onPatchListChanged)(NSArray<NSString *> *names);
// examples/ listing (or a title) changed.
@property (nonatomic, copy, nullable) void (^onExampleListChanged)(void);
// media/ changed: the listing (names) and the files whose contents changed since last time.
@property (nonatomic, copy, nullable) void (^onMediaChanged)(NSArray<NSString *> *names, NSArray<NSString *> *changed);

// bundledDefault: the bundle's default-library/ (installed as a frozen version);
// emptyLibrary: what New library… copies.
- (instancetype)initWithBundledDefault:(nullable NSURL *)bundledDefault emptyLibrary:(nullable NSURL *)emptyLibrary;

- (nullable NSString *)readLibrary;                       // library.js of `library`
// Writes library.js of `library` if it's editable. Our own writes don't re-trigger.
- (BOOL)writeLibrarySource:(NSString *)source;
// Re-reads the library listing and the code of `library` now (after a create/copy/delete).
- (void)libraryFoldersChanged;
// Deleting a patch moves it into history/<stem>/ (a version like any other: a new file of
// the same name lists it under Versions…). YES when the file is gone.
- (BOOL)deletePatch:(NSString *)name;

- (NSArray<NSString *> *)patchNames;                      // sorted "name.js"
- (nullable NSString *)readPatch:(NSString *)name;
- (BOOL)writePatch:(NSString *)name source:(NSString *)source;   // our own writes don't re-trigger
// (readPatch/writePatch also take "examples/name.js".)

// The library's examples/: [{name: "05-delay.js", title: "simple delay effect"}, …] in file name order.
- (NSArray<NSDictionary<NSString *, NSString *> *> *)examples;
// Every other library's examples, so the menu never comes up empty because of the library a
// patch is on: [{id, name, examples: [{name, title}]}] in the library menu's order, those
// without examples left out. Picking one switches to that library (refForPicking:).
- (NSArray<NSDictionary *> *)otherExamples;
- (nullable NSString *)readExample:(NSString *)name;
// The menu title of an example: its first `//` line, cut at " — ", without a final "." —
// the file name (no .js) if there is none.
+ (NSString *)titleOfExample:(nullable NSString *)source name:(NSString *)name;
/// What a patch needs from the component: "midi", "audio", "midi audio" or "" (read from its code).
+ (NSString *)needsOfSource:(nullable NSString *)source;
+ (NSString *)examplesPrefix;                             // "examples/"
// "x.js" or "examples/x.js".
+ (BOOL)isValidPatchPath:(NSString *)path;
// For messages: "patches/x.js" or "examples/x.js".
+ (NSString *)displayPathForPatch:(NSString *)path;

+ (BOOL)isValidFileName:(NSString *)name;                 // "name.js", no paths, 4..80 chars

// media/: every regular file (sorted), decoded with AVAudioFile, written as 32-bit float WAV.
- (NSArray<NSString *> *)mediaNames;
+ (BOOL)isValidMediaName:(NSString *)name;                // no paths, not hidden, 1..120 chars
// Decodes media/<name> into one NSData of floats per channel. nil + *error on failure.
- (nullable NSArray<NSData *> *)readMedia:(NSString *)name frames:(uint32_t *)frames sampleRate:(double *)sampleRate error:(NSString *_Nullable *_Nullable)error;
// Any thread (the callers' media queue); the listing callback is delivered on the main queue.
- (BOOL)writeMedia:(NSString *)name channels:(NSArray<NSData *> *)channels frames:(uint32_t)frames sampleRate:(double)sampleRate error:(NSString *_Nullable *_Nullable)error;

// history/<stem>/<timestamp>.js — a copy of the file as it is now, before a change
// (Claude's edits, reverts). Newest 50 per file are kept. Returns the copy's path,
// or nil if there is no such file. Stems: "<patch stem>" and "library-<id>".
- (nullable NSString *)snapshotPatch:(NSString *)name;
- (nullable NSString *)snapshotLibrary;                   // library.js of `library`
// The saved versions of a file, newest first ("2026-09-25T14-03-22.123.js").
- (NSArray<NSString *> *)versionsForStem:(NSString *)stem;
- (nullable NSString *)readVersion:(NSString *)version forStem:(NSString *)stem;
+ (NSString *)stemForPatch:(NSString *)name;
+ (NSString *)stemForLibrary:(UPResolvedLibrary *)library;

@end

NS_ASSUME_NONNULL_END
