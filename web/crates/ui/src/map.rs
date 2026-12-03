//! 지도 탭: Mapbox GL (Streets 스타일 + 3D 건물). Standard 스타일(그림자·조명·3D 나무·랜드마크 모형)은 폰에서 너무 버벅여서 가벼운 Streets에 건물 높이만 세워요. 토큰은 관리 탭에서 넣고 서버(meta/mapbox)에 저장돼요.
//! Mapbox GL은 Mapbox가 JS로만 주는 라이브러리라 `app/vendor/`에 그대로 두고 (우리 코드가 아니에요), 부르는 쪽은 모두 러스트예요.
//! CSP를 지키려고 blob 워커 대신 따로 둔 워커 파일을 쓰는 CSP 묶음(mapbox-gl-csp.js)을 써요. 지도 탭을 처음 열 때만 받아요.
//! 위치 권한은 묻지 않아요 (처음엔 서울, 마지막으로 본 자리를 기억해요).

use std::cell::{Cell, RefCell};

use js_sys::Reflect;
use wasm_bindgen::prelude::*;
use wasm_bindgen::JsCast;

use crate::dom::{self, by_id};

const LIB: &str = "app/vendor/mapbox-gl-csp.js?v=3.34.2";
const WORKER: &str = "app/vendor/mapbox-gl-csp-worker.js?v=3.34.2";
const CSS: &str = "app/vendor/mapbox-gl.css?v=3.34.2";
const STYLE: &str = "mapbox://styles/mapbox/streets-v12";
/// 폰은 화면 밀도가 3배라 지도가 그리는 점이 너무 많아요. 2배까지만 그려요 (글씨는 거의 그대로 선명해요)
const MAX_DPR: f64 = 2.0;

/// Mapbox는 지도 옵션 없이 window.devicePixelRatio를 바로 읽어요. 그래서 라이브러리를 붙이기 전에 그 값을 2배까지로 막아요.
/// 그림판(canvas)에 그리는 곳만 이 값을 읽고, 글자·사진 같은 화면 모양은 브라우저가 진짜 밀도로 그려서 그대로예요
fn cap_dpr() {
    let w = js_sys::global();
    let real = get(&w, "devicePixelRatio").as_f64().unwrap_or(1.0);
    if real <= MAX_DPR {
        return;
    }
    let getter = Closure::<dyn Fn() -> f64>::new(|| MAX_DPR).into_js_value();
    let desc = dom::obj(&[("get", getter), ("configurable", JsValue::TRUE)]);
    let (wo, d): (&js_sys::Object, &js_sys::Object) = (w.unchecked_ref(), desc.unchecked_ref());
    let _ = js_sys::Object::define_property(wo, &JsValue::from_str("devicePixelRatio"), d);
}

thread_local! {
    static BOUND: Cell<bool> = const { Cell::new(false) };
    static BTN: Cell<bool> = const { Cell::new(false) };
    /// 라이브러리를 받는 중이거나 받았어요
    static LOADING: Cell<bool> = const { Cell::new(false) };
    /// 띄운 지도 (mapboxgl.Map)
    static MAP: RefCell<Option<JsValue>> = const { RefCell::new(None) };
    /// Mapbox 토큰 (세션마다 한 번만 읽어요)
    static KEY: RefCell<Option<String>> = const { RefCell::new(None) };
    static MANAGE_BOUND: Cell<bool> = const { Cell::new(false) };
    /// 내 위치 표시 (파란 점 Marker)와 위치 보기 번호
    static ME: RefCell<Option<JsValue>> = const { RefCell::new(None) };
    static WATCH: Cell<Option<i32>> = const { Cell::new(None) };
}

/// 운전할 때 쓰는 것(길 이름·번호 표지·일방통행 화살표·교차로·신호·교통)은 지도에서 숨겨요
const DRIVING: [&str; 9] = ["road-label", "shield", "oneway", "intersection", "turning", "traffic", "signal", "motorway-junction", "road-exit"];
fn hide_driving(m: &JsValue) {
    let layers = get(&call(m, "getStyle", &[]), "layers");
    for l in js_sys::Array::from(&layers).iter() {
        let id = get(&l, "id").as_string().unwrap_or_default();
        if DRIVING.iter().any(|k| id.contains(k)) {
            call(m, "setLayoutProperty", &[JsValue::from_str(&id), JsValue::from_str("visibility"), JsValue::from_str("none")]);
        }
    }
}

