import { keepPatchThenLoad, linkPatch, loadedPatch, loadExample, replacePatch, savePatch } from "./bridge";
import { loadedPatchIsTheUsers } from "./canvas/canvasStore";

/** A patch to load in place of the current one: a preset, a library example or a saved patch. */
export type PatchLoad = { title: string } & (
  | { code: string }
  | { example: string; library: string }
  | { file: string }
);

/** Whether the loaded patch is the user's own, so loading another needs a yes and a copy first. */
export function loadReplacesOwnPatch(load: PatchLoad): boolean {
  const { codeDirty, patchFiles } = loadedPatch();
  // Going from one saved patch to another loses nothing while the first has no unsaved edits.
  if (patchFiles.linked && "file" in load) return codeDirty;
  return loadedPatchIsTheUsers();
}

/** Resolves to false when the user's patch couldn't be kept in a file, or the file to load couldn't be opened: either way it is still the one loaded. */
export function loadPatch(load: PatchLoad): Promise<boolean> {
  // From a linked patch, always let native look: the last save may not have reached the file. It
  // makes no copy when the file already holds the patch.
  const keep = Boolean(loadedPatch().patchFiles.linked) || loadReplacesOwnPatch(load);
  if ("code" in load) {
    const { stamp } = loadedPatch().libraryFiles;
    const code = stamp ? `${stamp}\n${load.code}` : load.code;
    if (keep) return replacePatch(code);
    savePatch(code, { reset: true, reload: true });
  } else if ("example" in load) {
    if (keep) return keepPatchThenLoad({ type: "loadExample", name: load.example, library: load.library });
    loadExample(load.example, load.library);
  } else {
    if (keep) return keepPatchThenLoad({ type: "linkPatch", name: load.file });
    linkPatch(load.file);
  }
  return Promise.resolve(true);
}
