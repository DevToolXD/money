//! 지도 탭: Mapbox GL (Streets 스타일 + 3D 건물). Standard 스타일(그림자·조명·3D 나무·랜드마크 모형)은 폰에서 너무 버벅여서 가벼운 Streets에 건물 높이만 세워요. 토큰은 관리 탭에서 넣고 서버(meta/mapbox)에 저장돼요.
//! Mapbox GL은 Mapbox가 JS로만 주는 라이브러리라 `app/vendor/`에 그대로 두고 (우리 코드가 아니에요), 부르는 쪽은 모두 러스트예요.
//! CSP를 지키려고 blob 워커 대신 따로 둔 워커 파일을 쓰는 CSP 묶음(mapbox-gl-csp.js)을 써요. 지도 탭을 처음 열 때만 받아요.
//! 위치 권한은 내 위치 단추를 눌러야 물어요 (처음엔 한국 전체, 마지막으로 본 자리를 기억해요). 땅은 지금 서 있는 구역 칸만 사고팔아요 (아래 땅 사고팔기).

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
        let acc = get(&c, "accuracy").as_f64().unwrap_or(9999.0);
        let moved = POS.get().map(|(a, b, x)| cell_of(a, b) != cell_of(la, lo) || (x > MAX_ACC) != (acc > MAX_ACC)).unwrap_or(true);
        POS.set(Some((la, lo, acc)));
        if moved {
            paint_land();
        }
        // 위치가 믿을 만한 채로 새 칸에 들어서면 (남의 땅이면) 통행료를 내요
        if acc <= MAX_ACC {
            let cell = cell_of(la, lo);
            if LAST_CELL.replace(Some(cell)) != Some(cell) {
                toll_check(cell.0, cell.1);
            }
        }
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
        POS.set(None);
        paint_land();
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

