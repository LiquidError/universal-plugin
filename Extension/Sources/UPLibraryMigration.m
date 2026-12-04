//
//  UPLibraryMigration.m
//  UniversalPlugin
//

#import "UPLibraryMigration.h"
#include <CommonCrypto/CommonDigest.h>

static NSString *UPMRead(NSURL *u) {
    return u ? [NSString stringWithContentsOfURL:u encoding:NSUTF8StringEncoding error:nil] : nil;
}

static NSString *UPMSHA256(NSString *s) {
    NSData *d = [s dataUsingEncoding:NSUTF8StringEncoding];
    unsigned char h[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(d.bytes, (CC_LONG)d.length, h);
    NSMutableString *hex = [NSMutableString string];
    for (int i = 0; i < CC_SHA256_DIGEST_LENGTH; i++) [hex appendFormat:@"%02x", h[i]];
    return hex;
}

static NSArray<NSString *> *UPMJSNames(NSURL *dir) {
    NSMutableArray *names = [NSMutableArray array];
    for (NSURL *u in [NSFileManager.defaultManager contentsOfDirectoryAtURL:dir includingPropertiesForKeys:nil
                                                                    options:NSDirectoryEnumerationSkipsHiddenFiles error:nil])
        if ([u.pathExtension isEqualToString:@"js"]) [names addObject:u.lastPathComponent];
    return [names sortedArrayUsingSelector:@selector(compare:)];
}

static NSDateFormatter *UPMFormatter(NSString *format) {
    NSDateFormatter *f = [[NSDateFormatter alloc] init];
    f.dateFormat = format;
    f.locale = [NSLocale localeWithLocaleIdentifier:@"en_US_POSIX"];
    return f;
}

@implementation UPLibraryMigration

+ (NSURL *)mappingURLInRoot:(NSURL *)root {
    return [[root URLByAppendingPathComponent:@"libraries" isDirectory:YES] URLByAppendingPathComponent:@".migration.json"];
}

+ (NSDictionary<NSString *, UPLibraryRef *> *)mappingInRoot:(NSURL *)root {
    NSData *d = [NSData dataWithContentsOfURL:[self mappingURLInRoot:root]];
    NSDictionary *json = d ? [NSJSONSerialization JSONObjectWithData:d options:0 error:nil] : nil;
    if (![json isKindOfClass:[NSDictionary class]]) return nil;
    NSMutableDictionary *out = [NSMutableDictionary dictionary];
    for (NSString *k in json) {
        UPLibraryRef *r = [UPLibraryRef refFromObject:json[k]];
        if (r && [k isKindOfClass:[NSString class]]) out[k] = r;
    }
    return out;
}

// history/<stem>/<time>.js, as UPFileSync writes them.
+ (BOOL)snapshot:(NSURL *)file root:(NSURL *)root {
    NSFileManager *fm = NSFileManager.defaultManager;
    NSURL *dir = [[root URLByAppendingPathComponent:@"history" isDirectory:YES]
                  URLByAppendingPathComponent:file.lastPathComponent.stringByDeletingPathExtension isDirectory:YES];
    if (![fm createDirectoryAtURL:dir withIntermediateDirectories:YES attributes:nil error:nil]) return NO;
    NSString *stamp = [UPMFormatter(@"yyyy-MM-dd'T'HH-mm-ss.SSS") stringFromDate:[NSDate date]];
    return [fm copyItemAtURL:file toURL:[dir URLByAppendingPathComponent:[stamp stringByAppendingString:@".js"]] error:nil];
}

+ (NSArray<NSString *> *)migrateRoot:(NSURL *)root libraries:(UPLibraries *)libs bundledDefault:(NSURL *)bundledDefault {
    NSFileManager *fm = NSFileManager.defaultManager;
    NSURL *libraryDir = [root URLByAppendingPathComponent:@"library" isDirectory:YES];
    NSURL *examplesDir = [root URLByAppendingPathComponent:@"examples" isDirectory:YES];
    NSURL *patchesDir = [root URLByAppendingPathComponent:@"patches" isDirectory:YES];
    BOOL hasLibrary = [fm fileExistsAtPath:libraryDir.path], hasExamples = [fm fileExistsAtPath:examplesDir.path];
    if ((!hasLibrary && !hasExamples) || [fm fileExistsAtPath:[self mappingURLInRoot:root].path]) return @[];

    NSMutableArray<NSString *> *notes = [NSMutableArray array];

    // 1. The copy, first: no copy, no change.
    NSString *when = [UPMFormatter(@"yyyy-MM-dd HH.mm") stringFromDate:[NSDate date]];
    NSURL *backup = [[root URLByAppendingPathComponent:@"backups" isDirectory:YES]
                     URLByAppendingPathComponent:[when stringByAppendingString:@" before library folders"] isDirectory:YES];
    if (![fm createDirectoryAtURL:backup withIntermediateDirectories:YES attributes:nil error:nil]) {
        return @[@"library migration skipped: could not make a backup folder"];
    }
    for (NSURL *dir in @[libraryDir, examplesDir, patchesDir]) {
        if (![fm fileExistsAtPath:dir.path]) continue;
        NSError *err = nil;
        if (![fm copyItemAtURL:dir toURL:[backup URLByAppendingPathComponent:dir.lastPathComponent] error:&err]) {
            return @[[NSString stringWithFormat:@"library migration skipped: could not back up %@/ (%@)", dir.lastPathComponent, err.localizedDescription]];
        }
    }
    [notes addObject:[NSString stringWithFormat:@"copied library/, examples/ and patches/ to backups/%@/", backup.lastPathComponent]];

    // 2. Libraries.
    NSString *template = bundledDefault ? UPMRead([bundledDefault URLByAppendingPathComponent:@"library.js"]) : nil;
    UPLibraryRef *currentDefault = [UPLibraryRef refWithId:UPDefaultLibraryId fingerprint:libs.defaultFingerprint];
    NSMutableDictionary<NSString *, UPLibraryRef *> *mapping = [NSMutableDictionary dictionary];
    mapping[@"default.js"] = currentDefault;
    for (NSString *file in UPMJSNames(libraryDir)) {
        NSString *code = UPMRead([libraryDir URLByAppendingPathComponent:file]);
        if (!code) { [notes addObject:[NSString stringWithFormat:@"library/%@: could not read it; left in the backup", file]]; continue; }
        BOOL isDefault = [file isEqualToString:@"default.js"];
        if (isDefault && template && [code isEqualToString:template]) {
            [notes addObject:@"library/default.js: the shipped default, unchanged \xE2\x86\x92 the default library"];
            continue;
        }
        NSString *name = isDefault ? @"My library" : file.stringByDeletingPathExtension;
        if (name.length > 60) name = [name substringToIndex:60];
        NSString *ident = [libs createLibraryNamed:name code:code];
        if (!ident) { [notes addObject:[NSString stringWithFormat:@"library/%@: could not make a library of it; left in the backup", file]]; continue; }
        mapping[file] = [UPLibraryRef refWithId:ident fingerprint:nil];
        [notes addObject:[NSString stringWithFormat:@"library/%@ \xE2\x86\x92 \"%@\", a library of yours (libraries/%@/)", file, name, ident]];
    }

    // 3. Patches name the library they ran with.
    NSString *(^lineFor)(UPLibraryRef *) = ^(UPLibraryRef *r) { return [UPLibraries stampLineFor:[libs resolve:r]]; };
    for (NSString *file in UPMJSNames(patchesDir)) {
        NSURL *u = [patchesDir URLByAppendingPathComponent:file];
        NSString *src = UPMRead(u);
        if (!src) continue;
        NSString *legacy = nil;
        if ([UPLibraries refInSource:src legacyName:&legacy]) continue;   // already says it the new way
        UPLibraryRef *r = legacy ? mapping[legacy] : mapping[@"default.js"];
        if (legacy && !r) {
            [notes addObject:[NSString stringWithFormat:@"patches/%@ named library/%@, which wasn't there \xE2\x86\x92 the default library", file, legacy]];
            r = currentDefault;
        }
        NSString *out = [UPLibraries source:src withStampLine:lineFor(r)];
        if ([out isEqualToString:src]) continue;
        if (![self snapshot:u root:root] || ![out writeToURL:u atomically:YES encoding:NSUTF8StringEncoding error:nil]) {
            [notes addObject:[NSString stringWithFormat:@"patches/%@: could not rewrite its @library line", file]];
        }
    }
    [notes addObject:@"patches/: each names its library on an @library line (history/ has each one as it was)"];

    // 4. Examples: untouched copies go; edited ones become patches.
    NSData *mdata = [NSData dataWithContentsOfURL:[examplesDir URLByAppendingPathComponent:@".installed.json"]];
    NSDictionary *manifest = mdata ? [NSJSONSerialization JSONObjectWithData:mdata options:0 error:nil] : nil;
    if (![manifest isKindOfClass:[NSDictionary class]]) manifest = @{};
    for (NSString *file in UPMJSNames(examplesDir)) {
        NSString *src = UPMRead([examplesDir URLByAppendingPathComponent:file]);
        if (!src || [UPMSHA256(src) isEqualToString:manifest[file]]) continue;
        NSString *stem = file.stringByDeletingPathExtension;
        NSURL *dst = [patchesDir URLByAppendingPathComponent:[stem stringByAppendingString:@" edited.js"]];
        for (int i = 2; [fm fileExistsAtPath:dst.path] && i < 100; i++)
            dst = [patchesDir URLByAppendingPathComponent:[NSString stringWithFormat:@"%@ edited %d.js", stem, i]];
        [fm createDirectoryAtURL:patchesDir withIntermediateDirectories:YES attributes:nil error:nil];
        NSString *out = [UPLibraries source:src withStampLine:lineFor(mapping[@"default.js"])];
        if ([out writeToURL:dst atomically:YES encoding:NSUTF8StringEncoding error:nil])
            [notes addObject:[NSString stringWithFormat:@"examples/%@ (edited) \xE2\x86\x92 patches/%@", file, dst.lastPathComponent]];
    }

    // 5. The old folders go (they're in the backup), and the mapping stays for old projects.
    if (hasLibrary) [fm removeItemAtURL:libraryDir error:nil];
    if (hasExamples) [fm removeItemAtURL:examplesDir error:nil];
    NSMutableDictionary *json = [NSMutableDictionary dictionary];
    for (NSString *k in mapping) json[k] = [mapping[k] dictionaryWithName:nil];
    NSData *out = [NSJSONSerialization dataWithJSONObject:json options:NSJSONWritingPrettyPrinted | NSJSONWritingSortedKeys error:nil];
    [out writeToURL:[self mappingURLInRoot:root] atomically:YES];
    [notes addObject:@"removed library/ and examples/ (the copies are in the backup)"];
    [[[notes componentsJoinedByString:@"\n"] stringByAppendingString:@"\n"] writeToURL:[backup URLByAppendingPathComponent:@"what changed.txt"]
                                                                            atomically:YES encoding:NSUTF8StringEncoding error:nil];
    return notes;
}

@end