fn geo() -> JsValue {
    get(&web_sys::window().map(|w| w.navigator().into()).unwrap_or(JsValue::UNDEFINED), "geolocation")
}
fn set_loc_btn(on: bool) {
    if let Some(b) = by_id("map-loc") {
        let _ = b.class_list().toggle_with_force("on", on);
    }
}
/// 내 위치를 따라가며 파란 점을 그려요. 처음 누를 때만 휴대폰이 권한을 물어요. center면 그 자리로 옮겨요
fn locate(center: bool) {
    let g = geo();
    if g.is_undefined() || WATCH.get().is_some() {
        if center {
            fly_to_me();
        }
        return;
    }
    let first = std::rc::Rc::new(Cell::new(center));
    let ok = Closure::<dyn FnMut(JsValue)>::new(move |pos: JsValue| {
        let c = get(&pos, "coords");
        let (la, lo) = (get(&c, "latitude").as_f64().unwrap_or(0.0), get(&c, "longitude").as_f64().unwrap_or(0.0));
        let Some(m) = MAP.with(|m| m.borrow().clone()) else { return };
        let me = ME.with(|x| x.borrow().clone());
        match me {
            Some(me) => {
                call(&me, "setLngLat", &[arr(&[lo, la])]);
            }
            None => {
                let Ok(el) = dom::doc().create_element("div") else { return };
                el.set_class_name("map-me");
                let Ok(ctor) = get(&gl(), "Marker").dyn_into::<js_sys::Function>() else { return };
                let Ok(mk) = Reflect::construct(&ctor, &js_sys::Array::of1(&dom::obj(&[("element", el.into())]))) else { return };
                let mk: JsValue = mk.into();
                call(&mk, "setLngLat", &[arr(&[lo, la])]);
                call(&mk, "addTo", &[m.clone()]);
                ME.with(|x| *x.borrow_mut() = Some(mk));
            }
        }
        set_loc_btn(true);
        dom::store_set("map-loc", "1");
        if first.replace(false) {
            fly_to_me();
        }
    })
    .into_js_value();
    let err = Closure::<dyn FnMut(JsValue)>::new(move |_e: JsValue| {
        WATCH.set(None);
        set_loc_btn(false);
        dom::store_set("map-loc", "");
        crate::shell::toast("내 위치를 가져오지 못했어요. 휴대폰 설정에서 이 사이트의 위치 권한을 허용해 주세요");
    })
    .into_js_value();
    let opts = dom::obj(&[("enableHighAccuracy", JsValue::TRUE), ("maximumAge", 5000.0.into()), ("timeout", 20000.0.into())]);
    let id = call(&g, "watchPosition", &[ok, err, opts]);
    WATCH.set(id.as_f64().map(|v| v as i32));
}
fn fly_to_me() {
    let (Some(m), Some(me)) = (MAP.with(|m| m.borrow().clone()), ME.with(|x| x.borrow().clone())) else { return };
    let ll = call(&me, "getLngLat", &[]);
    let z = call(&m, "getZoom", &[]).as_f64().unwrap_or(15.0).max(16.0);
    call(&m, "easeTo", &[dom::obj(&[("center", ll), ("zoom", z.into()), ("duration", 900.0.into())])]);
}

fn get(o: &JsValue, k: &str) -> JsValue {
    Reflect::get(o, &JsValue::from_str(k)).unwrap_or(JsValue::UNDEFINED)
}
fn call(o: &JsValue, f: &str, args: &[JsValue]) -> JsValue {
    let Ok(func) = get(o, f).dyn_into::<js_sys::Function>() else { return JsValue::UNDEFINED };
    func.apply(o, &args.iter().cloned().collect::<js_sys::Array>()).unwrap_or(JsValue::UNDEFINED)
}
fn gl() -> JsValue {
    get(&js_sys::global(), "mapboxgl")
}
fn arr(v: &[f64]) -> JsValue {
    v.iter().map(|x| JsValue::from_f64(*x)).collect::<js_sys::Array>().into()
}

/// 마지막으로 본 자리 (위도, 경도, 확대, 기울기, 방향). 처음엔 서울 시청 쪽을 비스듬히 봐요
fn last_view() -> (f64, f64, f64, f64, f64) {
    let p: Vec<f64> = dom::store_get("map-last", "").split(',').filter_map(|x| x.parse().ok()).collect();
    match p.as_slice() {
        [la, lo, z, pi, b] => (la.clamp(-85.0, 85.0), *lo, z.clamp(1.0, 22.0), pi.clamp(0.0, 85.0), *b),
        [la, lo, z] => (la.clamp(-85.0, 85.0), *lo, z.clamp(1.0, 22.0), 60.0, -17.0),
        // 처음엔 한국 전체가 보이게 (프로빈스가 한눈에 보여요)
        _ => (36.3, 127.8, 6.4, 0.0, 0.0),
    }
}