/// 프로빈스: 한국 읍·면·동 3,504곳을 색 없이 검은 윤곽선으로 그려요. 시·군·구·시·도 선은 겹쳐 그리지 않고 가장 세밀한 읍·면·동 하나만 보여줘요.
/// 가까이 가면 읍·면·동 이름이 보이고, 눌러서 고르면 옅게 칠하고 이름 카드를 보여줘요.
/// `app/data/dongs-kr.json`(통계청 2018 읍·면·동 경계를 mapshaper로 줄인 것)
async fn fetch_json(url: &str) -> Option<JsValue> {
    let w = web_sys::window()?;
    let r = wasm_bindgen_futures::JsFuture::from(w.fetch_with_str(url)).await.ok()?;
    let p = r.unchecked_into::<web_sys::Response>().json().ok()?;
    wasm_bindgen_futures::JsFuture::from(p).await.ok()
}
fn add_provinces(m: &JsValue) {
    let m = m.clone();
    wasm_bindgen_futures::spawn_local(async move {
        let Some(dong) = fetch_json("app/data/dongs-kr.json?v=2").await else {
            return;
        };
        if MAP.with(|x| x.borrow().is_none()) || call(&m, "getSource", &[JsValue::from_str("dong")]).is_truthy() {
            return;
        }
        cache_dongs(&dong);
        for (id, data) in [("dong", dong), ("grid", empty_fc()), ("cellsel", empty_fc()), ("owned", empty_fc())] {
            call(&m, "addSource", &[JsValue::from_str(id), dom::obj(&[("type", JsValue::from_str("geojson")), ("data", data)])]);
        }
        let before = first_label(&m);
        // 구역 격자는 바다 층 아래에 깔아요: 바다가 덮어서 땅 위에만 보여요
        let under_water = if call(&m, "getLayer", &[JsValue::from_str("water")]).is_truthy() { JsValue::from_str("water") } else { before.clone() };
        call(
            &m,
            "addLayer",
            &[
                dom::obj(&[
                    ("id", JsValue::from_str("grid-line")),
                    ("type", JsValue::from_str("line")),
                    ("source", JsValue::from_str("grid")),
                    ("minzoom", GRID_Z.into()),
                    ("paint", dom::obj(&[("line-color", JsValue::from_str("#000")), ("line-width", json(r#"["interpolate",["linear"],["zoom"],13.5,0.7,17,1.5]"#)), ("line-opacity", 0.85.into())])),
                ]),
                under_water,
            ],
        );
        let add = |id: &str, ty: &str, src: &str, extra: &[(&str, JsValue)]| {
            let mut kv = vec![("id", JsValue::from_str(id)), ("type", JsValue::from_str(ty)), ("source", JsValue::from_str(src))];
            kv.extend(extra.iter().map(|(k, v)| (*k, v.clone())));
            // 칠하기·선은 3D 건물 아래에 깔아요 (건물이 앞을 가려요). 글씨만 건물 위에 둬요
            let at = if ty != "symbol" && call(&m, "getLayer", &[JsValue::from_str("b3d")]).is_truthy() { JsValue::from_str("b3d") } else { before.clone() };
            call(&m, "addLayer", &[dom::obj(&kv), at]);
        };
        let s = JsValue::from_str;
        let line = |w: &str, o: f64| dom::obj(&[("line-color", s("#000")), ("line-width", json(w)), ("line-opacity", o.into())]);
        let font = json(r#"["DIN Pro Medium","Arial Unicode MS Regular"]"#);
        let text = |size: &str| dom::obj(&[("text-field", json(r#"["get","n"]"#)), ("text-font", font.clone()), ("text-size", json(size)), ("text-padding", 4.0.into())]);
        let ink = || dom::obj(&[("text-color", s("#000")), ("text-halo-color", s("rgba(255,255,255,0.92)")), ("text-halo-width", 1.4.into())]);
        // 누르기만 받는 투명한 땅 (색은 칠하지 않아요)
        add("dong-hit", "fill", "dong", &[("paint", dom::obj(&[("fill-color", s("#000")), ("fill-opacity", 0.0.into())]))]);
        add("dong-sel", "fill", "dong", &[("filter", json(r#"["==",["get","c"],""]"#)), ("paint", dom::obj(&[("fill-color", s("#000")), ("fill-opacity", 0.14.into())]))]);
        // 읍·면·동 경계는 확대 8.5부터 보여요
        add("dong-line", "line", "dong", &[("minzoom", DONG_Z.into()), ("paint", line(r#"["interpolate",["linear"],["zoom"],8.5,0.5,13,1.4,17,2]"#, 0.95))]);
        // 주인 있는 땅: 내 땅은 파랗게, 남의 땅은 빨갛게 칠하고 가까이 가면 주인 이름이 보여요
        add("owned-fill", "fill", "owned", &[("paint", dom::obj(&[("fill-color", json(r##"["case",["get","me"],"#0a7cff","#ff3b30"]"##)), ("fill-opacity", json(r#"["case",["get","me"],0.26,0.24]"#))]))]);
        add("owned-line", "line", "owned", &[("paint", dom::obj(&[("line-color", json(r##"["case",["get","me"],"#0a7cff","#ff3b30"]"##)), ("line-width", 2.0.into()), ("line-opacity", 1.0.into())]))]);
        add("cell-sel", "fill", "cellsel", &[("paint", dom::obj(&[("fill-color", s("#000")), ("fill-opacity", 0.22.into())]))]);
        add("cell-sel-line", "line", "cellsel", &[("paint", line("2", 1.0))]);
        add("dong-sel-line", "line", "dong", &[("filter", json(r#"["==",["get","c"],""]"#)), ("paint", line(r#"["interpolate",["linear"],["zoom"],6,1.5,13,3]"#, 1.0))]);
        add("dong-label", "symbol", "dong", &[("minzoom", 11.6.into()), ("layout", text(r#"["interpolate",["linear"],["zoom"],11.6,10,15,14]"#)), ("paint", ink())]);
        add("owned-label", "symbol", "owned", &[("minzoom", 15.0.into()), ("layout", text("12")), ("paint", ink())]);
        // 땅을 누르면 그 읍·면·동을 고르고, 빈 곳을 누르면 풀어요
        let m2 = m.clone();
        let on_click = Closure::<dyn FnMut(JsValue)>::new(move |e: JsValue| {
            let hits = call(&m2, "queryRenderedFeatures", &[get(&e, "point"), dom::obj(&[("layers", json(r#"["dong-hit"]"#))])]);
            let pr = js_sys::Array::from(&hits).iter().next().map(|f| get(&f, "properties"));
            let g = |k: &str| pr.as_ref().and_then(|p| get(p, k).as_string()).unwrap_or_default();
            let code = g("c");
            let zoom = call(&m2, "getZoom", &[]).as_f64().unwrap_or(0.0);
            if !code.is_empty() && zoom >= GRID_Z {
                // 가까이서 누르면 그 자리의 구역(약 190m 칸)을 골라요
                let ll = get(&e, "lngLat");
                let (lo, la) = (get(&ll, "lng").as_f64().unwrap_or(0.0), get(&ll, "lat").as_f64().unwrap_or(0.0));
                let (i, j) = cell_of(la, lo);
                set_data(&m2, "cellsel", &cell_fc(i, j));
                select_province(&m2, "", "", "");
                show_card(&format!("{} {} {}", g("p"), g("d"), g("n")), &cell_name(i, j));
                pick_cell(i, j);
            } else {
                set_data(&m2, "cellsel", &empty_fc());
                pick_none();
                select_province(&m2, &code, &format!("{} {}", g("p"), g("d")), &g("n"));
            }
        })
        .into_js_value();
        call(&m, "on", &[JsValue::from_str("click"), on_click]);
        // 움직임이 끝날 때마다 보이는 곳의 격자만 새로 만들어요
        let m4 = m.clone();
        let on_move = Closure::<dyn FnMut()>::new(move || {
            draw_grid(&m4);
            load_lands(&m4);
        })
        .into_js_value();
        call(&m, "on", &[JsValue::from_str("moveend"), on_move]);
        draw_grid(&m);
        load_lands(&m);
        // 인벤에서 땅을 눌러 왔으면 그 칸을 골라요
        if let Some((i, j)) = TARGET.take() {
            focus_cell(&m, i, j, false);
        }
    });
}
/// 읍·면·동 경계가 보이기 시작하는 확대, 구역 격자가 보이기 시작하는 확대
const DONG_Z: f64 = 8.5;
const GRID_Z: f64 = 13.5;
/// 구역 한 칸: 위도 0.0017도 × 경도 0.0021도 (한국에서 약 190m × 190m, 예전 500m 칸보다 넓이가 7분의 1)
const CELL_LAT: f64 = 0.0017;
const CELL_LON: f64 = 0.0021;

fn cell_of(lat: f64, lon: f64) -> (i64, i64) {
    ((lat / CELL_LAT).floor() as i64, (lon / CELL_LON).floor() as i64)
}
/// 구역 이름: 한국 남서쪽 끝(북위 33도, 동경 124도)에서 센 줄-칸 번호예요 (짧게 보이려고요)
fn cell_name(i: i64, j: i64) -> String {
    let (i0, j0) = cell_of(33.0, 124.0);
    format!("구역 {}-{}", i - i0, j - j0)
}
fn empty_fc() -> JsValue {
    json(r#"{"type":"FeatureCollection","features":[]}"#)
}
fn set_data(m: &JsValue, src: &str, data: &JsValue) {
    let s = call(m, "getSource", &[JsValue::from_str(src)]);
    if s.is_truthy() {
        call(&s, "setData", &[data.clone()]);
    }
}
/// 구역 한 칸의 네모
fn cell_fc(i: i64, j: i64) -> JsValue {
    let (a, b) = (i as f64 * CELL_LAT, j as f64 * CELL_LON);
    let (c, d) = (a + CELL_LAT, b + CELL_LON);
    json(&format!(r#"{{"type":"FeatureCollection","features":[{{"type":"Feature","properties":{{}},"geometry":{{"type":"Polygon","coordinates":[[[{b},{a}],[{d},{a}],[{d},{c}],[{b},{c}],[{b},{a}]]]}}}}]}}"#))
}
/// 보이는 곳(조금 넉넉히)에만 구역 격자 선을 만들어요. 멀리 있으면 비워요 (계산·그리기를 아껴요)
fn draw_grid(m: &JsValue) {
    let zoom = call(m, "getZoom", &[]).as_f64().unwrap_or(0.0);
    if zoom < GRID_Z - 0.3 {
        return set_data(m, "grid", &empty_fc());
    }
    let b = call(m, "getBounds", &[]);
    let n = |v: JsValue| v.as_f64().unwrap_or(0.0);
    let (w, s, e, nn) = (n(call(&b, "getWest", &[])), n(call(&b, "getSouth", &[])), n(call(&b, "getEast", &[])), n(call(&b, "getNorth", &[])));
    let (pw, ph) = ((e - w) * 0.3, (nn - s) * 0.3);
    let (i0, j0) = cell_of(s - ph, w - pw);
    let (i1, j1) = cell_of(nn + ph, e + pw);
    // 너무 많으면(기울여서 멀리까지 보일 때) 그리지 않아요
    if (i1 - i0) * (j1 - j0) > 40_000 {
        return set_data(m, "grid", &empty_fc());
    }
    let (y0, y1) = (i0 as f64 * CELL_LAT, (i1 + 1) as f64 * CELL_LAT);
    let (x0, x1) = (j0 as f64 * CELL_LON, (j1 + 1) as f64 * CELL_LON);
    let mut lines = Vec::new();
    for i in i0..=i1 + 1 {
        let y = i as f64 * CELL_LAT;
        lines.push(format!("[[{x0},{y}],[{x1},{y}]]"));
    }
    for j in j0..=j1 + 1 {
        let x = j as f64 * CELL_LON;
        lines.push(format!("[[{x},{y0}],[{x},{y1}]]"));
    }
    let fc = format!(r#"{{"type":"FeatureCollection","features":[{{"type":"Feature","properties":{{}},"geometry":{{"type":"MultiLineString","coordinates":[{}]}}}}]}}"#, lines.join(","));
    set_data(m, "grid", &json(&fc));
}
fn show_card(small: &str, big: &str) {
    dom::set_text("map-prov-p", small);
    dom::set_text("map-prov-n", big);
    if let Some(card) = by_id("map-prov") {
        card.set_hidden(big.is_empty());
    }
}

/// 읍·면·동 고르기 (코드가 빈 글이면 풀기): 옅게 칠하고 굵은 윤곽선, "시·도 시·군·구 / 읍·면·동" 카드를 보여줘요
fn select_province(m: &JsValue, code: &str, prov: &str, name: &str) {
    let q = js_sys::JSON::stringify(&JsValue::from_str(code)).ok().and_then(|s| s.as_string()).unwrap_or_else(|| "\"\"".into());
    for id in ["dong-sel", "dong-sel-line"] {
        call(m, "setFilter", &[JsValue::from_str(id), json(&format!(r#"["==",["get","c"],{q}]"#))]);
    }
    show_card(prov, if code.is_empty() { "" } else { name });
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

/* ---------- 땅 사고팔기 ----------
 * 구역 한 칸이 땅 하나예요. 지금 내가 서 있는 칸만 사고팔 수 있어요 (휴대폰 위치로 확인해요).
 * 값은 한 칸에 100 멸공이고, 나라에 팔면 절반(50)이 돌아와요. 사람끼리는 거래 탭에서 값을 붙여 사고팔아요.
 * 바다가 거의 전부인 칸은 못 사요: 땅 넓이는 읍·면·동 경계를 칸 네모로 잘라서 재고, 서버(firestore.rules)는 넓이가 칸 넓이의 2~101%인지 검사해요.
 */

/// 위치가 이보다 흐리면(미터) 어느 칸에 있는지 믿지 않아요
const MAX_ACC: f64 = 100.0;
/// 땅 넓이를 재는 미터 환산 (위도 1도, 경도 1도 × cos(위도)). 서버의 cellArea와 같은 수예요
const M_LAT: f64 = 110950.0;
const M_LON: f64 = 111320.0;

struct Land {
    owner: String,
    name: String,
    back: f64,
    /// 거래 탭에 올린 값 (0이면 안 올렸어요)
    ask: f64,
}
struct Pick {
    i: i64,
    j: i64,
    area: f64,
}

thread_local! {
    /// 읍·면·동 경계: (둘레 네모 [서, 남, 동, 북], 모양, "시·도 시·군·구 읍·면·동")
    static DONGS: RefCell<Vec<([f64; 4], JsValue, String)>> = const { RefCell::new(Vec::new()) };
    /// 지도를 열면 고를 칸 (인벤의 땅 탭에서 눌렀어요)
    static TARGET: Cell<Option<(i64, i64)>> = const { Cell::new(None) };
    /// 내 땅 목록 (인벤·거래 탭): (줄, 칸, 넓이, 값, 돌려받는 값, 거래 탭에 올린 값). 사거나 팔면 비워서 다시 읽어요
    static MINE: RefCell<Option<Vec<(i64, i64, f64, f64, f64, f64)>>> = const { RefCell::new(None) };
    /// 내 위치 (위도, 경도, 정확도 m)
    static POS: Cell<Option<(f64, f64, f64)>> = const { Cell::new(None) };
    static PICK: RefCell<Option<Pick>> = const { RefCell::new(None) };
    /// 주인 있는 땅 (칸 → 땅), 묶음마다 마지막으로 읽은 때
    static OWNED: RefCell<std::collections::HashMap<(i64, i64), Land>> = RefCell::new(std::collections::HashMap::new());
    static READ_AT: RefCell<std::collections::HashMap<i64, f64>> = RefCell::new(std::collections::HashMap::new());
    static LAND_BUSY: Cell<bool> = const { Cell::new(false) };
    /// 마지막으로 위치가 믿을 만했던 칸 (새 칸에 들어설 때만 통행료를 확인해요)
    static LAST_CELL: Cell<Option<(i64, i64)>> = const { Cell::new(None) };
    /// 이번에 앱을 켠 뒤 이미 통행료를 낸 칸 (같은 칸에서 두 번 묻지 않아요)
    static TOLLED: RefCell<std::collections::HashSet<(i64, i64)>> = RefCell::new(std::collections::HashSet::new());
    static ACT_BOUND: Cell<bool> = const { Cell::new(false) };
}

fn cache_dongs(fc: &JsValue) {
    let list: Vec<([f64; 4], JsValue, String)> = js_sys::Array::from(&get(fc, "features"))
        .iter()
        .filter_map(|f| {
            let pr = get(&f, "properties");
            let b: Vec<f64> = js_sys::Array::from(&get(&pr, "b")).iter().filter_map(|v| v.as_f64()).collect();
            let g = |k: &str| get(&pr, k).as_string().unwrap_or_default();
            (b.len() == 4).then(|| ([b[0], b[1], b[2], b[3]], get(&f, "geometry"), format!("{} {} {}", g("p"), g("d"), g("n"))))
        })
        .collect();
    DONGS.with(|d| *d.borrow_mut() = list);
}

/// 다각형을 네모 [x0,x1]×[y0,y1]로 잘라요 (Sutherland–Hodgman)
fn clip(mut p: Vec<(f64, f64)>, x0: f64, y0: f64, x1: f64, y1: f64) -> Vec<(f64, f64)> {
    for e in 0..4 {
        if p.is_empty() {
            break;
        }
        let inside = |q: (f64, f64)| match e {
            0 => q.0 >= x0,
            1 => q.0 <= x1,
            2 => q.1 >= y0,
            _ => q.1 <= y1,
        };
        let cut = |a: (f64, f64), b: (f64, f64)| {
            let t = match e {
                0 => (x0 - a.0) / (b.0 - a.0),
                1 => (x1 - a.0) / (b.0 - a.0),
                2 => (y0 - a.1) / (b.1 - a.1),
                _ => (y1 - a.1) / (b.1 - a.1),
            };
            (a.0 + t * (b.0 - a.0), a.1 + t * (b.1 - a.1))
        };
        let n = p.len();
        let mut out = Vec::with_capacity(n + 4);
        for k in 0..n {
            let (prev, cur) = (p[(k + n - 1) % n], p[k]);
            match (inside(prev), inside(cur)) {
                (true, true) => out.push(cur),
                (true, false) => out.push(cut(prev, cur)),
                (false, true) => {
                    out.push(cut(prev, cur));
                    out.push(cur);
                }
                _ => {}
            }
        }
        p = out;
    }
    p
}
fn shoelace(p: &[(f64, f64)]) -> f64 {
    let n = p.len();
    (0..n).map(|k| p[k].0 * p[(k + 1) % n].1 - p[(k + 1) % n].0 * p[k].1).sum::<f64>() / 2.0
}
/// 칸 전체 넓이(㎡)
fn cell_full(i: i64) -> f64 {
    let lat = (i as f64 + 0.5) * CELL_LAT;
    CELL_LAT * M_LAT * CELL_LON * M_LON * lat.to_radians().cos()
}
/// 칸 안의 땅 넓이(㎡, 바다 빼고): 읍·면·동 경계를 칸으로 잘라서 더해요
fn land_area(i: i64, j: i64) -> f64 {
    let (y0, x0) = (i as f64 * CELL_LAT, j as f64 * CELL_LON);
    let (y1, x1) = (y0 + CELL_LAT, x0 + CELL_LON);
    let ring = |r: JsValue| -> Vec<(f64, f64)> {
        js_sys::Array::from(&r)
            .iter()
            .map(|c| {
                let c = js_sys::Array::from(&c);
                (c.get(0).as_f64().unwrap_or(0.0), c.get(1).as_f64().unwrap_or(0.0))
            })
            .collect()
    };
    let mut deg2 = 0.0;
    DONGS.with(|d| {
        for (b, g, _) in d.borrow().iter() {
            if b[0] > x1 || b[2] < x0 || b[1] > y1 || b[3] < y0 {
                continue;
            }
            let coords = get(g, "coordinates");
            let polys: Vec<JsValue> = if get(g, "type").as_string().as_deref() == Some("MultiPolygon") { js_sys::Array::from(&coords).iter().collect() } else { vec![coords] };
            for poly in polys {
                for (k, r) in js_sys::Array::from(&poly).iter().enumerate() {
                    let a = shoelace(&clip(ring(r), x0, y0, x1, y1)).abs();
                    deg2 += if k == 0 { a } else { -a };
                }
            }
        }
    });
    let m2 = deg2 * M_LAT * M_LON * ((i as f64 + 0.5) * CELL_LAT).to_radians().cos();
    m2.clamp(0.0, cell_full(i)).floor()
}
/// 한 칸 값과 나라에 팔 때 돌려받는 값 (땅 넓이와 상관없이 같아요)
const LAND_PRICE: f64 = 100.0;
fn price_of() -> (f64, f64) {
    (LAND_PRICE, (LAND_PRICE / 2.0).floor())
}
fn cell_id(i: i64, j: i64) -> String {
    format!("{i}_{j}")
}
fn blk_of(i: i64, j: i64) -> i64 {
    i.div_euclid(16) * 10000 + j.div_euclid(16)
}
fn my_uid() -> String {
    cloud::cloud().and_then(|c| cloud::get(&c, "uid").as_string()).unwrap_or_default()
}
fn my_name() -> String {
    let u = cloud::cloud().map(|c| cloud::get(&c, "user")).unwrap_or(JsValue::NULL);
    let n = cloud::get(&u, "name").as_string().unwrap_or_default();
    let n = if n.trim().is_empty() { cloud::get(&u, "id").as_string().unwrap_or_default() } else { n };
    n.chars().take(20).collect()
}
/// 구역 이름 뒤 을/를 (끝 숫자를 읽은 소리로 정해요: 2·4·5·9는 받침이 없어요)
fn eul(name: &str) -> &'static str {
    if name.ends_with(['2', '4', '5', '9']) { "를" } else { "을" }
}
fn won(v: f64) -> String {
    format!("{} 멸공", cloud::fmt_num(v, 0))
}
fn sqm(v: f64) -> String {
    format!("{}㎡", cloud::fmt_num(v, 0))
}

fn pick_cell(i: i64, j: i64) {
    let area = land_area(i, j);
    PICK.with(|p| *p.borrow_mut() = Some(Pick { i, j, area }));
    bind_act();
    paint_land();
}
fn pick_none() {
    PICK.with(|p| *p.borrow_mut() = None);
    paint_land();
}

/// 고른 칸 카드의 넓이·값·주인 줄과 사기/팔기 단추를 그려요
fn paint_land() {
    let (Some(x), Some(btn)) = (by_id("map-prov-x"), by_id("map-act")) else { return };
    let Some((i, j, area)) = PICK.with(|p| p.borrow().as_ref().map(|p| (p.i, p.j, p.area))) else {
        x.set_hidden(true);
        btn.set_hidden(true);
        return;
    };
    let uid = my_uid();
    let owner = OWNED.with(|o| o.borrow().get(&(i, j)).map(|l| (l.owner.clone(), l.name.clone(), l.back, l.ask)));
    let (price, back0) = price_of();
    let line = if area < cell_full(i) * 0.02 {
        "바다예요. 살 수 없어요".to_string()
    } else {
        match &owner {
            None => format!("{} · {} · 주인 없음", sqm(area), won(price)),
            Some((o, _, _, ask)) if *o == uid => format!("{} · 내 땅{}", sqm(area), if *ask > 0.0 { format!(" · 거래 탭에서 {}에 팔아요", won(*ask)) } else { String::new() }),
            Some((_, n, _, ask)) => format!("{} · 주인 {} · 통행료 {}{}", sqm(area), if n.is_empty() { "있음" } else { n }, won(TOLL), if *ask > 0.0 { format!(" · 거래 탭에서 {}에 팔아요", won(*ask)) } else { String::new() }),
        }
    };
    dom::set_text("map-prov-x", &line);
    x.set_hidden(false);
    let sea = area < cell_full(i) * 0.02;
    let mine = owner.as_ref().is_some_and(|(o, ..)| *o == uid && !uid.is_empty());
    // 남의 땅·바다는 단추가 없어요
    if sea || (owner.is_some() && !mine) {
        btn.set_hidden(true);
        return;
    }
    let pos = POS.get();
    let here = pos.is_some_and(|(la, lo, acc)| acc <= MAX_ACC && cell_of(la, lo) == (i, j));
    let verb = if mine { "팔" } else { "살" };
    let (label, enabled, act) = if uid.is_empty() {
        (format!("로그인하면 {verb} 수 있어요"), false, "")
    } else if pos.is_none() {
        ("내 위치 켜기".to_string(), true, "loc")
    } else if pos.is_some_and(|(_, _, acc)| acc > MAX_ACC) {
        ("위치가 아직 정확하지 않아요".to_string(), false, "")
    } else if !here {
        (format!("이 칸에 있어야 {verb} 수 있어요"), false, "")
    } else if mine {
        (format!("팔기 · {} 돌려받기", won(owner.map(|o| o.2).unwrap_or(back0))), true, "sell")
    } else {
        (format!("사기 · {}", won(price)), true, "buy")
    };
    dom::set_text("map-act", &label);
    let _ = btn.set_attribute("data-act", act);
    let _ = btn.toggle_attribute_with_force("disabled", !enabled);
    let _ = btn.class_list().toggle_with_force("sell", act == "sell");
    btn.set_hidden(false);
}

fn bind_act() {
    if ACT_BOUND.replace(true) {
        return;
    }
    let Some(b) = by_id("map-act") else { return };
    dom::on(&b, "click", |e| {
        let act = e.current_target().and_then(|t| t.dyn_into::<web_sys::Element>().ok()).and_then(|t| t.get_attribute("data-act")).unwrap_or_default();
        match act.as_str() {
            "loc" => locate(false),
            "buy" => wasm_bindgen_futures::spawn_local(buy()),
            "sell" => wasm_bindgen_futures::spawn_local(sell()),
            _ => {}
        }
    });
}

/// 통행료: 남의 땅 칸에 들어서면 10 멸공을 맡겨요 (땅 주인이 받아 가요). 서버는 위치를 확인할 수 없으니 앱이 칸에 들어설 때 스스로 내요.
/// 같은 칸은 주인이 받아 간 뒤 1시간이 지나야 다시 내고, 멸공이 모자라면 그냥 지나가요
const TOLL: f64 = 10.0;
fn toll_check(i: i64, j: i64) {
    if my_uid().is_empty() || TOLLED.with(|t| t.borrow().contains(&(i, j))) {
        return;
    }
    wasm_bindgen_futures::spawn_local(async move {
        let Ok(land) = cloud::call("landGet", &[JsValue::from_str(&cell_id(i, j))]).await else { return };
        let owner = get(&land, "owner").as_string().unwrap_or_default();
        if owner.is_empty() || owner == my_uid() {
            return;
        }
        let name = cell_name(i, j);
        if crate::money::ensure(TOLL).await.is_err() {
            return crate::shell::toast(&format!("{name}은 남의 땅이에요. 멸공이 모자라 통행료는 못 냈어요"));
        }
        TOLLED.with(|t| t.borrow_mut().insert((i, j)));
        let (id, to) = (cell_id(i, j), owner);
        let f = Closure::<dyn Fn() -> JsValue>::new(move || cloud::call_now("tollPay", &[JsValue::from_str(&id), JsValue::from_str(&to)]).unwrap_or(JsValue::UNDEFINED)).into_js_value();
        match cloud::settle(crate::money::wallet_op(f.unchecked_into()).into()).await {
            Ok(_) => {
                crate::money::log(&dom::obj(&[("t", js_sys::Date::now().into()), ("name", JsValue::from_str(&format!("{name} 통행료"))), ("cat", "땅".into()), ("icon", "land".into()), ("amt", (-TOLL).into())]));
                dom::vibrate(14);
                crate::shell::toast(&format!("남의 땅이에요. 통행료 {}을 냈어요", won(TOLL)));
            }
            // 아직 안 받아 간 통행료가 있거나 1시간이 안 됐어요: 조용히 지나가요
            Err(_) => {}
        }
    });
}

/// 지금 고른 칸에 내가 있는지 다시 확인해요 (누르는 사이에 움직였을 수 있어요)
fn here_pick() -> Option<(i64, i64, f64)> {
    let (i, j, area) = PICK.with(|p| p.borrow().as_ref().map(|p| (p.i, p.j, p.area)))?;
    let (la, lo, acc) = POS.get()?;
    (acc <= MAX_ACC && cell_of(la, lo) == (i, j)).then_some((i, j, area))
}

async fn buy() {
    let Some((i, j, area)) = here_pick() else {
        return crate::shell::toast("그 칸에 있을 때만 살 수 있어요");
    };
    let (price, back) = price_of();
    if LAND_BUSY.replace(true) {
        return;
    }
    let name = cell_name(i, j);
    if !crate::shell::ask(&format!("{name}{} 살까요?", eul(&name)), &format!("땅 넓이가 {}예요. {}이 빠지고, 나중에 팔면 {}을 돌려받아요.", sqm(area), won(price), won(back)), "사기", "취소").await {
        LAND_BUSY.set(false);
        return;
    }
    if let Err(m) = crate::money::ensure(price).await {
        LAND_BUSY.set(false);
        crate::shell::ask("살 수 없어요", &m, "확인", "").await;
        return;
    }
    let (id, me) = (cell_id(i, j), my_name());
    let id2 = id.clone();
    let f = Closure::once_into_js(move || {
        cloud::call_now("landBuy", &[JsValue::from_str(&id2), area.into(), price.into(), JsValue::from_str(&me)]).unwrap_or(JsValue::UNDEFINED)
    });
    let r = cloud::settle(crate::money::wallet_op(f.unchecked_into()).into()).await;
    LAND_BUSY.set(false);
    match r {
        Ok(_) => {
            OWNED.with(|o| o.borrow_mut().insert((i, j), Land { owner: my_uid(), name: my_name(), back, ask: 0.0 }));
            MINE.with(|x| *x.borrow_mut() = None);
            redraw_owned();
            paint_land();
            crate::money::log(&dom::obj(&[("t", js_sys::Date::now().into()), ("name", JsValue::from_str(&format!("{name} 땅 구입"))), ("cat", "땅".into()), ("icon", "land".into()), ("amt", (-price).into())]));
            dom::vibrate(14);
            crate::shell::toast(&format!("{name}{} 샀어요", eul(&name)));
        }
        Err(e) => {
            // 그 사이 누가 먼저 샀을 수 있어요: 이 칸 묶음을 다시 읽어요
            READ_AT.with(|r| r.borrow_mut().remove(&blk_of(i, j)));
            if let Some(m) = MAP.with(|m| m.borrow().clone()) {
                load_lands(&m);
            }
            crate::shell::toast(&format!("사지 못했어요. {}", cloud::why(&e.code)));
        }
    }
}

async fn sell() {
    let Some((i, j, _)) = here_pick() else {
        return crate::shell::toast("그 칸에 있을 때만 팔 수 있어요");
    };
    let Some(back) = OWNED.with(|o| o.borrow().get(&(i, j)).map(|l| l.back)) else { return };
    if LAND_BUSY.replace(true) {
        return;
    }
    let name = cell_name(i, j);
    if !crate::shell::ask(&format!("{name}{} 팔까요?", eul(&name)), &format!("산 값의 절반인 {}을 돌려받아요. 판 땅은 누구나 다시 살 수 있어요.", won(back)), "팔기", "취소").await {
        LAND_BUSY.set(false);
        return;
    }
    let id = cell_id(i, j);
    let f = Closure::once_into_js(move || cloud::call_now("landSell", &[JsValue::from_str(&id)]).unwrap_or(JsValue::UNDEFINED));
    let r = cloud::settle(crate::money::wallet_op(f.unchecked_into()).into()).await;
    LAND_BUSY.set(false);
    match r {
        Ok(v) => {
            let got = v.as_f64().unwrap_or(back);
            OWNED.with(|o| o.borrow_mut().remove(&(i, j)));
            MINE.with(|x| *x.borrow_mut() = None);
            redraw_owned();
            paint_land();
            crate::money::log(&dom::obj(&[("t", js_sys::Date::now().into()), ("name", JsValue::from_str(&format!("{name} 땅 판매"))), ("cat", "땅".into()), ("icon", "land".into()), ("amt", got.into())]));
            dom::vibrate(14);
            crate::shell::toast(&format!("{name}{} 팔고 {}을 받았어요", eul(&name), won(got)));
        }
        Err(e) => crate::shell::toast(&format!("팔지 못했어요. {}", cloud::why(&e.code))),
    }
}

/// 주인 있는 땅을 지도에 다시 그려요
fn redraw_owned() {
    let Some(m) = MAP.with(|m| m.borrow().clone()) else { return };
    let uid = my_uid();
    let feats: Vec<String> = OWNED.with(|o| {
        o.borrow()
            .iter()
            .map(|((i, j), l)| {
                let (a, b) = (*i as f64 * CELL_LAT, *j as f64 * CELL_LON);
                let (c, d) = (a + CELL_LAT, b + CELL_LON);
                let props = dom::obj(&[("me", (l.owner == uid).into()), ("n", JsValue::from_str(&l.name))]);
                let props = js_sys::JSON::stringify(&props).ok().and_then(|s| s.as_string()).unwrap_or_else(|| "{}".into());
                format!(r#"{{"type":"Feature","properties":{props},"geometry":{{"type":"Polygon","coordinates":[[[{b},{a}],[{d},{a}],[{d},{c}],[{b},{c}],[{b},{a}]]]}}}}"#)
            })
            .collect()
    });
    set_data(&m, "owned", &json(&format!(r#"{{"type":"FeatureCollection","features":[{}]}}"#, feats.join(","))));
}

/// 가까이 볼 때 보이는 곳의 땅 주인을 읽어요 (16×16칸 묶음마다 1분에 한 번까지)
fn load_lands(m: &JsValue) {
    let zoom = call(m, "getZoom", &[]).as_f64().unwrap_or(0.0);
    if zoom < GRID_Z - 0.3 || my_uid().is_empty() {
        return;
    }
    let b = call(m, "getBounds", &[]);
    let n = |v: JsValue| v.as_f64().unwrap_or(0.0);
    let (i0, j0) = cell_of(n(call(&b, "getSouth", &[])), n(call(&b, "getWest", &[])));
    let (i1, j1) = cell_of(n(call(&b, "getNorth", &[])), n(call(&b, "getEast", &[])));
    let now = js_sys::Date::now();
    let mut want = Vec::new();
    for bi in i0.div_euclid(16)..=i1.div_euclid(16) {
        for bj in j0.div_euclid(16)..=j1.div_euclid(16) {
            let k = bi * 10000 + bj;
            if READ_AT.with(|r| r.borrow().get(&k).is_none_or(|t| now - t > 60_000.0)) {
                want.push(k);
            }
        }
    }
    // 기울여서 멀리까지 보이면 가까운 30묶음까지만 읽어요 (한 번에 찾을 수 있는 수예요)
    want.truncate(30);
    if want.is_empty() {
        return;
    }
    for k in &want {
        READ_AT.with(|r| r.borrow_mut().insert(*k, now));
    }
    wasm_bindgen_futures::spawn_local(async move {
        let blks: js_sys::Array = want.iter().map(|k| JsValue::from_f64(*k as f64)).collect();
        let Ok(list) = cloud::call("landList", &[blks.into()]).await else {
            for k in &want {
                READ_AT.with(|r| r.borrow_mut().remove(k));
            }
            return;
        };
        OWNED.with(|o| {
            let mut o = o.borrow_mut();
            o.retain(|(i, j), _| !want.contains(&blk_of(*i, *j)));
            for l in js_sys::Array::from(&list).iter() {
                let num = |k: &str| get(&l, k).as_f64().unwrap_or(0.0);
                let st = |k: &str| get(&l, k).as_string().unwrap_or_default();
                o.insert((num("i") as i64, num("j") as i64), Land { owner: st("owner"), name: st("name"), back: num("back"), ask: num("ask") });
            }
        });
        redraw_owned();
        paint_land();
    });
}

/* ---------- 인벤의 땅 탭과 지도로 가기 ---------- */

/// 점이 든 읍·면·동 이름 ("시·도 시·군·구 읍·면·동"). 경계를 아직 안 읽었으면 빈 글
fn place_of(lat: f64, lon: f64) -> String {
    let inside = |ring: &JsValue| -> bool {
        let pts: Vec<(f64, f64)> = js_sys::Array::from(ring)
            .iter()
            .map(|c| {
                let c = js_sys::Array::from(&c);
                (c.get(0).as_f64().unwrap_or(0.0), c.get(1).as_f64().unwrap_or(0.0))
            })
            .collect();
        let mut x = false;
        for k in 0..pts.len() {
            let (a, b) = (pts[k], pts[(k + pts.len() - 1) % pts.len()]);
            if (a.1 > lat) != (b.1 > lat) && lon < (b.0 - a.0) * (lat - a.1) / (b.1 - a.1) + a.0 {
                x = !x;
            }
        }
        x
    };
    DONGS.with(|d| {
        for (b, g, name) in d.borrow().iter() {
            if lon < b[0] || lon > b[2] || lat < b[1] || lat > b[3] {
                continue;
            }
            let coords = get(g, "coordinates");
            let polys: Vec<JsValue> = if get(g, "type").as_string().as_deref() == Some("MultiPolygon") { js_sys::Array::from(&coords).iter().collect() } else { vec![coords] };
            for poly in polys {
                let rings = js_sys::Array::from(&poly);
                if inside(&rings.get(0)) && !rings.iter().skip(1).any(|h| inside(&h)) {
                    return name.clone();
                }
            }
        }
        String::new()
    })
}

/// 칸을 골라 카드를 띄우고 (fly면) 그 자리로 날아가요
fn focus_cell(m: &JsValue, i: i64, j: i64, fly: bool) {
    let (la, lo) = ((i as f64 + 0.5) * CELL_LAT, (j as f64 + 0.5) * CELL_LON);
    if fly {
        let z = call(m, "getZoom", &[]).as_f64().unwrap_or(16.0).max(16.0);
        call(m, "easeTo", &[dom::obj(&[("center", arr(&[lo, la])), ("zoom", z.into()), ("duration", 900.0.into())])]);
    }
    set_data(m, "cellsel", &cell_fc(i, j));
    select_province(m, "", "", "");
    show_card(&place_of(la, lo), &cell_name(i, j));
    pick_cell(i, j);
}

/// 인벤에서 땅을 누르면: 지도 탭으로 가서 그 칸을 보여줘요
pub fn show_cell(i: i64, j: i64) {
    let (la, lo) = ((i as f64 + 0.5) * CELL_LAT, (j as f64 + 0.5) * CELL_LON);
    match MAP.with(|m| m.borrow().clone()) {
        // 지도가 이미 있고 경계도 읽었으면 바로 날아가요
        Some(m) if DONGS.with(|d| !d.borrow().is_empty()) => focus_cell(&m, i, j, true),
        // 아직 없으면 그 자리에서 지도를 열고, 경계를 다 읽으면 칸을 골라요
        _ => {
            dom::store_set("map-last", &format!("{la:.5},{lo:.5},16.50,0.0,0.0"));
            TARGET.set(Some((i, j)));
        }
    }
    if let Some(t) = dom::doc().query_selector(r#".tabbar .tab[data-tab="map"]"#).ok().flatten().and_then(|t| t.dyn_into::<web_sys::HtmlElement>().ok()) {
        t.click();
    }
}

/// 내 땅 목록을 서버에서 읽어요 (이미 읽었으면 그대로)
pub async fn load_mine() {
    if MINE.with(|x| x.borrow().is_some()) || my_uid().is_empty() {
        return;
    }
    let Ok(list) = cloud::call("landMine", &[]).await else { return };
    let mut v: Vec<(i64, i64, f64, f64, f64, f64, f64)> = js_sys::Array::from(&list)
        .iter()
        .map(|l| {
            let n = |k: &str| get(&l, k).as_f64().unwrap_or(0.0);
            (n("i") as i64, n("j") as i64, n("area"), n("price"), n("back"), n("at"), n("ask"))
        })
        .collect();
    // 최근에 산 땅이 위에
    v.sort_by(|a, b| b.5.total_cmp(&a.5));
    MINE.with(|x| *x.borrow_mut() = Some(v.into_iter().map(|(i, j, a, p, b, _, k)| (i, j, a, p, b, k)).collect()));
}

const PIN: &str = r#"<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s-6.500-5.600-6.500-11a6.500 6.500 0 0 1 13 0c0 5.400-6.500 11-6.500 11z"/><circle cx="12" cy="10" r="2.400"/></svg>"#;
const CHEV: &str = r#"<svg class="chev" viewBox="0 0 8 14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 1l6 6-6 6"/></svg>"#;

/// 인벤의 땅 탭: 가진 땅 수·넓이·값과 땅 목록 (누르면 지도에서 보여줘요)
pub fn inv_lands_html() -> String {
    let Some(v) = MINE.with(|x| x.borrow().clone()) else {
        return r#"<p class="iv-empty">불러오는 중이에요</p>"#.into();
    };
    let (area, back): (f64, f64) = v.iter().fold((0.0, 0.0), |s, l| (s.0 + l.2, s.1 + l.4));
    let hero = format!(
        r#"<div class="card iv-land-hero"><span class="iv-land-ic">{PIN}</span><b class="iv-land-n">{}칸</b><p>모두 {} · 나라에 팔면 {}</p></div>"#,
        v.len(),
        sqm(area),
        won(back)
    );
    if v.is_empty() {
        return format!(r#"{hero}<p class="iv-empty">아직 산 땅이 없어요. 지도 탭에서 내가 서 있는 칸을 사 보세요</p>"#);
    }
    let rows: String = v
        .iter()
        .map(|(i, j, a, p, _, _)| {
            let place = place_of((*i as f64 + 0.5) * CELL_LAT, (*j as f64 + 0.5) * CELL_LON);
            // 시·도는 빼고 "시·군·구 읍·면·동"만 (한 줄에 넓이까지 보이게)
            let place = place.split(' ').skip(1).collect::<Vec<_>>().join(" ");
            let sub = if place.is_empty() { format!("{} · {}", sqm(*a), won(*p)) } else { format!("{} · {}", dom::esc(&place), sqm(*a)) };
            format!(
                r#"<li><button class="row" type="button" data-act="land" data-i="{i}" data-j="{j}"><span class="ico-sq" style="background:#0a7cff">{PIN}</span><span class="row-main"><b>{}</b><span>{sub}</span></span>{CHEV}</button></li>"#,
                cell_name(*i, *j)
            )
        })
        .collect();
    format!(r#"{hero}<h2 class="section-title">내 땅 <small class="iv-n">{}칸</small></h2><div class="card iv-land-card"><ul class="list" id="iv-lands">{rows}</ul></div>"#, v.len())
}

/* ---------- 거래 탭이 쓰는 도움 ---------- */

/// 읍·면·동 경계를 아직 안 읽었으면 읽어 둬요 (지도를 안 열고도 땅 이름에 동네를 보여주려고요)
pub async fn ensure_places() {
    if DONGS.with(|d| !d.borrow().is_empty()) {
        return;
    }
    if let Some(dong) = fetch_json("app/data/dongs-kr.json?v=2").await {
        cache_dongs(&dong);
    }
}
/// "시·군·구 읍·면·동" (시·도는 빼요). 경계를 아직 안 읽었거나 바다면 빈 글
pub fn place_short(i: i64, j: i64) -> String {
    place_of((i as f64 + 0.5) * CELL_LAT, (j as f64 + 0.5) * CELL_LON).split(' ').skip(1).collect::<Vec<_>>().join(" ")
}
pub fn cell_title(i: i64, j: i64) -> String {
    cell_name(i, j)
}
pub fn cell_sqm(v: f64) -> String {
    sqm(v)
}
pub fn cell_won(v: f64) -> String {
    won(v)
}
/// 내 땅 (줄, 칸, 넓이, 값, 돌려받는 값, 거래 탭에 올린 값)
pub fn mine_list() -> Vec<(i64, i64, f64, f64, f64, f64)> {
    MINE.with(|x| x.borrow().clone()).unwrap_or_default()
}
/// 땅이 바뀌었어요 (사고팔고 올리고 내림): 내 땅 목록과 지도의 주인 표시를 다시 읽게 해요
pub fn land_changed() {
    MINE.with(|x| *x.borrow_mut() = None);
    READ_AT.with(|r| r.borrow_mut().clear());
    if let Some(m) = MAP.with(|m| m.borrow().clone()) {
        load_lands(&m);
    }
}
/// 내 땅 목록을 읽었는지
pub fn mine_loaded() -> bool {
    MINE.with(|x| x.borrow().is_some())
}
