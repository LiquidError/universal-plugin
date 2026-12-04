// tests/native/libraries.m — UPLibraries against a scratch folder: how an @library line resolves
// (the rules above -resolve: in UPLibraries.h), the line itself, and making / copying / renaming / deleting.
// Built and run by tests/run.sh: libraries <empty folder>, from the repo root.
#import <Foundation/Foundation.h>
#import "UPLibraries.h"
static int fails = 0;
static void check(BOOL ok, NSString *what) { printf("%s  %s\n", ok ? "ok  " : "FAIL", what.UTF8String); if (!ok) fails++; }
int main(int argc, const char **argv) { @autoreleasepool {
  NSURL *root = [NSURL fileURLWithPath:@(argv[1])];
  NSURL *def = [NSURL fileURLWithPath:@"Extension/Resources/default-library"], *empty = [NSURL fileURLWithPath:@"Extension/Resources/empty-library"];
  UPLibraries *L = [[UPLibraries alloc] initWithRoot:root bundledDefault:def emptyLibrary:empty];
  NSString *dfp = L.defaultFingerprint;
  UPResolvedLibrary *r = [L resolve:nil];
  check([r.ref.ident isEqual:@"default"] && [r.ref.fingerprint isEqual:dfp] && !r.note, @"nothing → current default");
  r = [L resolve:[UPLibraryRef refWithId:@"default" fingerprint:@"000000000000"]];
  check([r.ref.fingerprint isEqual:dfp] && r.note, @"default <missing fp> → current, with a note");
  NSString *mine = [L createLibraryNamed:@"Mine"];
  r = [L resolve:[UPLibraryRef refWithId:mine fingerprint:nil]];
  check(r.yours && r.editable && !r.ref.fingerprint && [r.name isEqual:@"Mine"], @"<uuid> yours → live, editable");
  NSString *live = [L liveFingerprintOf:mine];
  r = [L resolve:[UPLibraryRef refWithId:mine fingerprint:live]];
  check(r.yours && !r.note, @"<uuid> <its current fp> → live");
  r = [L resolve:[UPLibraryRef refWithId:mine fingerprint:@"abcdefabcdef"]];
  check(r.yours && r.note, @"<uuid> <old fp>, no frozen copy → live with a note");
  NSString *other = @"11111111-2222-4333-8444-555555555555";
  NSURL *v = [[[root URLByAppendingPathComponent:@"library-versions"] URLByAppendingPathComponent:other] URLByAppendingPathComponent:@"aaaaaaaaaaaa"];
  [NSFileManager.defaultManager createDirectoryAtURL:v withIntermediateDirectories:YES attributes:nil error:nil];
  [@"Nina's kit\n" writeToURL:[v URLByAppendingPathComponent:@"name.txt"] atomically:YES encoding:NSUTF8StringEncoding error:nil];
  r = [L resolve:[UPLibraryRef refWithId:other fingerprint:@"aaaaaaaaaaaa"]];
  check(!r.yours && !r.editable && [r.ref.fingerprint isEqual:@"aaaaaaaaaaaa"] && [r.name isEqual:@"Nina's kit"], @"<uuid> <fp> frozen → that version, read-only");
  r = [L resolve:[UPLibraryRef refWithId:other fingerprint:nil]];
  check([r.ref.fingerprint isEqual:@"aaaaaaaaaaaa"] && !r.note, @"<uuid> not yours, no fp → newest version");
  r = [L resolve:[UPLibraryRef refWithId:@"99999999-2222-4333-8444-555555555555" fingerprint:nil]];
  check([r.ref.ident isEqual:@"default"] && r.note, @"unknown uuid → default, with a note");
  NSString *legacy = nil;
  UPLibraryRef *ref = [UPLibraries refInSource:@"// title\n// @library: DEFAULT 4C4634E25259 (Default)\ncode" legacyName:&legacy];
  check([ref.ident isEqual:@"default"] && [ref.fingerprint isEqual:@"4c4634e25259"], @"line parsed, case-insensitive, name ignored");
  ref = [UPLibraries refInSource:@"// t\n// @library: my lib.js\n" legacyName:&legacy];
  check(!ref && [legacy isEqual:@"my lib.js"], @"old line → legacy name");
  ref = [UPLibraries refInSource:@"const x = 1;\n// @library: default\n" legacyName:&legacy];
  check(!ref && !legacy, @"a line after code doesn't count");
  NSString *out = [UPLibraries source:@"// title\n// @library: old.js\nx" withStampLine:@"// @library: default 4c4634e25259 (Default)"];
  check([out isEqual:@"// @library: default 4c4634e25259 (Default)\n// title\nx"], @"stamp replaces the old line, as the first line");
  out = [UPLibraries source:@"// Title — the first\n// sentence goes on\n//\n// more\n\ncode" withStampLine:@"// @library: default"];
  check([out isEqual:@"// @library: default\n// Title — the first\n// sentence goes on\n//\n// more\n\ncode"], @"stamp is the first line, above the opening comment");
  out = [UPLibraries source:@"// Title — the first\n// @library: default\n// sentence goes on\n\ncode" withStampLine:@"// @library: default"];
  check([out isEqual:@"// @library: default\n// Title — the first\n// sentence goes on\n\ncode"], @"a stamp inside the comment moves to the first line");
  out = [UPLibraries source:@"const x = 1;" withStampLine:@"// @library: default"];
  check([out isEqual:@"// @library: default\nconst x = 1;"], @"stamp at the top when there's no title");
  NSString *copy = [L copyLibrary:[L resolve:nil] named:@"Default (copy)"];
  r = [L resolve:[UPLibraryRef refWithId:copy fingerprint:nil]];
  check(r.editable && [[L liveFingerprintOf:copy] isEqual:dfp], @"Make my own copy: editable, same fingerprint as the default");
  check(![NSFileManager.defaultManager fileExistsAtPath:[r.folder URLByAppendingPathComponent:@"origin.txt"].path], @"the copy has no origin.txt");
  check([L renameLibrary:copy to:@"Renamed"] && [[L resolve:[UPLibraryRef refWithId:copy fingerprint:nil]].name isEqual:@"Renamed"], @"rename");
  check([L deleteLibrary:copy] && ![L resolve:[UPLibraryRef refWithId:copy fingerprint:nil]].yours, @"delete → gone, resolves to the default");
  check(![L deleteLibrary:@"default"], @"the default can't be deleted");
  NSArray *names = [[L listing] valueForKey:@"name"];
  check([names isEqual:@[@"Mine", @"Default", @"Nina's kit"]], [@"listing: yours, default, received — " stringByAppendingString:[names componentsJoinedByString:@", "]]);
  return fails ? 1 : 0;
}}
