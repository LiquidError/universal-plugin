//
//  UPFileSync.m
//  UniversalPlugin
//

#import "UPFileSync.h"
#import "UPLibraryMigration.h"
#import <AVFoundation/AVFoundation.h>
#include <pwd.h>
#include <unistd.h>
#include <fcntl.h>
#include <CommonCrypto/CommonDigest.h>

static NSString *const kFolderName = @"Universal Plug-In";

@implementation UPFileSync {
    dispatch_source_t _rootWatch, _patchesWatch, _librariesWatch, _versionsWatch, _mediaWatch;
    dispatch_source_t _libraryWatch, _examplesWatch;   // the folder of the library in use (re-aimed)
    int _rootFD, _patchesFD, _librariesFD, _versionsFD, _mediaFD, _libraryFD, _examplesFD;
    dispatch_source_t _pollTimer;
    BOOL _checkScheduled;

    NSString *_lastLibrary;            // library.js of the library in use as last seen
    NSArray *_lastLibraryListing;
    NSString *_lastLinkedSource;
    NSArray<NSString *> *_lastNames;
    NSDictionary<NSString *, NSString *> *_lastMediaStamps;   // name → "size:mtime"
    NSArray *_lastExamples;
}

// The sandbox's NSHomeDirectory() is the container; we want the user's real home.
static NSString *UPRealHomeDirectory(void) {
    struct passwd *pw = getpwuid(getuid());
    if (pw && pw->pw_dir) return [NSString stringWithUTF8String:pw->pw_dir];
    return NSHomeDirectory();
}

+ (BOOL)isValidFileName:(NSString *)name {
    if (![name isKindOfClass:[NSString class]] || name.length < 4 || name.length > 80) return NO;
    if (![name hasSuffix:@".js"] || [name containsString:@"/"] || [name containsString:@".."] || [name hasPrefix:@"."]) return NO;
    NSCharacterSet *ok = [NSCharacterSet characterSetWithCharactersInString:
        @"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_. "];
    return [name rangeOfCharacterFromSet:ok.invertedSet].location == NSNotFound;
}

- (instancetype)initWithBundledDefault:(NSURL *)bundledDefault emptyLibrary:(NSURL *)emptyLibrary {
    self = [super init];
    if (!self) return nil;
    _rootFD = _patchesFD = _librariesFD = _versionsFD = _mediaFD = _libraryFD = _examplesFD = -1;
    _notes = @[];
    _folderURL = [[NSURL fileURLWithPath:[UPRealHomeDirectory() stringByAppendingPathComponent:@"Music"]]
                  URLByAppendingPathComponent:kFolderName isDirectory:YES];
    _patchesURL = [_folderURL URLByAppendingPathComponent:@"patches" isDirectory:YES];
    _mediaURL = [_folderURL URLByAppendingPathComponent:@"media" isDirectory:YES];

    NSFileManager *fm = [NSFileManager defaultManager];
    [fm createDirectoryAtURL:_mediaURL withIntermediateDirectories:YES attributes:nil error:NULL];   // optional: no failure if it can't
    NSError *err = nil;
    if (![fm createDirectoryAtURL:_patchesURL withIntermediateDirectories:YES attributes:nil error:&err]) {
        NSLog(@"UniversalPlugin: cannot create %@: %@", _folderURL.path, err);
        _available = NO;
        return self;
    }
    _available = YES;

    // The default is installed first (the migration names its version), then library/ and
    // examples/ from before library folders are migrated, once.
    _libraries = [[UPLibraries alloc] initWithRoot:_folderURL bundledDefault:bundledDefault emptyLibrary:emptyLibrary];
    NSMutableArray *notes = [_libraries.notes mutableCopy];
    for (NSString *n in [UPLibraryMigration migrateRoot:_folderURL libraries:_libraries bundledDefault:bundledDefault])
        [notes addObject:[@"migration: " stringByAppendingString:n]];
    _notes = notes;
    _library = [_libraries resolve:nil];
    _lastExamples = @[[self examples], [self otherExamples]];
    _lastLibrary = [self readLibrary];
    _lastLibraryListing = [_libraries listing];
    _lastMediaStamps = [self mediaStamps];
    _lastNames = [self patchNames];

    [self startWatching];
    return self;
}

