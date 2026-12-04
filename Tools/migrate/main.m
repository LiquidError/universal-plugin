// migrate — runs the library-folder migration (UPLibraryMigration) on a folder, the way the
// plug-in does on its first launch. For trying it on a copy of ~/Music/Universal Plug-In:
//
//   Tools/migrate/migrate.sh <copy of the folder>
//
// installs the default library into it, migrates, prints what changed.
#import <Foundation/Foundation.h>
#import "UPLibraries.h"
#import "UPLibraryMigration.h"

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc != 4) { fprintf(stderr, "usage: migrate <folder> <default-library dir> <empty-library dir>\n"); return 2; }
        NSURL *root = [NSURL fileURLWithPath:@(argv[1]) isDirectory:YES];
        NSURL *def = [NSURL fileURLWithPath:@(argv[2]) isDirectory:YES];
        NSURL *empty = [NSURL fileURLWithPath:@(argv[3]) isDirectory:YES];
        UPLibraries *libs = [[UPLibraries alloc] initWithRoot:root bundledDefault:def emptyLibrary:empty];
        for (NSString *n in libs.notes) printf("libraries: %s\n", n.UTF8String);
        NSArray *notes = [UPLibraryMigration migrateRoot:root libraries:libs bundledDefault:def];
        if (!notes.count) printf("nothing to migrate\n");
        for (NSString *n in notes) printf("migration: %s\n", n.UTF8String);
    }
    return 0;
}
