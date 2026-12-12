// Native JS callbacks exposed on the global object: log, __declareParam, __mediaRequest, __mediaWrite.

use std::sync::atomic::Ordering;

use crate::ffi::JSEngineFreeMediaWrite;
use crate::runtime::JSEngine;
use crate::types::*;

unsafe fn engine_from_args<'a>(args: &v8::FunctionCallbackArguments) -> Option<&'a mut JSEngine> {
    let ext = v8::Local::<v8::External>::try_from(args.data()).ok()?;
    let ptr = ext.value() as *mut JSEngine;
    if ptr.is_null() {
        None
    } else {
        Some(&mut *ptr)
    }
}

fn throw_error(scope: &mut v8::HandleScope, msg: &str) {
    let s = v8::String::new(scope, msg).unwrap();
    let err = v8::Exception::error(scope, s);
    scope.throw_exception(err);
}

pub fn cb_log(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let e = match unsafe { engine_from_args(&args) } {
        Some(e) => e,
        None => return,
    };
    let mut line = String::new();
    for i in 0..args.length() {
        if i > 0 {
            line.push(' ');
        }
        let part = args.get(i).to_rust_string_lossy(scope);
        let remaining = 511usize.saturating_sub(line.len());
        if remaining == 0 {
            break;
        }
        if part.len() <= remaining {
            line.push_str(&part);
        } else {
            let mut end = remaining;
            while end > 0 && !part.is_char_boundary(end) {
                end -= 1;
            }
            line.push_str(&part[..end]);
        }
    }
    e.log_append(&line);
}

pub fn cb_declare_param(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let e = match unsafe { engine_from_args(&args) } {
        Some(e) => e,
        None => return,
    };
    if !e.decls_open {
        throw_error(
            scope,
            "param() must be called at top level or in init(), not in process()",
        );
        return;
    }
    if args.length() < 5 {
        throw_error(scope, "param(): internal error (bad declaration)");
        return;
    }
    let idx_f = args.get(0).number_value(scope).unwrap_or(-1.0);
    if !(idx_f >= 0.0 && idx_f < JSE_MAX_PARAMS as f64) {
        throw_error(
            scope,
            &format!("param(): too many parameters (max {})", JSE_MAX_PARAMS),
        );
        return;
    }
    let idx = idx_f as usize;
    let mut d = JSEParamDecl::default();
    d.used = true;
    let name = args.get(1).to_rust_string_lossy(scope);
    if name.is_empty() {
        write_cstr_buf(&mut d.name, &format!("Param {}", idx + 1));
    } else {
        write_cstr_buf(&mut d.name, &name);
    }
    d.min = args.get(2).number_value(scope).unwrap_or(0.0) as f32;
    d.max = args.get(3).number_value(scope).unwrap_or(1.0) as f32;
    d.def = args.get(4).number_value(scope).unwrap_or(d.min as f64) as f32;
    if args.length() > 5 && args.get(5).is_string() {
        write_cstr_buf(&mut d.unit, &args.get(5).to_rust_string_lossy(scope));
    }
    if args.length() > 6 && args.get(6).is_number() {
        d.curve = args.get(6).number_value(scope).unwrap_or(0.0) as u8;
    }
    if args.length() > 7 && args.get(7).is_number() {
        d.step = args.get(7).number_value(scope).unwrap_or(0.0) as f32;
    }
    if args.length() > 8 && args.get(8).is_string() {
        write_cstr_buf(&mut d.choices, &args.get(8).to_rust_string_lossy(scope));
    }
    if !(d.min < d.max) {
        d.max = d.min + 1.0;
    }
    if d.def < d.min {
        d.def = d.min;
    }
    if d.def > d.max {
        d.def = d.max;
    }
    if d.step < 0.0 {
        d.step = 0.0;
    }
    e.staging_decls[idx] = d;
    if e.apply_param_rule(idx, &d) {
        e.staging_values_changed = true;
    }
}

