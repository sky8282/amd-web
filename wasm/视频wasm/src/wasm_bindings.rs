use wasm_bindgen::prelude::*;
use js_sys::{Object, Reflect, Uint8Array, Function, Number};
use std::cell::RefCell;
use std::collections::HashMap;

thread_local! {
    static CDM: RefCell<crate::playready::Cdm> = RefCell::new(
        crate::playready::Cdm::new(crate::playready::Device::default_device().unwrap())
    );
    static STREAMS: RefCell<HashMap<String, crate::mv::Stream>> = RefCell::new(HashMap::new());
}

fn with_entropy<R, F: FnOnce(&mut crate::playready::Entropy) -> R>(f: F) -> R {
    let mut entropy_fn = |buf: &mut [u8]| {
        let global = js_sys::global();
        let crypto = Reflect::get(&global, &"crypto".into()).unwrap();
        let get_random_values = Reflect::get(&crypto, &"getRandomValues".into())
            .unwrap().dyn_into::<Function>().unwrap();
        
        let uint8_arr = unsafe { Uint8Array::view(buf) };
        get_random_values.call1(&crypto, &uint8_arr).unwrap();
    };
    let mut entropy = crate::playready::Entropy(&mut entropy_fn);
    f(&mut entropy)
}

#[wasm_bindgen(js_name = mv_challenge)]
pub fn mv_challenge(uri: &str) -> Result<JsValue, JsValue> {
    CDM.with(|cdm_ref| -> Result<JsValue, JsValue> {
        let mut cdm = cdm_ref.borrow_mut();
        let session = with_entropy(|e| cdm.open(e));
        
        let wrm_header = crate::playready::parse_pssh(uri)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
            
        let now = (js_sys::Date::now() / 1000.0) as u64;
        let challenge = with_entropy(|e| cdm.license_challenge(&session, &wrm_header, now, e))
            .map_err(|e| JsValue::from_str(&e.to_string()))?;

        let obj = Object::new();
        Reflect::set(&obj, &"uri".into(), &uri.into()).unwrap();
        Reflect::set(&obj, &"challenge".into(), &challenge.into()).unwrap();
        Reflect::set(&obj, &"session".into(), &session.into()).unwrap();
        Ok(obj.into())
    })
}

#[wasm_bindgen(js_name = mv_license)]
pub fn mv_license(session: &str, license_xml: &str) -> Result<Uint8Array, JsValue> {
    CDM.with(|cdm_ref| -> Result<Uint8Array, JsValue> {
        let cdm = cdm_ref.borrow();
        let keys = cdm.parse_license(session, license_xml.as_bytes())
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
            
        if keys.is_empty() { 
            return Err(JsValue::from_str("No keys found in license")); 
        }
        let key = &keys[0].1;
        Ok(Uint8Array::from(&key[..]))
    })
}

#[wasm_bindgen(js_name = mv_close_session)]
pub fn mv_close_session(session: &str) {
    CDM.with(|c| c.borrow_mut().close(session));
}

#[wasm_bindgen(js_name = mv_init)]
pub fn mv_init(name: &str, raw: &[u8], base: u32) -> Result<Uint8Array, JsValue> {
    let (stream, clear_init) = crate::mv::Stream::open(raw, base)
        .map_err(|e| JsValue::from_str(&e.to_string()))?;
        
    STREAMS.with(|s| s.borrow_mut().insert(name.to_string(), stream));
    Ok(Uint8Array::from(&clear_init[..]))
}

#[wasm_bindgen(js_name = mv_fragment)]
pub fn mv_fragment(name: &str, mut raw: &mut [u8], key: &[u8], mux: bool, sequence: u32) -> Result<Uint8Array, JsValue> {
    STREAMS.with(|s| -> Result<Uint8Array, JsValue> {
        let mut streams = s.borrow_mut();
        let stream = streams.get_mut(name)
            .ok_or_else(|| JsValue::from_str("Stream not found"))?;
            
        let mut key_arr = [0u8; 16];
        let copy_len = key.len().min(16);
        key_arr[..copy_len].copy_from_slice(&key[..copy_len]);
        
        let out = stream.fragment(&mut raw, &key_arr, mux, sequence)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
            
        Ok(Uint8Array::from(&out[..]))
    })
}

#[wasm_bindgen(js_name = mv_mux_init)]
pub fn mv_mux_init(video_name: &str, audio_name: &str, duration: f64) -> Result<Uint8Array, JsValue> {
    STREAMS.with(|s| -> Result<Uint8Array, JsValue> {
        let streams = s.borrow();
        let video = streams.get(video_name)
            .ok_or_else(|| JsValue::from_str("Video stream not found"))?;
        let audio = streams.get(audio_name)
            .ok_or_else(|| JsValue::from_str("Audio stream not found"))?;
            
        let out = crate::mv::mux_init(video, audio, duration)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
            
        Ok(Uint8Array::from(&out[..]))
    })
}

#[wasm_bindgen(js_name = mv_release)]
pub fn mv_release(name: &str) {
    STREAMS.with(|s| s.borrow_mut().remove(name));
}

struct JsSource { handle: Object }
impl crate::readahead::Source for JsSource {
    fn size(&self) -> u64 {
        let get_size = Reflect::get(&self.handle, &"getSize".into()).unwrap().dyn_into::<Function>().unwrap();
        get_size.call0(&self.handle).unwrap().as_f64().unwrap() as u64
    }
    fn read_at(&mut self, buf: &mut [u8], at: u64) -> usize {
        let js_buf = unsafe { Uint8Array::view(buf) };
        let opts = Object::new();
        Reflect::set(&opts, &"at".into(), &Number::from(at as f64)).unwrap();
        let read_fn = Reflect::get(&self.handle, &"read".into()).unwrap().dyn_into::<Function>().unwrap();
        read_fn.call2(&self.handle, &js_buf, &opts).unwrap().as_f64().unwrap() as usize
    }
}

struct JsSink { handle: Object }
impl crate::readahead::Sink for JsSink {
    fn write(&mut self, buf: &[u8]) -> crate::Result<()> {
        let js_buf = unsafe { Uint8Array::view(buf) };
        let write_fn = Reflect::get(&self.handle, &"write".into()).unwrap().dyn_into::<Function>().unwrap();
        write_fn.call1(&self.handle, &js_buf).unwrap();
        Ok(())
    }
}

#[wasm_bindgen(js_name = mv_defrag)]
pub fn mv_defrag(source: Object, target: Object) -> Result<(), JsValue> {
    let js_source = JsSource { handle: source };
    let mut js_target = JsSink { handle: target };
    let opts = crate::defrag::Options::mv();
    
    crate::defrag::defragment(js_source, &mut js_target, &opts)
        .map_err(|e| JsValue::from_str(&e.to_string()))?;
        
    Ok(())
}