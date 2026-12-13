// Functions only the Windows engine has (jsengine-v8), next to the shared Extension/Sources/JSEngine.h.
#ifndef UP_JSENGINE_WIN_H
#define UP_JSENGINE_WIN_H

#include "JSEngine.h"

#ifdef __cplusplus
extern "C" {
#endif

// Any thread. Requests that lead to a compile are numbered 1, 2, 3…: JSEngineSetLibrarySource,
// JSEngineSetPendingSource (and WithDecls, ResettingParams) and JSEngineRequestReset, also when the
// engine then finds it has nothing to do. Read right after a request this is its number, or a later
// one if another thread asked for something in between: waiting for that is longer, never too short.
uint64_t JSEngineRequestedCompile(JSEngine *e);

// Any thread. The newest request that is done, whether it compiled, failed, was refused or gave way
// to a newer one, which is then done too. Its status was published before: read this first and
// JSEngineCopyStatus after it, and the status is that request's or a newer one's. It only moves
// while the host renders, at the end of a block.
uint64_t JSEngineCompletedCompile(JSEngine *e);

// Any thread. The number of the newest request this thread made to this engine (0 if none): read it
// right after the request, and it is that request's, whatever other threads asked for meanwhile.
// A thread remembers this for the 16 engines it asked most recently (0 for one asked before them).
uint64_t JSEngineLastRequestFromThisThread(JSEngine *e);

// Any thread. What request `request` came to, with the status (patch text, isError, library text)
// of the block that took it, as it was right after that block's compiles: a media callback, reset()
// or process() in that block or later changes JSEngineCopyStatus's status, never this. Each block
// takes every request waiting, so one result answers all of them (a library and a patch saved
// together). Doesn't touch JSEngineCopyStatus's "changed" flag. Buffers may be NULL. Returns:
#define JSE_COMPILE_PENDING 0    // not taken yet (or request 0): texts empty
#define JSE_COMPILE_DONE 1       // it ran: the texts are what it came to
#define JSE_COMPILE_REPLACED 2   // a newer request of its kind took its place before the engine got to it, so
                                 // it never ran: the texts are what that block (and the newer one) came to
#define JSE_COMPILE_FORGOTTEN 3  // done, but 8 newer blocks have taken requests since: texts empty
int JSEngineCopyCompileResult(JSEngine *e, uint64_t request, char *status, size_t statusCap, bool *isError,
                              char *library, size_t libraryCap);

// Render thread. How many more events JSEnginePushMIDI takes before the block is full (0 before
// JSEngineAllocate). JSEngineDrainQueuedMIDI uses the same room and leaves what doesn't fit queued.
uint32_t JSEngineMIDIRoom(JSEngine *e);

// Any thread but the render thread. JSEngineQueueMIDI, and whether the event got a place.
bool JSEngineTryQueueMIDI(JSEngine *e, const uint8_t *data, uint32_t length);

#ifdef __cplusplus
}
#endif

#endif /* UP_JSENGINE_WIN_H */
