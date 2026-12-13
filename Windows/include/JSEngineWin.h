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

// Render thread. How many more events JSEnginePushMIDI takes before the block is full (0 before
// JSEngineAllocate). JSEngineDrainQueuedMIDI uses the same room.
uint32_t JSEngineMIDIRoom(JSEngine *e);

// Any thread but the render thread. JSEngineQueueMIDI, and whether the event got a place.
bool JSEngineTryQueueMIDI(JSEngine *e, const uint8_t *data, uint32_t length);

#ifdef __cplusplus
}
#endif

#endif /* UP_JSENGINE_WIN_H */