fn show_empty(on: bool) {
    if let Some(e) = by_id("map-empty") {
        e.set_hidden(!on);
    }
}

/// 라이브러리(스크립트·CSS)를 한 번만 붙여요. 다 받으면 지도를 만들어요
fn load_lib() {
    if !gl().is_undefined() {
        return make_map();
    }
    if LOADING.replace(true) {
        return;
    }
    cap_dpr();
    let d = dom::doc();
    if let Ok(link) = d.create_element("link") {
        let _ = link.set_attribute("rel", "stylesheet");
        let _ = link.set_attribute("href", CSS);
        if let Some(h) = d.head() {
            let _ = h.append_child(&link);
        }
    }
    let Ok(s) = d.create_element("script") else { return };
    let _ = s.set_attribute("src", LIB);
    dom::on(&s, "load", |_| make_map());
    dom::on(&s, "error", |_| {
        LOADING.set(false);
        crate::shell::toast("지도를 불러오지 못했어요. 잠시 뒤 다시 열어 주세요");
    });
    if let Some(h) = d.head() {
        let _ = h.append_child(&s);
    }
}

/// 처음 보이는 글씨 층의 아이디 (새 층은 그 아래에 깔아요, 글씨가 위에 남게)
fn first_label(m: &JsValue) -> JsValue {
    let layers = get(&call(m, "getStyle", &[]), "layers");
    js_sys::Array::from(&layers)
        .iter()
        .find(|l| get(l, "type").as_string().as_deref() == Some("symbol") && get(&get(l, "layout"), "text-field").is_truthy())
        .map(|l| get(&l, "id"))
        .unwrap_or(JsValue::UNDEFINED)
}
fn json(s: &str) -> JsValue {
    js_sys::JSON::parse(s).unwrap_or(JsValue::NULL)
}