- (void)dealloc {
    if (_rootWatch) dispatch_source_cancel(_rootWatch);
    if (_patchesWatch) dispatch_source_cancel(_patchesWatch);
    if (_librariesWatch) dispatch_source_cancel(_librariesWatch);
    if (_versionsWatch) dispatch_source_cancel(_versionsWatch);
    if (_libraryWatch) dispatch_source_cancel(_libraryWatch);
    if (_mediaWatch) dispatch_source_cancel(_mediaWatch);
    if (_examplesWatch) dispatch_source_cancel(_examplesWatch);
    if (_pollTimer) dispatch_source_cancel(_pollTimer);
}

#pragma mark - Files

static NSArray<NSString *> *UPJSNamesIn(NSURL *dir) {
    NSArray<NSURL *> *items = [[NSFileManager defaultManager] contentsOfDirectoryAtURL:dir
                                includingPropertiesForKeys:nil options:NSDirectoryEnumerationSkipsHiddenFiles error:nil];
    NSMutableArray *names = [NSMutableArray array];
    for (NSURL *u in items) {
        if ([u.pathExtension isEqualToString:@"js"]) [names addObject:u.lastPathComponent];
    }
    return [names sortedArrayUsingSelector:@selector(localizedCaseInsensitiveCompare:)];
}

static NSString *UPRead(NSURL *u) {
    return u ? [NSString stringWithContentsOfURL:u encoding:NSUTF8StringEncoding error:nil] : nil;
}

// -- the library in use

- (NSString *)readLibrary { return _library ? UPRead(_library.codeURL) : nil; }

- (BOOL)writeLibrarySource:(NSString *)source {
    if (!_library.editable || !source) return NO;
    _lastLibrary = [source copy];   // don't echo our own write
    return [source writeToURL:_library.codeURL atomically:YES encoding:NSUTF8StringEncoding error:nil];
}

- (void)setLibraryRef:(UPLibraryRef *)libraryRef {
    _libraryRef = [libraryRef copy];
    _library = [_libraries resolve:_libraryRef];
    _lastLibrary = [self readLibrary];   // the caller applies the switch; no callback for it
    [self aimLibraryWatch];
}

- (void)libraryFoldersChanged { [self checkForChanges]; }

// -- media/

+ (BOOL)isValidMediaName:(NSString *)name {
    if (![name isKindOfClass:[NSString class]] || name.length < 1 || name.length > 120) return NO;
    if ([name containsString:@"/"] || [name containsString:@".."] || [name hasPrefix:@"."]) return NO;
    return YES;
}

- (NSURL *)urlForMedia:(NSString *)name {
    return [UPFileSync isValidMediaName:name] ? [_mediaURL URLByAppendingPathComponent:name] : nil;
}

- (NSArray<NSString *> *)mediaNames {
    NSArray<NSURL *> *items = [[NSFileManager defaultManager] contentsOfDirectoryAtURL:_mediaURL
                                includingPropertiesForKeys:@[NSURLIsRegularFileKey] options:NSDirectoryEnumerationSkipsHiddenFiles error:nil];
    NSMutableArray *names = [NSMutableArray array];
    for (NSURL *u in items) {
        NSNumber *regular = nil;
        [u getResourceValue:&regular forKey:NSURLIsRegularFileKey error:nil];
        if (regular.boolValue) [names addObject:u.lastPathComponent];
    }
    return [names sortedArrayUsingSelector:@selector(localizedCaseInsensitiveCompare:)];
}

