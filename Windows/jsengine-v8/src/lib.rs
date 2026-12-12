// Windows V8 JIT implementation of Extension/Sources/JSEngine.h.
// Modular layout:
//   - types.rs:     C ABI structs, constants, low-level string/atomic helpers
//   - watchdog.rs:  V8 platform init, generation-tokenized watchdog, TryCatch helpers
//   - callbacks.rs: Native JS globals (log, __declareParam, __mediaRequest, __mediaWrite)
//   - runtime.rs:   JSEngine context lifecycle, compile, media drain, audio block render
//   - ffi.rs:       extern "C" FFI exports and thread-safe JSEngineCheckSyntax

mod callbacks;
mod ffi;
mod runtime;
mod types;
mod watchdog;

pub use ffi::*;
pub use types::{JSEMediaWrite, JSEParamDecl};

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::CString;
    use std::path::PathBuf;
    use std::thread;

    #[test]
    fn multithread_audio_pool_and_syntax_check() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf();
        let rt_src = std::fs::read_to_string(root.join("Extension/Resources/runtime.js")).unwrap();
        let lib_src =
            std::fs::read_to_string(root.join("Extension/Resources/default-library/library.js"))
                .unwrap();
        let patch_src = r#"
const cutoff = param("Cutoff", { min: 100, max: 12000, default: 2400, unit: "Hz", curve: "log" });
const reso = param("Resonance", { min: 0.5, max: 10, default: 1 });
const release = param("Release", { min: 0.01, max: 4, default: 0.3, unit: "s" });
const level = param("Level", { min: 0, max: 1, default: 0.5 });

class MyVoice extends Voice {
  constructor() {
    super();
    const env = new ADSR(0.005, 0.2, 0.7, release);
    this.outL = this.pitch.saw().lpf(cutoff, reso).mul(env).mul(() => 0.2 * level.value);
  }
}
const synth = new Synth({ voice: MyVoice, maxVoices: 8 });
const out = synth.limit();
function onMidi(m) { synth.onMidi(m); }
function process(inputs, outputs) { outputs[0] = outputs[1] = out.value; }
"#;

        unsafe {
            let e = JSEngineCreate();
            assert!(!e.is_null());

            let rt_c = CString::new(rt_src).unwrap();
            let lib_c = CString::new(lib_src).unwrap();
            let lib_name_c = CString::new("library.js").unwrap();
            let patch_c = CString::new(patch_src).unwrap();

            JSEngineSetRuntimeSource(e, rt_c.as_ptr());
            JSEngineSetLibrarySource(e, lib_c.as_ptr(), lib_name_c.as_ptr());
            JSEngineSetPendingSource(e, patch_c.as_ptr());
            JSEngineAllocate(e, 48000.0, 512, 0, 2);

            // Simulate Ableton Live's multi-threaded audio worker pool:
            // run consecutive audio blocks across 12 distinct OS threads with varying stack sizes.
            let eng_addr = e as usize;
            for t in 0..12usize {
                let stack_bytes = (1 + (t % 4)) * 512 * 1024;
                let h = thread::Builder::new()
                    .name(format!("daw-audio-{}", t))
                    .stack_size(stack_bytes)
                    .spawn(move || {
                        let ptr = eng_addr as *mut runtime::JSEngine;
                        if t == 1 {
                            let note_on: [u8; 3] = [0x90, 60, 100];
                            JSEnginePushMIDI(ptr, 0, note_on.as_ptr(), 3);
                        }
                        for _ in 0..10 {
                            let ok = JSEngineProcess(ptr, 256);
                            assert!(ok, "JSEngineProcess failed on DAW audio thread {}", t);
                            JSEngineClearMIDI(ptr);
                        }
                    })
                    .unwrap();
                h.join().unwrap();
            }

            let mut status_buf = [0i8; 1024];
            let mut lib_buf = [0i8; 256];
            let mut log_buf = [0i8; 256];
            let mut is_err = false;
            JSEngineRepublishStatus(e);
            assert!(JSEngineCopyStatus(
                e,
                status_buf.as_mut_ptr(),
                status_buf.len(),
                &mut is_err,
                lib_buf.as_mut_ptr(),
                lib_buf.len(),
                log_buf.as_mut_ptr(),
                log_buf.len(),
            ));
            let status_str = std::ffi::CStr::from_ptr(status_buf.as_ptr())
                .to_string_lossy()
                .into_owned();
            assert!(!is_err, "unexpected engine error: {}", status_str);

            // Also stress JSEngineCheckSyntax concurrently across 8 OS threads
            let mut handles = Vec::new();
            for i in 0..8 {
                handles.push(thread::spawn(move || {
                    let good = CString::new("function process(i, o) { o[0] = 0; }").unwrap();
                    let bad = CString::new("function process( { broken").unwrap();
                    let url = CString::new("dsp.js").unwrap();
                    let mut err_buf = [0i8; 512];
                    assert!(JSEngineCheckSyntax(
                        good.as_ptr(),
                        true,
                        url.as_ptr(),
                        err_buf.as_mut_ptr(),
                        err_buf.len(),
                    ));
                    assert!(!JSEngineCheckSyntax(
                        bad.as_ptr(),
                        true,
                        url.as_ptr(),
                        err_buf.as_mut_ptr(),
                        err_buf.len(),
                    ));
                    let err_s = std::ffi::CStr::from_ptr(err_buf.as_ptr())
                        .to_string_lossy()
                        .into_owned();
                    assert!(!err_s.is_empty(), "expected syntax error on thread {}", i);
                }));
            }
            for h in handles {
                h.join().unwrap();
            }

            JSEngineDeallocate(e);
            JSEngineDestroy(e);
        }
    }
}