/// 프로빈스: 한국 읍·면·동 3,504곳을 색 없이 검은 윤곽선으로 그려요. 시·군·구 경계는 조금 굵게, 시·도 경계는 더 굵게 겹쳐 그려요.
/// 이름은 멀리서는 시·도, 가까이 가면 시·군·구, 더 가까이 가면 읍·면·동이 보여요. 눌러서 고르면 옅게 칠하고 이름 카드를 보여줘요.
/// `app/data/dongs-kr.json`(통계청 2018 읍·면·동 경계를 mapshaper로 줄인 것), `borders-kr.json`(같은 경계에서 뽑은 시·군·구·시·도 경계선),
/// `labels-kr.json`(시·군·구·시·도 이름 자리)
async fn fetch_json(url: &str) -> Option<JsValue> {
    let w = web_sys::window()?;
    let r = wasm_bindgen_futures::JsFuture::from(w.fetch_with_str(url)).await.ok()?;
    let p = r.unchecked_into::<web_sys::Response>().json().ok()?;
    wasm_bindgen_futures::JsFuture::from(p).await.ok()
}
fn add_provinces(m: &JsValue) {
    let m = m.clone();
    wasm_bindgen_futures::spawn_local(async move {
        let (Some(dong), Some(border), Some(label)) = (
            fetch_json("app/data/dongs-kr.json?v=1").await,
            fetch_json("app/data/borders-kr.json?v=1").await,
            fetch_json("app/data/labels-kr.json?v=1").await,
        ) else {
            return;
        };
        if MAP.with(|x| x.borrow().is_none()) || call(&m, "getSource", &[JsValue::from_str("dong")]).is_truthy() {
            return;
        }
        for (id, data) in [("dong", dong), ("border", border), ("plabel", label)] {
            call(&m, "addSource", &[JsValue::from_str(id), dom::obj(&[("type", JsValue::from_str("geojson")), ("data", data)])]);
        }
        let before = first_label(&m);
        let add = |id: &str, ty: &str, src: &str, extra: &[(&str, JsValue)]| {
            let mut kv = vec![("id", JsValue::from_str(id)), ("type", JsValue::from_str(ty)), ("source", JsValue::from_str(src))];
            kv.extend(extra.iter().map(|(k, v)| (*k, v.clone())));
            call(&m, "addLayer", &[dom::obj(&kv), before.clone()]);
        };
        let s = JsValue::from_str;
        let line = |w: &str, o: f64| dom::obj(&[("line-color", s("#000")), ("line-width", json(w)), ("line-opacity", o.into())]);
        let font = json(r#"["DIN Pro Medium","Arial Unicode MS Regular"]"#);
        let text = |size: &str| dom::obj(&[("text-field", json(r#"["get","n"]"#)), ("text-font", font.clone()), ("text-size", json(size)), ("text-padding", 4.0.into())]);
        let ink = || dom::obj(&[("text-color", s("#000")), ("text-halo-color", s("rgba(255,255,255,0.92)")), ("text-halo-width", 1.4.into())]);
        // 누르기만 받는 투명한 땅 (색은 칠하지 않아요)
        add("dong-hit", "fill", "dong", &[("paint", dom::obj(&[("fill-color", s("#000")), ("fill-opacity", 0.0.into())]))]);
        add("dong-sel", "fill", "dong", &[("filter", json(r#"["==",["get","c"],""]"#)), ("paint", dom::obj(&[("fill-color", s("#000")), ("fill-opacity", 0.14.into())]))]);
        add("dong-line", "line", "dong", &[("paint", line(r#"["interpolate",["linear"],["zoom"],6,0.15,9,0.4,13,1]"#, 0.75))]);
        add("dist-line", "line", "border", &[("filter", json(r#"["==",["get","l"],"d"]"#)), ("paint", line(r#"["interpolate",["linear"],["zoom"],6,0.5,12,1.6]"#, 0.9))]);
        add("prov-line", "line", "border", &[("filter", json(r#"["==",["get","l"],"p"]"#)), ("paint", line(r#"["interpolate",["linear"],["zoom"],5,1,12,2.6]"#, 1.0))]);
        add("dong-sel-line", "line", "dong", &[("filter", json(r#"["==",["get","c"],""]"#)), ("paint", line(r#"["interpolate",["linear"],["zoom"],6,1.5,13,3]"#, 1.0))]);
        add("prov-label", "symbol", "plabel", &[("filter", json(r#"["==",["get","l"],"p"]"#)), ("maxzoom", 8.6.into()), ("layout", text(r#"["interpolate",["linear"],["zoom"],5,11,8.6,15]"#)), ("paint", ink())]);
        add("dist-label", "symbol", "plabel", &[("filter", json(r#"["==",["get","l"],"d"]"#)), ("minzoom", 8.6.into()), ("maxzoom", 11.6.into()), ("layout", text(r#"["interpolate",["linear"],["zoom"],8.6,10,11.6,14]"#)), ("paint", ink())]);
        add("dong-label", "symbol", "dong", &[("minzoom", 11.6.into()), ("layout", text(r#"["interpolate",["linear"],["zoom"],11.6,10,15,14]"#)), ("paint", ink())]);
        // 땅을 누르면 그 읍·면·동을 고르고, 빈 곳을 누르면 풀어요
        let m2 = m.clone();
        let on_click = Closure::<dyn FnMut(JsValue)>::new(move |e: JsValue| {
            let hits = call(&m2, "queryRenderedFeatures", &[get(&e, "point"), dom::obj(&[("layers", json(r#"["dong-hit"]"#))])]);
            let pr = js_sys::Array::from(&hits).iter().next().map(|f| get(&f, "properties"));
            let g = |k: &str| pr.as_ref().and_then(|p| get(p, k).as_string()).unwrap_or_default();
            select_province(&m2, &g("c"), &format!("{} {}", g("p"), g("d")), &g("n"));
        })
        .into_js_value();
        call(&m, "on", &[JsValue::from_str("click"), on_click]);
    });
}
/// 읍·면·동 고르기 (코드가 빈 글이면 풀기): 옅게 칠하고 굵은 윤곽선, "시·도 시·군·구 / 읍·면·동" 카드를 보여줘요
fn select_province(m: &JsValue, code: &str, prov: &str, name: &str) {
    let q = js_sys::JSON::stringify(&JsValue::from_str(code)).ok().and_then(|s| s.as_string()).unwrap_or_else(|| "\"\"".into());
    for id in ["dong-sel", "dong-sel-line"] {
        call(m, "setFilter", &[JsValue::from_str(id), json(&format!(r#"["==",["get","c"],{q}]"#))]);
    }
    dom::set_text("map-prov-p", prov);
    dom::set_text("map-prov-n", name);
    if let Some(card) = by_id("map-prov") {
        card.set_hidden(code.is_empty());
    }
}

/// 3D 건물: Streets 스타일의 건물 자료(composite 소스의 building 층)에 높이를 줘서 세워요. 글씨 아래에 깔아요
fn add_buildings(m: &JsValue) {
    if call(m, "getSource", &[JsValue::from_str("composite")]).is_falsy() || call(m, "getLayer", &[JsValue::from_str("b3d")]).is_truthy() {
        return;
    }
    let before = first_label(m);
    let zoom_in = |key: &str| -> JsValue {
        js_sys::JSON::parse(&format!(r#"["interpolate",["linear"],["zoom"],15,0,15.05,["get","{key}"]]"#)).unwrap_or(JsValue::NULL)
    };
    let layer = dom::obj(&[
        ("id", JsValue::from_str("b3d")),
        ("source", JsValue::from_str("composite")),
        ("source-layer", JsValue::from_str("building")),
        ("filter", js_sys::JSON::parse(r#"["==",["get","extrude"],"true"]"#).unwrap_or(JsValue::NULL)),
        ("type", JsValue::from_str("fill-extrusion")),
        ("minzoom", 15.0.into()),
        (
            "paint",
            dom::obj(&[
                ("fill-extrusion-color", JsValue::from_str("#d6d3cc")),
                ("fill-extrusion-height", zoom_in("height")),
                ("fill-extrusion-base", zoom_in("min_height")),
                ("fill-extrusion-opacity", 0.85.into()),
            ]),
        ),
    ]);
    call(m, "addLayer", &[layer, before]);
}

/// 지도를 만들어요 (Standard 스타일은 3D 건물·나무·조명이 기본으로 들어 있어요)
fn make_map() {
    let token = KEY.with(|k| k.borrow().clone()).unwrap_or_default();
    show_empty(token.is_empty());
    if token.is_empty() || MAP.with(|m| m.borrow().is_some()) {
        return;
    }
    let g = gl();
    let Ok(ctor) = get(&g, "Map").dyn_into::<js_sys::Function>() else { return };
    let _ = Reflect::set(&g, &"accessToken".into(), &JsValue::from_str(&token));
    let _ = Reflect::set(&g, &"workerUrl".into(), &JsValue::from_str(WORKER));
    let (la, lo, z, pitch, bearing) = last_view();
    let opts = dom::obj(&[
        ("container", JsValue::from_str("map-view")),
        ("style", JsValue::from_str(STYLE)),
        ("center", arr(&[lo, la])),
        ("zoom", z.into()),
        ("pitch", pitch.into()),
        ("bearing", bearing.into()),
        ("language", JsValue::from_str("ko")),
        ("attributionControl", JsValue::FALSE),
        ("projection", JsValue::from_str("mercator")),
        ("performanceMetricsCollection", JsValue::FALSE),
    ]);
    let Ok(m) = Reflect::construct(&ctor, &js_sys::Array::of1(&opts)) else {
        return crate::shell::toast("이 기기에서는 지도를 그릴 수 없어요 (WebGL이 꺼져 있어요)");
    };
    let m: JsValue = m.into();
    // 움직임이 끝나면 자리를 기억해요 (다음에 열 때 그 자리에서 시작)
    let m2 = m.clone();
    let on_end = Closure::<dyn FnMut()>::new(move || {
        let c = call(&m2, "getCenter", &[]);
        let n = |v: JsValue| v.as_f64().unwrap_or(0.0);
        dom::store_set(
            "map-last",
            &format!(
                "{:.5},{:.5},{:.2},{:.1},{:.1}",
                n(get(&c, "lat")),
                n(get(&c, "lng")),
                n(call(&m2, "getZoom", &[])),
                n(call(&m2, "getPitch", &[])),
                n(call(&m2, "getBearing", &[]))
            ),
        );
    })
    .into_js_value();
    call(&m, "on", &[JsValue::from_str("moveend"), on_end]);
    // 처음 그릴 때 상자 크기를 다시 재요 (CSS가 늦게 와도 맞게)
    let m3 = m.clone();
    let on_load = Closure::<dyn FnMut()>::new(move || {
        call(&m3, "resize", &[]);
        hide_driving(&m3);
        add_buildings(&m3);
        add_provinces(&m3);
        // 전에 위치를 켜 뒀으면 (이미 허락했으니 묻지 않아요) 다시 켜요
        if dom::store_get("map-loc", "") == "1" {
            locate(false);
        }
    })
    .into_js_value();
    call(&m, "on", &[JsValue::from_str("load"), on_load]);
    // 토큰이 틀렸거나 막혔으면 검은 화면 대신 까닭을 보여줘요
    let on_err = Closure::<dyn FnMut(JsValue)>::new(move |e: JsValue| {
        let err = get(&e, "error");
        let status = get(&err, "status").as_f64().unwrap_or(0.0) as i32;
        let msg = get(&err, "message").as_string().unwrap_or_default();
        cloud::warn(&format!("지도 오류: {status} {msg}"));
        let why = match status {
            401 => "토큰이 맞지 않아요. 관리 탭에서 Mapbox 공개 토큰(pk.)을 다시 넣어 주세요",
            403 => "이 사이트 주소에서 토큰을 쓸 수 없어요. Mapbox 토큰의 URL 제한을 확인해 주세요",
            _ => return,
        };
        if let Some(el) = by_id("map-empty") {
            el.set_inner_html(&format!("<b>지도를 불러오지 못했어요</b><p>{}</p>", dom::esc(why)));
            el.set_hidden(false);
        }
    })
    .into_js_value();
    call(&m, "on", &[JsValue::from_str("error"), on_err]);
    MAP.with(|x| *x.borrow_mut() = Some(m));
    if !BTN.replace(true) {
        if let Some(b) = by_id("map-loc") {
            // 처음 누르면 위치를 켜고(권한을 물어요), 이미 켜져 있으면 내 자리로 돌아와요
            dom::on(&b, "click", |_| locate(true));
        }
    }
}

/// Mapbox 토큰: 서버에서 읽어요 (없으면 빈 글)
async fn load_key(force: bool) -> String {
    if !force {
        if let Some(k) = KEY.with(|k| k.borrow().clone()).filter(|k| !k.is_empty()) {
            return k;
        }
    }
    let k = cloud::call("mapboxGet", &[]).await.ok().and_then(|v| v.as_string()).unwrap_or_default();
    KEY.with(|x| *x.borrow_mut() = Some(k.clone()));
    k
}

/// 관리 탭: Mapbox 토큰 넣기
pub fn bind_manage() {
    if MANAGE_BOUND.replace(true) {
        return;
    }
    let input = || by_id("mapbox-key").and_then(|e| e.dyn_into::<web_sys::HtmlInputElement>().ok());
    wasm_bindgen_futures::spawn_local(async move {
        let k = load_key(true).await;
        if let Some(i) = input() {
            i.set_value(&k);
        }
    });
    if let Some(b) = by_id("mapbox-save") {
        dom::on(&b, "click", move |_| {
            let k: String = input().map(|i| i.value()).unwrap_or_default().trim().to_string();
            let parts: Vec<&str> = k.split('.').collect();
            let ok_part = |s: &str, n: usize| s.len() >= n && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
            if k.len() > 300 || parts.len() != 3 || parts[0] != "pk" || !ok_part(parts[1], 20) || !ok_part(parts[2], 10) {
                return crate::shell::toast("pk. 로 시작하는 Mapbox 공개 토큰을 넣어 주세요");
            }
            wasm_bindgen_futures::spawn_local(async move {
                match cloud::call("mapboxSet", &[JsValue::from_str(&k)]).await {
                    Ok(_) => {
                        KEY.with(|x| *x.borrow_mut() = Some(k));
                        // 이미 띄운 지도가 있으면 지우고, 다음에 열 때 새 토큰으로 다시 만들어요
                        if let Some(m) = MAP.with(|m| m.borrow_mut().take()) {
                            call(&m, "remove", &[]);
                        }
                        if let Some(id) = WATCH.take() {
                            call(&geo(), "clearWatch", &[JsValue::from_f64(id as f64)]);
                        }
                        ME.with(|x| *x.borrow_mut() = None);
                        crate::shell::toast("지도 토큰을 저장했어요");
                    }
                    Err(e) => crate::shell::toast(&format!("저장하지 못했어요. {}", cloud::why(&e.code))),
                }
            });
        });
    }
}

/// 지도 탭을 열 때 (위치 권한은 묻지 않아요)
pub fn open() {
    BOUND.set(true);
    wasm_bindgen_futures::spawn_local(async {
        let token = load_key(false).await;
        show_empty(token.is_empty());
        if token.is_empty() {
            return;
        }
        if let Some(m) = MAP.with(|m| m.borrow().clone()) {
            // 숨어 있던 동안 크기가 바뀌었을 수 있어요
            call(&m, "resize", &[]);
            return;
        }
        load_lib();
    });
}