// name → "size:mtime", so a changed file (not just a changed listing) is noticed.
- (NSDictionary<NSString *, NSString *> *)mediaStamps {
    NSMutableDictionary *d = [NSMutableDictionary dictionary];
    for (NSString *n in [self mediaNames]) {
        NSDictionary *a = [[NSFileManager defaultManager] attributesOfItemAtPath:[_mediaURL URLByAppendingPathComponent:n].path error:nil];
        d[n] = [NSString stringWithFormat:@"%llu:%.3f", a.fileSize, a.fileModificationDate.timeIntervalSinceReferenceDate];
    }
    return d;
}

- (NSArray<NSData *> *)readMedia:(NSString *)name frames:(uint32_t *)frames sampleRate:(double *)sampleRate error:(NSString **)error {
    NSURL *u = [self urlForMedia:name];
    if (!u || ![[NSFileManager defaultManager] fileExistsAtPath:u.path]) { if (error) *error = @"no such file"; return nil; }
    NSError *err = nil;
    AVAudioFile *f = [[AVAudioFile alloc] initForReading:u commonFormat:AVAudioPCMFormatFloat32 interleaved:NO error:&err];
    if (!f) { if (error) *error = err.localizedDescription ?: @"cannot decode"; return nil; }
    AVAudioFrameCount n = (AVAudioFrameCount)f.length;
    if (n > 64u * 1024 * 1024) { if (error) *error = @"too long (more than 64M frames)"; return nil; }
    AVAudioPCMBuffer *buf = [[AVAudioPCMBuffer alloc] initWithPCMFormat:f.processingFormat frameCapacity:MAX(n, 1u)];
    if (!buf || ![f readIntoBuffer:buf error:&err]) { if (error) *error = err.localizedDescription ?: @"cannot read"; return nil; }
    NSMutableArray *chans = [NSMutableArray array];
    for (AVAudioChannelCount c = 0; c < buf.format.channelCount && c < 8; c++)
        [chans addObject:[NSData dataWithBytes:buf.floatChannelData[c] length:buf.frameLength * sizeof(float)]];
    if (frames) *frames = buf.frameLength;
    if (sampleRate) *sampleRate = f.processingFormat.sampleRate;
    return chans;
}

- (BOOL)writeMedia:(NSString *)name channels:(NSArray<NSData *> *)channels frames:(uint32_t)frames sampleRate:(double)sampleRate error:(NSString **)error {
    NSURL *u = [self urlForMedia:name];
    if (!u || !channels.count || !frames) { if (error) *error = @"bad name or no data"; return NO; }
    if (![u.pathExtension.lowercaseString isEqualToString:@"wav"]) u = [u URLByAppendingPathExtension:@"wav"];
    NSError *err = nil;
    AVAudioFormat *fmt = [[AVAudioFormat alloc] initWithCommonFormat:AVAudioPCMFormatFloat32 sampleRate:sampleRate channels:(AVAudioChannelCount)channels.count interleaved:NO];
    NSDictionary *settings = @{ AVFormatIDKey: @(kAudioFormatLinearPCM), AVSampleRateKey: @(sampleRate), AVNumberOfChannelsKey: @(channels.count),
                                AVLinearPCMBitDepthKey: @32, AVLinearPCMIsFloatKey: @YES, AVLinearPCMIsBigEndianKey: @NO, AVLinearPCMIsNonInterleaved: @NO };
    AVAudioFile *f = [[AVAudioFile alloc] initForWriting:u settings:settings commonFormat:AVAudioPCMFormatFloat32 interleaved:NO error:&err];
    if (!f) { if (error) *error = err.localizedDescription ?: @"cannot create"; return NO; }
    AVAudioPCMBuffer *buf = [[AVAudioPCMBuffer alloc] initWithPCMFormat:fmt frameCapacity:frames];
    buf.frameLength = frames;
    for (NSUInteger c = 0; c < channels.count; c++) {
        NSData *d = channels[c];
        memcpy(buf.floatChannelData[c], d.bytes, MIN(d.length, frames * sizeof(float)));
    }
    if (![f writeFromBuffer:buf error:&err]) { if (error) *error = err.localizedDescription ?: @"cannot write"; return NO; }
    // Called on the audio unit's media queue: everything that follows belongs to the main
    // thread (the watcher's state, and the callback ends in a WKWebView call — WebKit crashes
    // the process for one from a background thread; seen 2026-10-01, the wavetable's save).
    __weak typeof(self) weakSelf = self;
    dispatch_async(dispatch_get_main_queue(), ^{
        typeof(self) s = weakSelf; if (!s) return;
        s->_lastMediaStamps = [s mediaStamps];   // our own write: no "changed file" re-delivery for it
        if (s.onMediaChanged) s.onMediaChanged([s mediaNames], @[]);
    });
    return YES;
}