pub fn cb_media_request(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let e = match unsafe { engine_from_args(&args) } {
        Some(e) => e,
        None => return,
    };
    if args.length() < 1 {
        return;
    }
    let name = args.get(0).to_rust_string_lossy(scope);
    if let Ok(mut st) = e.status.lock() {
        if !st.media_requests.iter().any(|s| s == &name)
            && st.media_requests.len() < JSE_MEDIA_MAX_REQUESTS
        {
            st.media_requests.push(name);
        }
    }
}

pub fn cb_media_write(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let e = match unsafe { engine_from_args(&args) } {
        Some(e) => e,
        None => return,
    };
    if args.length() < 3 || !args.get(1).is_object() {
        throw_error(scope, "media.write(name, [channels], { sampleRate })");
        return;
    }
    if e.pending_media_writes_count.load(Ordering::Acquire) >= JSE_MEDIA_MAX_PENDING_WRITES {
        throw_error(scope, "media.write(): too many pending writes");
        return;
    }

    let name = args.get(0).to_rust_string_lossy(scope);
    let sample_rate = args.get(2).number_value(scope).unwrap_or(48000.0);
    let arr = match v8::Local::<v8::Object>::try_from(args.get(1)) {
        Ok(o) => o,
        Err(_) => {
            throw_error(scope, "media.write(name, [channels], { sampleRate })");
            return;
        }
    };
    let k_len = v8::String::new(scope, "length").unwrap();
    let n = arr
        .get(scope, k_len.into())
        .and_then(|v| v.number_value(scope))
        .unwrap_or(0.0) as u32;
    if n < 1 || n > JSE_MEDIA_MAX_CHANNELS as u32 {
        throw_error(scope, "media.write(): 1 to 8 channels");
        return;
    }

    // Validate types and total sample cap BEFORE allocating any native buffers
    let mut arrays = Vec::with_capacity(n as usize);
    let mut min_frames: u32 = u32::MAX;
    for c in 0..n {
        let v = arr.get_index(scope, c);
        let ta = match v.and_then(|val| v8::Local::<v8::Float32Array>::try_from(val).ok()) {
            Some(t) => t,
            None => {
                throw_error(scope, "media.write(): channels must be Float32Arrays");
                return;
            }
        };
        let frames = (ta.byte_length() / 4) as u32;
        if frames < min_frames {
            min_frames = frames;
        }
        arrays.push(ta);
    }

    if min_frames == 0 || (min_frames as u64) * (n as u64) > 64u64 * 1024 * 1024 {
        throw_error(scope, "media.write(): empty, or more than 64M samples");
        return;
    }

    let w = unsafe { libc::calloc(1, std::mem::size_of::<JSEMediaWrite>()) as *mut JSEMediaWrite };
    if w.is_null() {
        throw_error(scope, "media.write(): out of memory");
        return;
    }
    unsafe {
        write_cstr_buf(&mut (*w).name, &name);
        (*w).sampleRate = sample_rate;
        (*w).channels = n;
        (*w).frames = min_frames;
    }

    let copy_bytes = (min_frames as usize) * 4;
    for (c, ta) in arrays.into_iter().enumerate() {
        unsafe {
            let buf = libc::malloc(copy_bytes) as *mut f32;
            if buf.is_null() {
                JSEngineFreeMediaWrite(w);
                throw_error(scope, "media.write(): out of memory");
                return;
            }
            let slice = std::slice::from_raw_parts_mut(buf as *mut u8, copy_bytes);
            // Copy exactly min_frames floats from the start of the Float32Array
            let copied = ta.copy_contents(slice);
            if copied < copy_bytes {
                std::ptr::write_bytes((buf as *mut u8).add(copied), 0, copy_bytes - copied);
            }
            (*w).data[c] = buf;
        }
    }

    e.pending_media_writes_count.fetch_add(1, Ordering::AcqRel);
    loop {
        let head = e.media_writes.load(Ordering::Acquire);
        unsafe {
            (*w).next = head;
        }
        if e.media_writes
            .compare_exchange_weak(head, w, Ordering::Release, Ordering::Relaxed)
            .is_ok()
        {
            break;
        }
    }
}
