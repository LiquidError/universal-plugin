//
//  UPLibraries.h
//  UniversalPlugin
//
//  Library folders. In ~/Music/Universal Plug-In/:
//
//      libraries/<uuid>/                yours: live, editable, followed
//      library-versions/<id>/<fp>/      frozen: read-only, pinned (id = "default" or a uuid)
//
//  A library folder holds name.txt (what the UI calls it), library.js (the code), the
//  starters new-sound.js / new-synth.js / new-effect.js ({{name}} = the new patch's name),
//  examples/ (its Examples menu), README.md (optional) and, on a frozen version only,
//  origin.txt. A version's fingerprint is UPFingerprint.h's; folders are named by its first 12
//  hex digits.
//
//  A patch names its library in its leading comments:
//      // @library: default 8be41f07a9c2 (Default)
//      // @library: 3f2a9c1e-5b7d-4e0a-9c41-2d8f6a1b3c55 (My library)
//  the name in parentheses is for people and ignored. Yours are written without a
//  fingerprint (followed), frozen ones with it (pinned). See -resolve: for the rules.
//
//  Foundation only (no AppKit, no AVFoundation): Tools/migrate links it. Main thread.
//

#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

extern NSString *const UPDefaultLibraryId;   // "default"

// What a patch (or a project) asks for: an id, and a fingerprint or nil (follow).
@interface UPLibraryRef : NSObject <NSCopying>
@property (nonatomic, readonly) NSString *ident;
@property (nonatomic, readonly, nullable) NSString *fingerprint;
+ (instancetype)refWithId:(NSString *)ident fingerprint:(nullable NSString *)fingerprint;
// {id, fp?} as saved in a project (`name` is ignored); nil if it isn't one.
+ (nullable instancetype)refFromObject:(nullable id)object;
- (NSDictionary *)dictionaryWithName:(nullable NSString *)name;
@end

// What runs: the folder, and the ref a patch on it should carry.
@interface UPResolvedLibrary : NSObject
@property (nonatomic, readonly) UPLibraryRef *ref;    // yours: {id, nil}; frozen: {id, fp}
@property (nonatomic, readonly) NSURL *folder;
@property (nonatomic, readonly) NSString *name;
@property (nonatomic, readonly) BOOL yours;           // in libraries/
@property (nonatomic, readonly) BOOL editable;        // yours (and, in a Debug build, the current default)
@property (nonatomic, readonly, nullable) NSString *origin;   // origin.txt of a frozen version
// Set when the patch asked for something that isn't here ("asks for a version of the default
// library this plug-in doesn't have — using the current one"); for the status chip and log.
@property (nonatomic, readonly, nullable) NSString *note;
@property (nonatomic, readonly) NSURL *codeURL;       // folder/library.js
@property (nonatomic, readonly) NSURL *examplesURL;   // folder/examples
- (BOOL)isSameLibraryAs:(nullable UPResolvedLibrary *)other;   // same folder
@end

@interface UPLibraries : NSObject

@property (nonatomic, readonly) NSURL *librariesURL;          // libraries/
@property (nonatomic, readonly) NSURL *versionsURL;           // library-versions/
@property (nonatomic, readonly, nullable) NSString *defaultFingerprint;   // the shipped default's (12 hex)
@property (nonatomic, readonly) NSArray<NSString *> *notes;    // what -init did, for the log

// root: ~/Music/Universal Plug-In. bundledDefault: the bundle's default-library/ (installed as
// library-versions/default/<fp>/ if it isn't there). emptyLibrary: what New library… copies.
- (instancetype)initWithRoot:(NSURL *)root bundledDefault:(nullable NSURL *)bundledDefault
                emptyLibrary:(nullable NSURL *)emptyLibrary;

// nil = the current default. Rules:
//   default             the current default
//   default <fp>        that version; missing → the current default, with a note
//   <uuid>, yours       libraries/<uuid>/
//   <uuid> <fp>         yours whose fingerprint is <fp> now → the live one;
//                       else library-versions/<uuid>/<fp>/;
//                       else yours (note: changed since), else that id's newest version (note)
//   <uuid>, not yours   that id's newest version (note)
//   anything missing    the current default (note)
- (UPResolvedLibrary *)resolve:(nullable UPLibraryRef *)ref;

// The library menu: yours (by name), then the default, then the other frozen libraries
// (their newest version's name). [{id, name, yours: BOOL}]
- (NSArray<NSDictionary *> *)listing;
// What picking an id in the menu means: yours → live; default → the current one; another
// frozen id → its newest version. nil if there is no such library.
- (nullable UPLibraryRef *)refForPicking:(NSString *)ident;

// A new library of yours from the empty library, named `name`. Returns its id.
- (nullable NSString *)createLibraryNamed:(NSString *)name;
// A library of yours with the files of `lib` (less name.txt and origin.txt), named `name`.
- (nullable NSString *)copyLibrary:(UPResolvedLibrary *)lib named:(NSString *)name;
// A library of yours with this code and the default's starters (the migration).
- (nullable NSString *)createLibraryNamed:(NSString *)name code:(NSString *)code;
- (BOOL)renameLibrary:(NSString *)ident to:(NSString *)name;
// Yours only: the folder moves to backups/deleted libraries/. YES when it's gone.
- (BOOL)deleteLibrary:(NSString *)ident;
- (nullable NSString *)liveFingerprintOf:(NSString *)ident;

// A name people give a library: trimmed, 1..60 characters, no control characters. nil if not.
+ (nullable NSString *)cleanName:(nullable NSString *)name;
+ (BOOL)isLibraryId:(nullable NSString *)s;      // "default" or a lowercase uuid
+ (BOOL)isFingerprint:(nullable NSString *)s;    // 12 lowercase hex digits

// The `// @library:` line in a source's leading comments. Returns its ref, or nil. A line from
// before library folders (`// @library: name.js`) returns nil and sets *legacyName.
+ (nullable UPLibraryRef *)refInSource:(nullable NSString *)source legacyName:(NSString *_Nullable *_Nullable)legacyName;
// The line a patch on `lib` carries: "// @library: <id>[ <fp>] (<name>)".
+ (NSString *)stampLineFor:(UPResolvedLibrary *)lib;
// The source with `line` as its first line; an @library line it already had among its
// leading lines is removed — what the page does at a save.
+ (NSString *)source:(NSString *)source withStampLine:(NSString *)line;

@end

NS_ASSUME_NONNULL_END