// -- examples/

+ (NSString *)titleOfExample:(NSString *)source name:(NSString *)name {
    NSString *fallback = name.stringByDeletingPathExtension;
    if (![source isKindOfClass:[NSString class]]) return fallback;
    NSCharacterSet *ws = [NSCharacterSet whitespaceCharacterSet];
    __block NSString *title = nil;
    [source enumerateLinesUsingBlock:^(NSString *line, BOOL *stop) {
        NSString *t = [line stringByTrimmingCharactersInSet:ws];
        if (t.length == 0) return;
        if (![t hasPrefix:@"//"]) { *stop = YES; return; }
        t = [[t substringFromIndex:2] stringByTrimmingCharactersInSet:ws];
        if ([t hasPrefix:@"@library:"]) return;   // the library line comes first; the title is under it
        *stop = YES;
        NSRange dash = [t rangeOfString:@" \u2014 "];
        if (dash.location != NSNotFound) t = [t substringToIndex:dash.location];
        if ([t hasSuffix:@"."]) t = [t substringToIndex:t.length - 1];
        t = [t stringByTrimmingCharactersInSet:ws];
        if (t.length && ![t hasPrefix:@"@"]) title = t;
    }];
    return title ?: fallback;
}

// What an example needs from the component, read from its code: "midi" (onMidi, a Synth, a
// MIDI tool), "audio" (reads its input), both, or "" (plays by itself). The patch menu flags
// an example the instance can't feed, as + New greys out a kind.
+ (NSString *)needsOfSource:(NSString *)src {
    static NSRegularExpression *midi, *audio;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        midi = [NSRegularExpression regularExpressionWithPattern:@"\\b(onMidi|new Synth|addMidiMonitor|midiTransform|slideFix)\\b" options:0 error:nil];
        audio = [NSRegularExpression regularExpressionWithPattern:@"\\binputs\\s*(\\[|\\.length)|\\binput\\s*\\(" options:0 error:nil];
    });
    if (!src) return @"";
    NSRange all = NSMakeRange(0, src.length);
    BOOL m = [midi firstMatchInString:src options:0 range:all] != nil, a = [audio firstMatchInString:src options:0 range:all] != nil;
    return m && a ? @"midi audio" : m ? @"midi" : a ? @"audio" : @"";
}

static NSArray<NSDictionary<NSString *, NSString *> *> *UPExamplesIn(UPResolvedLibrary *lib) {
    NSMutableArray *list = [NSMutableArray array];
    NSArray *names = lib ? [UPJSNamesIn(lib.examplesURL) sortedArrayUsingSelector:@selector(compare:)] : @[];
    for (NSString *n in names) {
        if (![UPFileSync isValidFileName:n]) continue;
        NSString *src = UPRead([lib.examplesURL URLByAppendingPathComponent:n]);
        [list addObject:@{ @"name": n, @"title": [UPFileSync titleOfExample:src name:n], @"needs": [UPFileSync needsOfSource:src] }];
    }
    return list;
}

- (NSArray<NSDictionary<NSString *, NSString *> *> *)examples { return UPExamplesIn(_library); }

