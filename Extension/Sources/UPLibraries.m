//
//  UPLibraries.m
//  UniversalPlugin
//

#import "UPLibraries.h"
#import "UPFingerprint.h"
#include <sys/stat.h>

NSString *const UPDefaultLibraryId = @"default";

static NSString *UPReadText(NSURL *u) {
    return u ? [NSString stringWithContentsOfURL:u encoding:NSUTF8StringEncoding error:nil] : nil;
}

static NSString *UPFirstLine(NSString *s) {
    for (NSString *line in [s componentsSeparatedByCharactersInSet:NSCharacterSet.newlineCharacterSet]) {
        NSString *t = [line stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
        if (t.length) return t;
    }
    return nil;
}

// chmod every file under `dir` (directories keep theirs, so Finder can still clean up).
static void UPSetFilesWritable(NSURL *dir, BOOL writable) {
    NSDirectoryEnumerator *e = [NSFileManager.defaultManager enumeratorAtURL:dir includingPropertiesForKeys:@[NSURLIsRegularFileKey]
                                                                     options:0 errorHandler:nil];
    for (NSURL *u in e) {
        NSNumber *regular = nil;
        [u getResourceValue:&regular forKey:NSURLIsRegularFileKey error:nil];
        if (!regular.boolValue) continue;
        struct stat st;
        if (stat(u.fileSystemRepresentation, &st) != 0) continue;
        mode_t m = writable ? (st.st_mode | S_IWUSR) : (st.st_mode & ~(mode_t)(S_IWUSR | S_IWGRP | S_IWOTH));
        if (m != st.st_mode) chmod(u.fileSystemRepresentation, m);
    }
}

#pragma mark - UPLibraryRef

@implementation UPLibraryRef

+ (instancetype)refWithId:(NSString *)ident fingerprint:(NSString *)fingerprint {
    UPLibraryRef *r = [[self alloc] init];
    r->_ident = [ident copy];
    r->_fingerprint = [fingerprint copy];
    return r;
}

+ (instancetype)refFromObject:(id)object {
    if (![object isKindOfClass:[NSDictionary class]]) return nil;
    NSString *ident = object[@"id"], *fp = object[@"fp"];
    if (![UPLibraries isLibraryId:ident]) return nil;
    return [self refWithId:ident fingerprint:[UPLibraries isFingerprint:fp] ? fp : nil];
}

- (NSDictionary *)dictionaryWithName:(NSString *)name {
    NSMutableDictionary *d = [NSMutableDictionary dictionaryWithObject:_ident forKey:@"id"];
    if (_fingerprint) d[@"fp"] = _fingerprint;
    if (name) d[@"name"] = name;
    return d;
}

- (id)copyWithZone:(NSZone *)zone { return self; }   // immutable

- (BOOL)isEqual:(id)o {
    if (![o isKindOfClass:[UPLibraryRef class]]) return NO;
    UPLibraryRef *r = o;
    return [_ident isEqualToString:r->_ident] &&
           ((!_fingerprint && !r->_fingerprint) || [_fingerprint isEqualToString:r->_fingerprint]);
}
- (NSUInteger)hash { return _ident.hash ^ _fingerprint.hash; }
- (NSString *)description { return _fingerprint ? [NSString stringWithFormat:@"%@ %@", _ident, _fingerprint] : _ident; }

@end

#pragma mark - UPResolvedLibrary

@interface UPResolvedLibrary ()
@property (nonatomic, readwrite) UPLibraryRef *ref;
@property (nonatomic, readwrite) NSURL *folder;
@property (nonatomic, readwrite) NSString *name;
@property (nonatomic, readwrite) BOOL yours;
@property (nonatomic, readwrite) BOOL editable;
@property (nonatomic, readwrite, nullable) NSString *origin;
@property (nonatomic, readwrite, nullable) NSString *note;
@end

@implementation UPResolvedLibrary
- (NSURL *)codeURL { return [_folder URLByAppendingPathComponent:@"library.js"]; }
- (NSURL *)examplesURL { return [_folder URLByAppendingPathComponent:@"examples" isDirectory:YES]; }
- (BOOL)isSameLibraryAs:(UPResolvedLibrary *)other {
    return other && [_folder.path isEqualToString:other.folder.path];
}
@end

#pragma mark - UPLibraries

@implementation UPLibraries {
    NSURL *_root, *_bundledDefault, *_emptyLibrary;
    NSURL *_defaultFolder;   // the current default: library-versions/default/<fp>/, else the bundle's
}

- (instancetype)initWithRoot:(NSURL *)root bundledDefault:(NSURL *)bundledDefault emptyLibrary:(NSURL *)emptyLibrary {
    self = [super init];
    if (!self) return nil;
    _root = root;
    _bundledDefault = bundledDefault;
    _emptyLibrary = emptyLibrary;
    _librariesURL = [root URLByAppendingPathComponent:@"libraries" isDirectory:YES];
    _versionsURL = [root URLByAppendingPathComponent:@"library-versions" isDirectory:YES];
    NSFileManager *fm = NSFileManager.defaultManager;
    [fm createDirectoryAtURL:_librariesURL withIntermediateDirectories:YES attributes:nil error:nil];
    [fm createDirectoryAtURL:_versionsURL withIntermediateDirectories:YES attributes:nil error:nil];
    NSMutableArray *notes = [NSMutableArray array];
    [self installDefaultNotes:notes];
    _notes = notes;
    return self;
}

// The shipped default becomes library-versions/default/<fp>/ unless it's there already.
// Nothing is ever removed: patches in projects we can't see may name any version.
- (void)installDefaultNotes:(NSMutableArray *)notes {
    _defaultFolder = _bundledDefault;
    if (!_bundledDefault) return;
    char hex[65];
    if (UPFingerprintFolder(_bundledDefault.fileSystemRepresentation, hex) != 0) {
        [notes addObject:@"cannot read the bundled default library"];
        return;
    }
    NSString *fp = [[NSString stringWithUTF8String:hex] substringToIndex:UP_FINGERPRINT_SHORT];
    _defaultFingerprint = fp;
    NSFileManager *fm = NSFileManager.defaultManager;
    NSURL *dir = [[_versionsURL URLByAppendingPathComponent:UPDefaultLibraryId isDirectory:YES] URLByAppendingPathComponent:fp isDirectory:YES];
    if (![fm fileExistsAtPath:dir.path]) {
        NSURL *tmp = [dir.URLByDeletingLastPathComponent URLByAppendingPathComponent:[@".installing-" stringByAppendingString:NSUUID.UUID.UUIDString]];
        [fm createDirectoryAtURL:tmp.URLByDeletingLastPathComponent withIntermediateDirectories:YES attributes:nil error:nil];
        NSError *err = nil;
        if (![fm copyItemAtURL:_bundledDefault toURL:tmp error:&err]) {
            [notes addObject:[NSString stringWithFormat:@"cannot install the default library: %@", err.localizedDescription]];
            return;
        }
        NSString *version = [NSBundle bundleForClass:[UPLibraries class]].infoDictionary[@"CFBundleShortVersionString"];
        NSString *origin = version ? [NSString stringWithFormat:@"Shipped with Universal Plug-In %@.\n", version]
                                   : @"Shipped with Universal Plug-In.\n";
        [origin writeToURL:[tmp URLByAppendingPathComponent:@"origin.txt"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
        if (![fm moveItemAtURL:tmp toURL:dir error:&err]) {
            [fm removeItemAtURL:tmp error:nil];
            if (![fm fileExistsAtPath:dir.path]) {   // another instance may have won the race
                [notes addObject:[NSString stringWithFormat:@"cannot install the default library: %@", err.localizedDescription]];
                return;
            }
        } else {
            [notes addObject:[NSString stringWithFormat:@"installed the default library as library-versions/default/%@/", fp]];
        }
    }
#if DEBUG
    UPSetFilesWritable(dir, YES);    // a development build edits the current default in place
#else
    UPSetFilesWritable(dir, NO);
#endif
    _defaultFolder = dir;
}

#pragma mark Names and ids

+ (BOOL)isLibraryId:(NSString *)s {
    if (![s isKindOfClass:[NSString class]]) return NO;
    if ([s isEqualToString:UPDefaultLibraryId]) return YES;
    static NSRegularExpression *re;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        re = [NSRegularExpression regularExpressionWithPattern:@"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" options:0 error:nil];
    });
    return [re numberOfMatchesInString:s options:0 range:NSMakeRange(0, s.length)] == 1;
}

+ (BOOL)isFingerprint:(NSString *)s {
    if (![s isKindOfClass:[NSString class]] || s.length != UP_FINGERPRINT_SHORT) return NO;
    NSCharacterSet *hex = [NSCharacterSet characterSetWithCharactersInString:@"0123456789abcdef"];
    return [s rangeOfCharacterFromSet:hex.invertedSet].location == NSNotFound;
}

+ (NSString *)cleanName:(NSString *)name {
    if (![name isKindOfClass:[NSString class]]) return nil;
    NSString *t = [name stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (t.length < 1 || t.length > 60) return nil;
    if ([t rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound) return nil;
    return t;
}

- (NSString *)nameOfFolder:(NSURL *)folder ident:(NSString *)ident {
    NSString *n = [UPLibraries cleanName:UPFirstLine(UPReadText([folder URLByAppendingPathComponent:@"name.txt"]) ?: @"")];
    if (n) return n;
    return [ident isEqualToString:UPDefaultLibraryId] ? @"Default" : @"Untitled library";
}

- (NSURL *)yourFolder:(NSString *)ident {
    if (![UPLibraries isLibraryId:ident] || [ident isEqualToString:UPDefaultLibraryId]) return nil;
    NSURL *u = [_librariesURL URLByAppendingPathComponent:ident isDirectory:YES];
    BOOL dir = NO;
    return [NSFileManager.defaultManager fileExistsAtPath:u.path isDirectory:&dir] && dir ? u : nil;
}

- (NSURL *)versionFolder:(NSString *)ident fingerprint:(NSString *)fp {
    if (![UPLibraries isLibraryId:ident] || ![UPLibraries isFingerprint:fp]) return nil;
    NSURL *u = [[_versionsURL URLByAppendingPathComponent:ident isDirectory:YES] URLByAppendingPathComponent:fp isDirectory:YES];
    BOOL dir = NO;
    return [NSFileManager.defaultManager fileExistsAtPath:u.path isDirectory:&dir] && dir ? u : nil;
}

// An id's frozen versions, newest (by when they were installed) first.
- (NSArray<NSString *> *)versionsOf:(NSString *)ident {
    if (![UPLibraries isLibraryId:ident]) return @[];
    NSURL *dir = [_versionsURL URLByAppendingPathComponent:ident isDirectory:YES];
    NSArray<NSURL *> *items = [NSFileManager.defaultManager contentsOfDirectoryAtURL:dir includingPropertiesForKeys:@[NSURLCreationDateKey]
                                                                             options:NSDirectoryEnumerationSkipsHiddenFiles error:nil];
    NSMutableArray<NSURL *> *ok = [NSMutableArray array];
    for (NSURL *u in items) if ([UPLibraries isFingerprint:u.lastPathComponent]) [ok addObject:u];
    [ok sortUsingComparator:^NSComparisonResult(NSURL *a, NSURL *b) {
        NSDate *da = nil, *db = nil;
        [a getResourceValue:&da forKey:NSURLCreationDateKey error:nil];
        [b getResourceValue:&db forKey:NSURLCreationDateKey error:nil];
        return [db ?: NSDate.distantPast compare:da ?: NSDate.distantPast];
    }];
    NSMutableArray *names = [NSMutableArray array];
    for (NSURL *u in ok) [names addObject:u.lastPathComponent];
    return names;
}

- (NSString *)liveFingerprintOf:(NSString *)ident {
    NSURL *dir = [self yourFolder:ident];
    char hex[65];
    if (!dir || UPFingerprintFolder(dir.fileSystemRepresentation, hex) != 0) return nil;
    return [[NSString stringWithUTF8String:hex] substringToIndex:UP_FINGERPRINT_SHORT];
}

#pragma mark Resolving

- (UPResolvedLibrary *)make:(NSString *)ident fp:(NSString *)fp folder:(NSURL *)folder yours:(BOOL)yours note:(NSString *)note {
    UPResolvedLibrary *r = [[UPResolvedLibrary alloc] init];
    r.ref = [UPLibraryRef refWithId:ident fingerprint:yours ? nil : fp];
    r.folder = folder;
    r.name = [self nameOfFolder:folder ident:ident];
    r.yours = yours;
    r.editable = yours;
#if DEBUG
    if ([ident isEqualToString:UPDefaultLibraryId] && [fp isEqualToString:_defaultFingerprint]) r.editable = YES;
#endif
    if (!yours) r.origin = UPFirstLine(UPReadText([folder URLByAppendingPathComponent:@"origin.txt"]) ?: @"");
    r.note = note;
    return r;
}

- (UPResolvedLibrary *)currentDefaultWithNote:(NSString *)note {
    return [self make:UPDefaultLibraryId fp:_defaultFingerprint folder:_defaultFolder ?: _root yours:NO note:note];
}

- (UPResolvedLibrary *)resolve:(UPLibraryRef *)ref {
    if (!ref) return [self currentDefaultWithNote:nil];
    NSString *ident = ref.ident, *fp = ref.fingerprint;
    if ([ident isEqualToString:UPDefaultLibraryId]) {
        if (!fp || [fp isEqualToString:_defaultFingerprint]) return [self currentDefaultWithNote:nil];
        NSURL *v = [self versionFolder:ident fingerprint:fp];
        if (v) return [self make:ident fp:fp folder:v yours:NO note:nil];
        return [self currentDefaultWithNote:[NSString stringWithFormat:
            @"the patch asks for version %@ of the default library, which isn't here — using the current one", fp]];
    }
    NSURL *yours = [self yourFolder:ident];
    if (yours && (!fp || [fp isEqualToString:[self liveFingerprintOf:ident]]))
        return [self make:ident fp:nil folder:yours yours:YES note:nil];
    NSURL *v = fp ? [self versionFolder:ident fingerprint:fp] : nil;
    if (v) return [self make:ident fp:fp folder:v yours:NO note:nil];
    if (yours) return [self make:ident fp:nil folder:yours yours:YES note:
        @"the patch was made with an earlier state of this library (it has changed since)"];
    NSString *newest = [self versionsOf:ident].firstObject;
    if (newest) return [self make:ident fp:newest folder:[self versionFolder:ident fingerprint:newest] yours:NO note:fp
        ? [NSString stringWithFormat:@"the patch asks for version %@ of this library, which isn't here — using the newest one", fp]
        : nil];
    return [self currentDefaultWithNote:@"the patch asks for a library that isn't here — using the default library"];
}

- (NSArray<NSDictionary *> *)listing {
    NSMutableArray *yours = [NSMutableArray array], *frozen = [NSMutableArray array];
    NSFileManager *fm = NSFileManager.defaultManager;
    for (NSURL *u in [fm contentsOfDirectoryAtURL:_librariesURL includingPropertiesForKeys:nil options:NSDirectoryEnumerationSkipsHiddenFiles error:nil]) {
        NSString *ident = u.lastPathComponent;
        if (![self yourFolder:ident]) continue;
        [yours addObject:@{ @"id": ident, @"name": [self nameOfFolder:u ident:ident], @"yours": @YES }];
    }
    for (NSURL *u in [fm contentsOfDirectoryAtURL:_versionsURL includingPropertiesForKeys:nil options:NSDirectoryEnumerationSkipsHiddenFiles error:nil]) {
        NSString *ident = u.lastPathComponent;
        if (![UPLibraries isLibraryId:ident] || [ident isEqualToString:UPDefaultLibraryId] || [self yourFolder:ident]) continue;
        NSString *newest = [self versionsOf:ident].firstObject;
        if (!newest) continue;
        [frozen addObject:@{ @"id": ident, @"name": [self nameOfFolder:[self versionFolder:ident fingerprint:newest] ident:ident], @"yours": @NO }];
    }
    NSSortDescriptor *byName = [NSSortDescriptor sortDescriptorWithKey:@"name" ascending:YES selector:@selector(localizedCaseInsensitiveCompare:)];
    NSMutableArray *all = [[yours sortedArrayUsingDescriptors:@[byName]] mutableCopy];
    [all addObject:@{ @"id": UPDefaultLibraryId, @"name": [self nameOfFolder:_defaultFolder ?: _root ident:UPDefaultLibraryId], @"yours": @NO }];
    [all addObjectsFromArray:[frozen sortedArrayUsingDescriptors:@[byName]]];
    return all;
}

- (UPLibraryRef *)refForPicking:(NSString *)ident {
    if ([ident isEqualToString:UPDefaultLibraryId]) return [UPLibraryRef refWithId:ident fingerprint:_defaultFingerprint];
    if ([self yourFolder:ident]) return [UPLibraryRef refWithId:ident fingerprint:nil];
    NSString *newest = [self versionsOf:ident].firstObject;
    return newest ? [UPLibraryRef refWithId:ident fingerprint:newest] : nil;
}

#pragma mark Making and changing yours

// Copies `from` (or makes an empty folder) to libraries/<new uuid>/, less name.txt and
// origin.txt, then names it. Returns the id.
- (NSString *)newLibraryFrom:(NSURL *)from named:(NSString *)name {
    NSString *clean = [UPLibraries cleanName:name];
    if (!clean) return nil;
    NSFileManager *fm = NSFileManager.defaultManager;
    NSString *ident = NSUUID.UUID.UUIDString.lowercaseString;
    NSURL *tmp = [_librariesURL URLByAppendingPathComponent:[@".creating-" stringByAppendingString:ident] isDirectory:YES];
    NSURL *dst = [_librariesURL URLByAppendingPathComponent:ident isDirectory:YES];
    BOOL ok = from ? [fm copyItemAtURL:from toURL:tmp error:nil]
                   : [fm createDirectoryAtURL:tmp withIntermediateDirectories:YES attributes:nil error:nil];
    if (!ok) return nil;
    [fm removeItemAtURL:[tmp URLByAppendingPathComponent:@"origin.txt"] error:nil];
    UPSetFilesWritable(tmp, YES);   // a frozen version's files are read-only
    [[clean stringByAppendingString:@"\n"] writeToURL:[tmp URLByAppendingPathComponent:@"name.txt"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    if (![fm moveItemAtURL:tmp toURL:dst error:nil]) { [fm removeItemAtURL:tmp error:nil]; return nil; }
    return ident;
}

- (NSString *)createLibraryNamed:(NSString *)name { return [self newLibraryFrom:_emptyLibrary named:name]; }

- (NSString *)copyLibrary:(UPResolvedLibrary *)lib named:(NSString *)name { return [self newLibraryFrom:lib.folder named:name]; }

- (NSString *)createLibraryNamed:(NSString *)name code:(NSString *)code {
    NSString *ident = [self newLibraryFrom:nil named:name];
    if (!ident) return nil;
    NSURL *dir = [_librariesURL URLByAppendingPathComponent:ident isDirectory:YES];
    [code writeToURL:[dir URLByAppendingPathComponent:@"library.js"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    NSURL *starters = _defaultFolder ?: _bundledDefault;
    for (NSString *kind in @[@"sound", @"synth", @"effect"]) {
        NSString *f = [NSString stringWithFormat:@"new-%@.js", kind];
        NSString *src = UPReadText([starters URLByAppendingPathComponent:f]);
        if (src) [src writeToURL:[dir URLByAppendingPathComponent:f] atomically:YES encoding:NSUTF8StringEncoding error:nil];
    }
    return ident;
}

- (BOOL)renameLibrary:(NSString *)ident to:(NSString *)name {
    NSURL *dir = [self yourFolder:ident];
    NSString *clean = [UPLibraries cleanName:name];
    if (!dir || !clean) return NO;
    return [[clean stringByAppendingString:@"\n"] writeToURL:[dir URLByAppendingPathComponent:@"name.txt"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
}

- (BOOL)deleteLibrary:(NSString *)ident {
    NSURL *dir = [self yourFolder:ident];
    if (!dir) return NO;
    NSFileManager *fm = NSFileManager.defaultManager;
    NSURL *bin = [[_root URLByAppendingPathComponent:@"backups" isDirectory:YES] URLByAppendingPathComponent:@"deleted libraries" isDirectory:YES];
    [fm createDirectoryAtURL:bin withIntermediateDirectories:YES attributes:nil error:nil];
    NSString *base = [NSString stringWithFormat:@"%@ (%@)", [[self nameOfFolder:dir ident:ident] stringByReplacingOccurrencesOfString:@"/" withString:@"-"], ident];
    NSURL *dst = [bin URLByAppendingPathComponent:base isDirectory:YES];
    for (int i = 2; [fm fileExistsAtPath:dst.path] && i < 100; i++)
        dst = [bin URLByAppendingPathComponent:[NSString stringWithFormat:@"%@ %d", base, i] isDirectory:YES];
    return [fm moveItemAtURL:dir toURL:dst error:nil];
}

#pragma mark The @library line

+ (UPLibraryRef *)refInSource:(NSString *)source legacyName:(NSString **)legacyName {
    if (legacyName) *legacyName = nil;
    if (![source isKindOfClass:[NSString class]]) return nil;
    NSCharacterSet *ws = NSCharacterSet.whitespaceCharacterSet;
    __block UPLibraryRef *found = nil;
    __block NSString *legacy = nil;
    [source enumerateLinesUsingBlock:^(NSString *line, BOOL *stop) {
        NSString *t = [line stringByTrimmingCharactersInSet:ws];
        if (t.length == 0) return;
        if (![t hasPrefix:@"//"]) { *stop = YES; return; }
        NSString *body = [[t substringFromIndex:2] stringByTrimmingCharactersInSet:ws];
        if (![body hasPrefix:@"@library:"]) return;
        *stop = YES;
        NSString *rest = [[body substringFromIndex:9] stringByTrimmingCharactersInSet:ws];
        NSMutableArray *tokens = [NSMutableArray array];
        for (NSString *tok in [rest componentsSeparatedByCharactersInSet:ws]) if (tok.length) [tokens addObject:tok];
        NSString *ident = [tokens.firstObject lowercaseString];
        if ([UPLibraries isLibraryId:ident]) {
            NSString *fp = tokens.count > 1 ? [tokens[1] lowercaseString] : nil;
            found = [UPLibraryRef refWithId:ident fingerprint:[UPLibraries isFingerprint:fp] ? fp : nil];
        } else if ([rest hasSuffix:@".js"]) {
            legacy = rest;
        }
    }];
    if (legacyName) *legacyName = legacy;
    return found;
}

+ (NSString *)stampLineFor:(UPResolvedLibrary *)lib {
    NSString *fp = lib.ref.fingerprint;
    return [NSString stringWithFormat:@"// @library: %@%@ (%@)", lib.ref.ident, fp ? [@" " stringByAppendingString:fp] : @"", lib.name];
}

+ (NSString *)source:(NSString *)source withStampLine:(NSString *)line {
    // The file's first line: the editor shows the library before anything else, and the
    // comment the file starts with reads in one piece (under the title, the line split the
    // first sentence; at the comment's end it sat in the middle of the editor's first screen).
    // An existing line among the leading lines moves there. The page's stampLibrary does the same.
    NSMutableArray<NSString *> *lines = [[source ?: @"" componentsSeparatedByString:@"\n"] mutableCopy];
    NSCharacterSet *ws = NSCharacterSet.whitespaceCharacterSet;
    for (NSUInteger i = 0; i < lines.count; i++) {
        NSString *t = [lines[i] stringByTrimmingCharactersInSet:ws];
        if (t.length == 0) continue;
        if (![t hasPrefix:@"//"]) break;
        if ([[[t substringFromIndex:2] stringByTrimmingCharactersInSet:ws] hasPrefix:@"@library:"]) {
            [lines removeObjectAtIndex:i];
            break;
        }
    }
    [lines insertObject:line atIndex:0];
    return [lines componentsJoinedByString:@"\n"];
}

@end
