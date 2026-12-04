//
//  UPLibraryMigration.h
//  UniversalPlugin
//
//  From library files to library folders. Runs
//  once, before anything else reads the folder: when library/ or examples/ is there and
//  libraries/.migration.json isn't. It never deletes without a copy: library/, examples/ and
//  patches/ are copied to backups/<date> before library folders/ first, and if that copy
//  fails nothing is changed.
//
//    library/default.js  the shipped template, unchanged → the current default;
//                        anything else → a library of yours, "My library"
//    library/<x>.js      → a library of yours named <x>
//    (yours get the default's starters, so + New keeps working)
//    patches/*.js        `// @library: x.js` → the new line for what x.js became; no line →
//                        the line for what default.js became (each patch is snapshotted
//                        into history/ before it is rewritten)
//    examples/*.js       an untouched copy goes (the examples live in the default library
//                        now); an edited one moves to patches/ as "<name> edited.js"
//
//  libraries/.migration.json keeps old name → {id, fp} for projects saved before (their
//  `libraryFile`, or an old stamp). Foundation only: Tools/migrate runs it on a copy.
//

#import <Foundation/Foundation.h>
#import "UPLibraries.h"

NS_ASSUME_NONNULL_BEGIN

@interface UPLibraryMigration : NSObject
// What it did, one line each; empty when there was nothing to migrate.
+ (NSArray<NSString *> *)migrateRoot:(NSURL *)root libraries:(UPLibraries *)libraries bundledDefault:(nullable NSURL *)bundledDefault;
// The old library file names ("default.js", "x.js") and what they became; nil if this folder
// was never migrated.
+ (nullable NSDictionary<NSString *, UPLibraryRef *> *)mappingInRoot:(NSURL *)root;
@end

NS_ASSUME_NONNULL_END