- (NSArray<NSDictionary *> *)otherExamples {
    NSMutableArray *groups = [NSMutableArray array];
    for (NSDictionary *entry in [_libraries listing]) {
        UPLibraryRef *ref = [_libraries refForPicking:entry[@"id"]];
        if (!ref) continue;
        UPResolvedLibrary *lib = [_libraries resolve:ref];
        if (lib.note || [lib isSameLibraryAs:_library]) continue;
        NSArray *examples = UPExamplesIn(lib);
        if (examples.count) [groups addObject:@{ @"id": entry[@"id"], @"name": lib.name, @"examples": examples }];
    }
    return groups;
}

- (NSString *)readExample:(NSString *)name {
    return [UPFileSync isValidFileName:name] && _library ? UPRead([_library.examplesURL URLByAppendingPathComponent:name]) : nil;
}

// -- patches/ (and examples/, linked as "examples/name.js")

+ (NSString *)examplesPrefix { return @"examples/"; }

+ (BOOL)isValidPatchPath:(NSString *)path {
    if (![path isKindOfClass:[NSString class]]) return NO;
    if ([path hasPrefix:[self examplesPrefix]]) return [self isValidFileName:[path substringFromIndex:[self examplesPrefix].length]];
    return [self isValidFileName:path];
}

+ (NSString *)displayPathForPatch:(NSString *)path {
    if (!path) return @"";
    return [path hasPrefix:[self examplesPrefix]] ? path : [@"patches/" stringByAppendingString:path];
}

- (NSArray<NSString *> *)patchNames { return UPJSNamesIn(_patchesURL); }

- (NSURL *)urlForPatch:(NSString *)name {
    if (![UPFileSync isValidPatchPath:name]) return nil;
    NSString *prefix = [UPFileSync examplesPrefix];
    if ([name hasPrefix:prefix]) return _library ? [_library.examplesURL URLByAppendingPathComponent:[name substringFromIndex:prefix.length]] : nil;
    return [_patchesURL URLByAppendingPathComponent:name];
}

- (NSString *)readPatch:(NSString *)name { return UPRead([self urlForPatch:name]); }

- (BOOL)writePatch:(NSString *)name source:(NSString *)source {
    NSURL *u = [self urlForPatch:name];
    if (!u || !source) return NO;
    if ([name isEqualToString:self.linkedPatch]) _lastLinkedSource = [source copy];   // don't echo our own write
    BOOL ok = [source writeToURL:u atomically:YES encoding:NSUTF8StringEncoding error:nil];
    if (ok) [self scheduleCheck];   // pick up a list change promptly
    return ok;
}

- (void)setLinkedPatch:(NSString *)linkedPatch {
    _linkedPatch = [linkedPatch copy];
    _lastLinkedSource = linkedPatch ? [self readPatch:linkedPatch] : nil;
}

#pragma mark - History (snapshots before a change)

+ (NSString *)stemForPatch:(NSString *)name {
    NSString *prefix = [self examplesPrefix];
    if ([name hasPrefix:prefix]) return [@"examples-" stringByAppendingString:[name substringFromIndex:prefix.length].stringByDeletingPathExtension];
    return name.stringByDeletingPathExtension;
}
+ (NSString *)stemForLibrary:(UPResolvedLibrary *)library {
    NSString *s = [@"library-" stringByAppendingString:library.ref.ident];
    return library.ref.fingerprint ? [NSString stringWithFormat:@"%@-%@", s, library.ref.fingerprint] : s;
}

- (NSURL *)historyURLForStem:(NSString *)stem {
    if (![UPFileSync isValidFileName:[stem stringByAppendingString:@".js"]]) return nil;
    return [[_folderURL URLByAppendingPathComponent:@"history" isDirectory:YES] URLByAppendingPathComponent:stem isDirectory:YES];
}

