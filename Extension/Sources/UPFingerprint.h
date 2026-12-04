// UPFingerprint — the fingerprint of a library folder.
//
// SHA-256 over the folder's regular files, in byte order of their relative paths
// ('/'-separated), each fed as  path \0 <decimal length> \0 contents . Skipped: name.txt and
// origin.txt at the top (a rename or a note about where a copy came from is not a new
// version), and anything with a path component starting with '.' (Finder's .DS_Store must
// not make a version). Line endings of .js, .md and .txt files are normalized to \n first
// (the length is the normalized one). Symbolic links are skipped. A folder is named by the
// first 12 hex digits (UP_FINGERPRINT_SHORT).
//
// Plain C (CommonCrypto): the extension and Tools/uprender (--fingerprint) share it, and
// tests/js/fingerprint.test.js checks it against tests/js/fingerprint.js.

#ifndef UPFingerprint_h
#define UPFingerprint_h

#ifdef __cplusplus
extern "C" {
#endif

#define UP_FINGERPRINT_SHORT 12

// Writes the 64 hex digits and a NUL to `hex`. Returns 0, or -1 if the folder can't be read
// (a file that can't be read fails the whole fingerprint rather than give a wrong one).
int UPFingerprintFolder(const char *dir, char hex[65]);

#ifdef __cplusplus
}
#endif

#endif