- (NSString *)snapshotURL:(NSURL *)src stem:(NSString *)stem {
    NSFileManager *fm = [NSFileManager defaultManager];
    NSURL *dir = [self historyURLForStem:stem];
    if (!src || !dir || ![fm fileExistsAtPath:src.path]) return nil;
    if (![fm createDirectoryAtURL:dir withIntermediateDirectories:YES attributes:nil error:nil]) return nil;
    static NSDateFormatter *fmt;
    if (!fmt) { fmt = [[NSDateFormatter alloc] init]; fmt.dateFormat = @"yyyy-MM-dd'T'HH-mm-ss.SSS"; fmt.locale = [NSLocale localeWithLocaleIdentifier:@"en_US_POSIX"]; }
    NSURL *dst = [dir URLByAppendingPathComponent:[[fmt stringFromDate:[NSDate date]] stringByAppendingString:@".js"]];
    if (![fm copyItemAtURL:src toURL:dst error:nil]) return nil;
    // keep the newest 50 (names sort chronologically)
    NSArray *all = [self versionsForStem:stem];
    for (NSUInteger i = 50; i < all.count; i++) [fm removeItemAtURL:[dir URLByAppendingPathComponent:all[i]] error:nil];
    return dst.path;
}

- (NSString *)snapshotPatch:(NSString *)name { return [self snapshotURL:[self urlForPatch:name] stem:[UPFileSync stemForPatch:name]]; }
- (NSString *)snapshotLibrary { return _library ? [self snapshotURL:_library.codeURL stem:[UPFileSync stemForLibrary:_library]] : nil; }

- (BOOL)deleteURL:(NSURL *)u snapshot:(NSString *(^)(void))snapshot {
    if (!u || ![[NSFileManager defaultManager] fileExistsAtPath:u.path]) return NO;
    if (!snapshot()) return NO;   // no copy, no delete
    BOOL ok = [[NSFileManager defaultManager] removeItemAtURL:u error:nil];
    if (ok) [self scheduleCheck];
    return ok;
}
- (BOOL)deletePatch:(NSString *)name {
    if ([name hasPrefix:[UPFileSync examplesPrefix]]) return NO;   // examples are the plug-in's
    return [self deleteURL:[self urlForPatch:name] snapshot:^{ return [self snapshotPatch:name]; }];
}

- (NSArray<NSString *> *)versionsForStem:(NSString *)stem {
    NSURL *dir = [self historyURLForStem:stem];
    if (!dir) return @[];
    NSArray *names = UPJSNamesIn(dir);
    return [[names reverseObjectEnumerator] allObjects];   // newest first
}

- (NSString *)readVersion:(NSString *)version forStem:(NSString *)stem {
    NSURL *dir = [self historyURLForStem:stem];
    if (!dir || ![UPFileSync isValidFileName:version]) return nil;
    return UPRead([dir URLByAppendingPathComponent:version]);
}

#pragma mark - Watching

// Editors save by writing a temp file and renaming it over the original, which
// changes the inode; watching the file's fd would go stale. Watch the
// directories instead and compare contents, with a slow poll as a safety net.
// (A directory source doesn't see into subdirectories, hence one per folder.)
- (dispatch_source_t)watchDirectory:(NSURL *)dir fd:(int *)fdOut {
    int fd = open(dir.path.fileSystemRepresentation, O_EVTONLY);
    *fdOut = fd;
    if (fd < 0) return nil;
    __weak typeof(self) weakSelf = self;
    unsigned long mask = DISPATCH_VNODE_WRITE | DISPATCH_VNODE_DELETE | DISPATCH_VNODE_RENAME | DISPATCH_VNODE_EXTEND | DISPATCH_VNODE_ATTRIB;
    dispatch_source_t src = dispatch_source_create(DISPATCH_SOURCE_TYPE_VNODE, (uintptr_t)fd, mask, dispatch_get_main_queue());
    dispatch_source_set_event_handler(src, ^{ [weakSelf scheduleCheck]; });
    dispatch_source_set_cancel_handler(src, ^{ close(fd); });
    dispatch_resume(src);
    return src;
}

// The library in use and its examples/: re-aimed whenever it resolves to another folder.
- (void)aimLibraryWatch {
    if (_libraryWatch) { dispatch_source_cancel(_libraryWatch); _libraryWatch = nil; }
    if (_examplesWatch) { dispatch_source_cancel(_examplesWatch); _examplesWatch = nil; }
    if (!_pollTimer || !_library) return;   // not watching yet
    _libraryWatch = [self watchDirectory:_library.folder fd:&_libraryFD];
    _examplesWatch = [self watchDirectory:_library.examplesURL fd:&_examplesFD];
}

- (void)startWatching {
    _rootWatch = [self watchDirectory:_folderURL fd:&_rootFD];
    _patchesWatch = [self watchDirectory:_patchesURL fd:&_patchesFD];
    _librariesWatch = [self watchDirectory:_libraries.librariesURL fd:&_librariesFD];
    _versionsWatch = [self watchDirectory:_libraries.versionsURL fd:&_versionsFD];
    _mediaWatch = [self watchDirectory:_mediaURL fd:&_mediaFD];
    __weak typeof(self) weakSelf = self;
    _pollTimer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
    dispatch_source_set_timer(_pollTimer, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC), 2 * NSEC_PER_SEC, NSEC_PER_SEC / 2);
    dispatch_source_set_event_handler(_pollTimer, ^{ [weakSelf checkForChanges]; });
    dispatch_resume(_pollTimer);
    [self aimLibraryWatch];
}

// Debounce: editors often touch a file several times per save.
- (void)scheduleCheck {
    if (_checkScheduled) return;
    _checkScheduled = YES;
    __weak typeof(self) weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 150 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        typeof(self) self_ = weakSelf;
        if (!self_) return;
        self_->_checkScheduled = NO;
        [self_ checkForChanges];
    });
}

static BOOL UPSameString(NSString *a, NSString *b) {
    return (a == nil && b == nil) || (a != nil && b != nil && [a isEqualToString:b]);
}

- (void)checkForChanges {
    // The library in use: re-resolved every time (a library of yours may be deleted or come
    // back, a version installed), compared by folder and content.
    UPResolvedLibrary *now = [_libraries resolve:_libraryRef];
    BOOL moved = ![now isSameLibraryAs:_library];
    BOOL renamed = !moved && ![now.name isEqualToString:_library.name];
    _library = now;
    if (moved) [self aimLibraryWatch];
    NSString *lib = [self readLibrary];
    if (moved || !UPSameString(lib, _lastLibrary)) {
        _lastLibrary = lib;
        if (self.onLibraryChanged) self.onLibraryChanged(lib ?: @"");
    }
    NSArray *listing = [_libraries listing];
    if (renamed || ![listing isEqualToArray:_lastLibraryListing]) {
        _lastLibraryListing = listing;
        if (self.onLibraryListChanged) self.onLibraryListChanged();
    }
    NSArray *names = [self patchNames];
    if (![names isEqualToArray:_lastNames]) {
        _lastNames = names;
        if (self.onPatchListChanged) self.onPatchListChanged(names);
    }
    NSArray *examples = @[[self examples], [self otherExamples]];
    if (![examples isEqualToArray:_lastExamples]) {
        _lastExamples = examples;
        if (self.onExampleListChanged) self.onExampleListChanged();
    }
    NSDictionary *stamps = [self mediaStamps];
    if (![stamps isEqualToDictionary:_lastMediaStamps]) {
        NSMutableArray *changed = [NSMutableArray array];
        for (NSString *n in stamps) if (_lastMediaStamps[n] && ![_lastMediaStamps[n] isEqualToString:stamps[n]]) [changed addObject:n];
        _lastMediaStamps = stamps;
        if (self.onMediaChanged) self.onMediaChanged([self mediaNames], changed);
    }
    if (self.linkedPatch) {
        NSString *src = [self readPatch:self.linkedPatch];
        if (!UPSameString(src, _lastLinkedSource)) {
            _lastLinkedSource = src;
            if (self.onLinkedPatchChanged) self.onLinkedPatchChanged(src);
        }
    }
}

@end
