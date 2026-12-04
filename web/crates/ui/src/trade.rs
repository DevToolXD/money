//! 거래 탭: 물물교환이나 멸공으로 사고팔 물건을 올려요 (사진·무엇을 내놓는지·무엇과 바꾸고 싶은지·멸공 값).
//! 생김새는 SNS와 같은 유리 카드 피드이고, 거래는 "제안하기"로 글쓴이와 메시지를 열어서 해요.
//! 서버를 아끼려고 탭을 열 때 최근 40개만 읽고(15초 안에는 다시 읽지 않아요), 올리기·완료·지우기 뒤에만 다시 읽어요.

use std::cell::{Cell, RefCell};

use wasm_bindgen::prelude::*;
use wasm_bindgen::JsCast;
use wasm_bindgen_futures::spawn_local;

use crate::dom::{self, by_id, esc, safe_img};

#[derive(Clone, Default)]
struct Item {
    id: String,
    by: String,
    title: String,
    want: String,
    price: f64,
    text: String,
    img: String,
    done: bool,
    at: f64,
}

/// 거래 탭에 올라온 땅
#[derive(Clone, Default)]
struct Ask {
    id: String,
    i: i64,
    j: i64,
    owner: String,
    area: f64,
    ask: f64,
}

thread_local! {
    /// 땅 거래 화면인지 (아니면 물건 거래)
    static LAND_MODE: Cell<bool> = const { Cell::new(false) };
    static ASKS: RefCell<Vec<Ask>> = const { RefCell::new(Vec::new()) };
    static ASKS_LOADED: Cell<bool> = const { Cell::new(false) };
    static PAYING: Cell<bool> = const { Cell::new(false) };
    static ITEMS: RefCell<Vec<Item>> = const { RefCell::new(Vec::new()) };
    static DRAFT_IMG: RefCell<String> = const { RefCell::new(String::new()) };
    static BOUND: Cell<bool> = const { Cell::new(false) };
    static BUSY: Cell<bool> = const { Cell::new(false) };
    static LOADING: Cell<bool> = const { Cell::new(false) };
    static AT: Cell<f64> = const { Cell::new(0.0) };
}

const SWAP: &str = r#"<path d="M7 7h12l-3-3M17 17H5l3 3"/>"#;
const COIN: &str = r#"<circle cx="12" cy="12" r="8.5"/><path d="M9 9.5h6M12 9.5v6"/>"#;
const SEND: &str = r#"<path d="M20.5 3.5L10 14"/><path d="M20.5 3.5l-6.5 17-4-6.5-6.5-4z"/>"#;
const CHECK: &str = r#"<path d="M5 12.5l4.5 4.5L19 7.5"/>"#;
const TRASH: &str = r#"<path d="M4.5 7h15M9.5 7V5h5v2M6.5 7l1 13h9l1-13"/>"#;
const X: &str = r#"<path d="M7 7l10 10M17 7L7 17"/>"#;

fn svg(d: &str) -> String {
    format!(r#"<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">{d}</svg>"#)
}
fn my_uid() -> String {
    cloud::cloud().and_then(|c| cloud::get(&c, "uid").as_string()).unwrap_or_default()
}
fn person(uid: &str) -> (String, String, String) {
    let p = cloud::call_now("peek", &[JsValue::from_str(uid)]).unwrap_or(JsValue::NULL);
    let g = |k: &str| cloud::get(&p, k).as_string().unwrap_or_default();
    let n = g("name");
    (if n.is_empty() { g("id") } else { n }, g("id"), g("photo"))
}

fn card(t: &Item) -> String {
    let me = my_uid();
    let (n, _, ph) = person(&t.by);
    let pic = safe_img(&t.img, 300000);
    let mine = t.by == me;
    let foot = if mine {
        format!(
            r#"<button type="button" class="tr-go{}" data-act="done">{}{}</button><button type="button" class="pl-del" data-act="del" aria-label="글 지우기">{}</button>"#,
            if t.done { " on" } else { "" },
            svg(CHECK),
            if t.done { "거래 완료됨" } else { "거래 완료로 표시" },
            svg(TRASH)
        )
    } else if t.done {
        r#"<span class="tr-closed">거래가 끝났어요</span>"#.to_string()
    } else {
        format!(r#"<button type="button" class="tr-go primary" data-act="offer">{}제안하기</button>"#, svg(SEND))
    };
    format!(
        r#"<article class="sns-card tr-card{done}" data-id="{id}"><header class="pl-head"><button type="button" class="sns-who" data-uid="{by}">{av}<span><b>{n}{bl}</b><small>{ago}</small></span></button>{badge}</header>{img}<h2 class="pl-title">{title}</h2><div class="pl-chips">{want}{price}</div>{text}<footer class="pl-foot">{foot}</footer></article>"#,
        done = if t.done { " is-done" } else { "" },
        id = esc(&t.id),
        by = esc(&t.by),
        av = crate::presence::wrap(dom::avatar_html(&n, &ph, "avatar contact sns-cav"), &t.by),
        n = esc(&n),
        bl = crate::profile::blue(&t.by),
        ago = crate::sns::ago(t.at),
        badge = if t.done { r#"<span class="tr-badge">완료</span>"# } else { r#"<span class="pl-soon">거래 중</span>"# },
        img = if pic.is_empty() { String::new() } else { format!(r#"<div class="tr-img" style="background-image:url({pic})" role="img" aria-label="물건 사진"></div>"#) },
        title = esc(&t.title),
        want = if t.want.is_empty() { String::new() } else { format!(r#"<span class="pl-chip">{}{} 와(과) 바꿔요</span>"#, svg(SWAP), esc(&t.want)) },
        price = if t.price > 0.0 { format!(r#"<span class="pl-chip tr-price">{}{} 멸공</span>"#, svg(COIN), cloud::fmt_num(t.price, 0)) } else { String::new() },
        text = if t.text.is_empty() { String::new() } else { format!(r#"<p class="pl-text">{}</p>"#, esc(&t.text)) },
    )
}

pub fn repaint() {
    let Some(f) = by_id("trade-feed") else { return };
    if !cloud::signed_in() {
        return dom::set_html_if(&f, r#"<p class="sns-empty">로그인하면 거래 글을 볼 수 있어요</p>"#);
    }
    if LAND_MODE.get() {
        return paint_land(&f);
    }
    let html: String = ITEMS.with(|p| p.borrow().iter().map(card).collect());
    let was_empty = f.child_element_count() == 0 || f.query_selector(".tr-card").ok().flatten().is_none();
    dom::set_html_if(&f, &if html.is_empty() {
        if LOADING.get() { r#"<p class="sns-empty">불러오는 중이에요</p>"#.into() } else { r#"<div class="pl-empty"><b>아직 거래 글이 없어요</b><p>아래 + 버튼으로 바꾸고 싶은 물건을 올려 보세요</p></div>"#.into() }
    } else {
        html.clone()
    });
    if was_empty && !html.is_empty() {
        dom::reveal(&f);
    }
}

async fn load() {
    AT.set(js_sys::Date::now());
    LOADING.set(ITEMS.with(|p| p.borrow().is_empty()));
    repaint();
    let r = cloud::call("tradesList", &[]).await;
    LOADING.set(false);
    let Ok(list) = r else {
        crate::shell::toast("거래 글을 불러오지 못했어요");
        return repaint();
    };
    let v: Vec<Item> = js_sys::Array::from(&list)
        .iter()
        .map(|it| {
            let s = |k: &str| cloud::get(&it, k).as_string().unwrap_or_default();
            let n = |k: &str| cloud::get(&it, k).as_f64().unwrap_or(0.0);
            Item { id: s("id"), by: s("by"), title: s("title"), want: s("want"), price: n("price"), text: s("text"), img: s("img"), done: cloud::get(&it, "done").is_truthy(), at: n("at") }
        })
        .collect();
    let uids: js_sys::Array = v.iter().map(|t| JsValue::from_str(&t.by)).collect();
    ITEMS.with(|p| *p.borrow_mut() = v);
    repaint();
    let _ = cloud::call("fetchProfiles", &[uids.into()]).await;
    repaint();
}

fn on_feed(e: web_sys::Event) {
    if LAND_MODE.get() {
        return on_land(e);
    }
    if let Some(b) = dom::closest(&e, "[data-uid]") {
        let uid = dom::data(&b, "uid");
        return crate::profile::show(&uid, &person(&uid).0, None);
    }
    let Some(b) = dom::closest(&e, "[data-act]") else { return };
    let Some(card) = dom::closest(&e, ".tr-card") else { return };
    let (id, act) = (dom::data(&card, "id"), dom::data(&b, "act"));
    let Some(item) = ITEMS.with(|p| p.borrow().iter().find(|x| x.id == id).cloned()) else { return };
    if BUSY.replace(true) {
        return;
    }
    dom::vibrate(10);
    spawn_local(async move {
        match act.as_str() {
            "offer" => {
                let (n, uid_id, ph) = person(&item.by);
                match crate::chat::people::chat_with(&item.by, &uid_id, &n, &ph).await {
                    Ok(cid) => {
                        crate::chat::thread::open(&cid);
                        // 제안하기를 누르면 "거래 글 ○○ 보고 연락드려요"를 바로 보내요 (같은 글에는 한 번만)
                        let key = format!("offered:{}", item.id);
                        if dom::store_get(&key, "") != "1" {
                            let text = format!("거래 글 \"{}\" 보고 연락드려요", item.title);
                            let (c2, to, t2) = (cid.clone(), item.by.clone(), text.clone());
                            let r = crate::chat::queue_send(move || {
                                let payload = dom::obj(&[("type", "text".into()), ("text", JsValue::from_str(&t2))]);
                                cloud::call_now("send", &[JsValue::from_str(&c2), JsValue::from_str(&to), payload, JsValue::from_str(&t2)])
                            })
                            .await;
                            match r {
                                Ok(_) => {
                                    dom::store_set(&key, "1");
                                    crate::shell::toast("판매자에게 제안을 보냈어요");
                                }
                                Err(_) => crate::shell::toast("제안을 보내지 못했어요. 대화창에서 다시 보내 주세요"),
                            }
                        }
                    }
                    Err(_) => crate::shell::toast("대화를 열지 못했어요"),
                }
            }
            "done" => match cloud::call("tradeDone", &[JsValue::from_str(&id), (!item.done).into()]).await {
                Ok(_) => {
                    crate::shell::toast(if item.done { "다시 거래 중으로 바꿨어요" } else { "거래 완료로 표시했어요" });
                    load().await;
                }
                Err(e) => crate::shell::toast(&format!("바꾸지 못했어요. {}", cloud::why(&e.code))),
            },
            _ => {
                if crate::shell::ask("이 거래 글을 지울까요?", "지우면 되돌릴 수 없어요.", "지우기", "취소").await {
                    match cloud::call("tradeDelete", &[JsValue::from_str(&id)]).await {
                        Ok(_) => {
                            crate::shell::toast("거래 글을 지웠어요");
                            load().await;
                        }
                        Err(e) => crate::shell::toast(&format!("지우지 못했어요. {}", cloud::why(&e.code))),
                    }
                }
            }
        }
        BUSY.set(false);
    });
}

/* ---------- 새 거래 글 ---------- */
fn sheet(on: bool) {
    let Some(s) = by_id("trade-compose") else { return };
    if on {
        s.set_hidden(false);
        let _ = s.offset_width();
        let _ = s.class_list().add_1("on");
    } else {
        let _ = s.class_list().remove_1("on");
        let s2 = s.clone();
        spawn_local(async move {
            dom::sleep(320).await;
            if !s2.class_list().contains("on") {
                s2.set_hidden(true);
            }
        });
    }
}
fn input(id: &str) -> Option<web_sys::HtmlInputElement> {
    by_id(id)?.dyn_into().ok()
}
fn val(id: &str) -> String {
    input(id).map(|i| i.value()).or_else(|| by_id(id).and_then(|e| e.dyn_into::<web_sys::HtmlTextAreaElement>().ok()).map(|t| t.value())).unwrap_or_default().trim().to_string()
}
fn paint_draft() {
    let img = DRAFT_IMG.with(|d| d.borrow().clone());
    if let Some(p) = by_id("tr-prev") {
        let s = safe_img(&img, 300000);
        dom::set_html_if(&p, &if s.is_empty() {
            format!(r#"<button type="button" class="tr-addimg" id="tr-addimg">{}<span>사진 넣기</span></button>"#, svg(r#"<rect x="3.5" y="5" width="17" height="14" rx="3"/><circle cx="9" cy="10" r="1.6"/><path d="M20.5 16l-5-5-8 8"/>"#))
        } else {
            format!(r#"<div class="sns-pv" style="background-image:url({s})"><button type="button" class="sns-pvx" id="tr-pvx" aria-label="사진 빼기">{}</button></div>"#, svg(X))
        });
    }
    if let Some(b) = by_id("tr-post") {
        let ok = !val("tr-title").is_empty() && (!val("tr-want").is_empty() || val("tr-price").parse::<f64>().is_ok_and(|p| p > 0.0));
        let _ = if ok { b.remove_attribute("disabled") } else { b.set_attribute("disabled", "") };
    }
}
pub fn open_compose() {
    if !cloud::signed_in() {
        return crate::shell::toast("로그인하고 거래 글을 올릴 수 있어요");
    }
    if LAND_MODE.get() {
        return crate::shell::toast("내 땅 팔기에서 값을 적고 올려요");
    }
    paint_draft();
    sheet(true);
}
fn post() {
    let (title, want, text) = (val("tr-title"), val("tr-want"), val("tr-text"));
    let price: f64 = val("tr-price").chars().filter(|c| c.is_ascii_digit()).collect::<String>().parse().unwrap_or(0.0);
    if title.is_empty() || (want.is_empty() && price <= 0.0) {
        return crate::shell::toast("무엇을 내놓는지와, 바꾸고 싶은 것이나 멸공 값을 적어 주세요");
    }
    if [&title, &want, &text].iter().any(|s| s.contains(['<', '>'])) {
        return crate::shell::toast("< > 는 쓸 수 없어요");
    }
    if BUSY.replace(true) {
        return;
    }
    let img = DRAFT_IMG.with(|d| d.borrow().clone());
    let v = dom::obj(&[
        ("title", JsValue::from_str(&title.chars().take(40).collect::<String>())),
        ("want", JsValue::from_str(&want.chars().take(40).collect::<String>())),
        ("price", price.min(100_000_000.0).into()),
        ("text", JsValue::from_str(&text.chars().take(300).collect::<String>())),
        ("img", JsValue::from_str(&img)),
    ]);
    spawn_local(async move {
        let r = cloud::call("tradeCreate", &[v]).await;
        BUSY.set(false);
        match r {
            Ok(_) => {
                for id in ["tr-title", "tr-want", "tr-price"] {
                    if let Some(i) = input(id) {
                        i.set_value("");
                    }
                }
                if let Some(t) = by_id("tr-text").and_then(|e| e.dyn_into::<web_sys::HtmlTextAreaElement>().ok()) {
                    t.set_value("");
                }
                DRAFT_IMG.with(|d| d.borrow_mut().clear());
                sheet(false);
                crate::shell::toast("거래 글을 올렸어요");
                dom::vibrate(16);
                load().await;
            }
            Err(e) => crate::shell::toast(&format!("올리지 못했어요. {}", cloud::why(&e.code))),
        }
    });
}

fn bind() {
    if let Some(f) = by_id("trade-feed") {
        dom::on(&f, "click", on_feed);
    }
    if let Some(tabs) = by_id("trade-tabs") {
        dom::on(&tabs, "click", |e| {
            if let Some(b) = dom::closest(&e, "[data-tt]") {
                dom::vibrate(5);
                set_mode(dom::data(&b, "tt") == "land");
            }
        });
    }
    if let Some(s) = by_id("trade-compose") {
        dom::on(&s, "click", |e| {
            if dom::closest(&e, "[data-close]").is_some() || dom::closest(&e, ".sns-panel").is_none() {
                return sheet(false);
            }
            if dom::closest(&e, "#tr-addimg").is_some() {
                if let Some(f) = by_id("tr-file") {
                    f.click();
                }
                return;
            }
            if dom::closest(&e, "#tr-pvx").is_some() {
                DRAFT_IMG.with(|d| d.borrow_mut().clear());
                return paint_draft();
            }
            if dom::closest(&e, "#tr-post").is_some() {
                post();
            }
        });
        dom::on(&s, "input", |_| paint_draft());
    }
    if let Some(f) = by_id("tr-file") {
        dom::on(&f, "change", |_| {
            let Some(file) = crate::chat::attach::take_file("tr-file") else { return };
            spawn_local(async move {
                match crate::chat::attach::read_image(file, 1080.0, 280000, 0.78, false).await {
                    Ok(img) => {
                        DRAFT_IMG.with(|d| *d.borrow_mut() = img);
                        paint_draft();
                    }
                    Err(_) => crate::shell::toast("사진을 넣지 못했어요"),
                }
            });
        });
    }
}

/// 거래 탭을 열 때 (미리 읽어 둔 걸 먼저 보여주고, 5초가 지났으면 조용히 새로 읽어요)
pub fn open() {
    crate::sns::bind_once();
    if !BOUND.replace(true) {
        bind();
    }
    repaint();
    if cloud::signed_in() && js_sys::Date::now() - AT.get() > 5_000.0 {
        spawn_local(load());
    }
    if cloud::signed_in() && LAND_MODE.get() {
        spawn_local(load_land());
    }
}

/* ---------- 땅 거래: 내 땅에 값을 붙여 올리고, 올라온 땅을 사요 ---------- */

const PIN: &str = r#"<path d="M12 21s-6.500-5.600-6.500-11a6.500 6.500 0 0 1 13 0c0 5.400-6.500 11-6.500 11z"/><circle cx="12" cy="10" r="2.400"/>"#;

fn set_mode(land: bool) {
    LAND_MODE.set(land);
    for b in dom::qsa(&dom::doc().document_element().expect("html"), "#trade-tabs [data-tt]") {
        dom::toggle(&b, "on", (dom::data(&b, "tt") == "land") == land);
    }
    dom::set_text("trade-lead", if land { "내 땅에 값을 붙여 올리면 다른 사람이 살 수 있어요. 팔리면 대금은 알아서 들어와요." } else { "바꾸고 싶은 물건을 올리고, 마음에 드는 글에 제안해 보세요. 물물교환도, 멸공으로 사고팔기도 돼요." });
    repaint();
    if land {
        spawn_local(load_land());
    }
}

fn paint_land(f: &web_sys::HtmlElement) {
    let me = my_uid();
    let mine = crate::map::mine_list();
    let asks: Vec<Ask> = ASKS.with(|a| a.borrow().clone());
    let rows: String = mine
        .iter()
        .map(|(i, j, area, _, _, ask)| {
            let place = crate::map::place_short(*i, *j);
            let sub = if place.is_empty() { crate::map::cell_sqm(*area) } else { format!("{} · {}", esc(&place), crate::map::cell_sqm(*area)) };
            let act = if *ask > 0.0 {
                format!(r#"<span class="tl-ask">{}</span><button type="button" class="tl-btn" data-act="unlist">내리기</button>"#, crate::map::cell_won(*ask))
            } else {
                r#"<input class="tl-in" type="text" inputmode="numeric" maxlength="9" placeholder="멸공 값" aria-label="팔 값"><button type="button" class="tl-btn primary" data-act="list">올리기</button>"#.to_string()
            };
            format!(r#"<li class="tl-row" data-land="{i}_{j}"><span class="ico-sq" style="background:#0a7cff">{}</span><span class="row-main"><b>{}</b><span>{sub}</span></span>{act}</li>"#, svg(PIN), crate::map::cell_title(*i, *j))
        })
        .collect();
    let mine_html = if !crate::map::mine_loaded() {
        r#"<p class="tl-empty">불러오는 중이에요</p>"#.to_string()
    } else if mine.is_empty() {
        r#"<p class="tl-empty">아직 내 땅이 없어요. 지도 탭에서 서 있는 칸을 살 수 있어요</p>"#.to_string()
    } else {
        format!(r#"<div class="card tl-card"><ul class="list">{rows}</ul></div>"#)
    };
    let cards: String = asks
        .iter()
        .map(|a| {
            let (n, _, ph) = person(&a.owner);
            let place = crate::map::place_short(a.i, a.j);
            let mine = a.owner == me;
            let foot = if mine { r#"<span class="tr-closed">내 땅이에요</span>"#.to_string() } else { format!(r#"<button type="button" class="tr-go primary" data-act="landbuy">{}사기 · {}</button>"#, svg(COIN), crate::map::cell_won(a.ask)) };
            format!(
                r#"<article class="sns-card tr-card" data-land="{id}"><header class="pl-head"><button type="button" class="sns-who" data-uid="{by}">{av}<span><b>{n}{bl}</b><small>땅 주인</small></span></button><span class="pl-soon">땅 판매</span></header><h2 class="pl-title">{title}</h2><div class="pl-chips">{place}<span class="pl-chip">{area}</span><span class="pl-chip tr-price">{coin}{ask}</span></div><footer class="pl-foot">{foot}</footer></article>"#,
                id = esc(&a.id),
                by = esc(&a.owner),
                av = crate::presence::wrap(dom::avatar_html(&n, &ph, "avatar contact sns-cav"), &a.owner),
                n = esc(&n),
                bl = crate::profile::blue(&a.owner),
                title = crate::map::cell_title(a.i, a.j),
                place = if place.is_empty() { String::new() } else { format!(r#"<span class="pl-chip">{}{}</span>"#, svg(PIN), esc(&place)) },
                area = crate::map::cell_sqm(a.area),
                coin = svg(COIN),
                ask = crate::map::cell_won(a.ask),
            )
        })
        .collect();
    let sale = if cards.is_empty() {
        if ASKS_LOADED.get() { r#"<div class="pl-empty"><b>팔고 있는 땅이 없어요</b><p>내 땅에 값을 붙여 올려 보세요</p></div>"#.to_string() } else { r#"<p class="tl-empty">불러오는 중이에요</p>"#.to_string() }
    } else {
        cards
    };
    dom::set_html_if(f, &format!(r#"<h2 class="sh-h">내 땅 팔기</h2>{mine_html}<h2 class="sh-h">팔고 있는 땅</h2>{sale}"#));
}

async fn load_land() {
    crate::map::ensure_places().await;
    let (mine, asks) = (crate::map::load_mine(), cloud::call("landAskList", &[]));
    mine.await;
    repaint();
    let Ok(list) = asks.await else {
        ASKS_LOADED.set(true);
        crate::shell::toast("팔고 있는 땅을 불러오지 못했어요");
        return repaint();
    };
    let v: Vec<Ask> = js_sys::Array::from(&list)
        .iter()
        .map(|it| {
            let n = |k: &str| cloud::get(&it, k).as_f64().unwrap_or(0.0);
            Ask { id: cloud::get(&it, "id").as_string().unwrap_or_default(), i: n("i") as i64, j: n("j") as i64, owner: cloud::get(&it, "owner").as_string().unwrap_or_default(), area: n("area"), ask: n("ask") }
        })
        .collect();
    let uids: js_sys::Array = v.iter().map(|a| JsValue::from_str(&a.owner)).collect();
    ASKS.with(|a| *a.borrow_mut() = v);
    ASKS_LOADED.set(true);
    repaint();
    let _ = cloud::call("fetchProfiles", &[uids.into()]).await;
    repaint();
}

fn on_land(e: web_sys::Event) {
    if let Some(b) = dom::closest(&e, "[data-uid]") {
        let uid = dom::data(&b, "uid");
        return crate::profile::show(&uid, &person(&uid).0, None);
    }
    let Some(b) = dom::closest(&e, "[data-act]") else { return };
    let act = dom::data(&b, "act");
    let id = dom::closest(&e, "[data-land]").map(|r| dom::data(&r, "land")).unwrap_or_default();
    if id.is_empty() || BUSY.replace(true) {
        return;
    }
    dom::vibrate(10);
    let row = dom::closest(&e, ".tl-row");
    spawn_local(async move {
        match act.as_str() {
            "list" | "unlist" => {
                let ask: f64 = if act == "list" {
                    row.and_then(|r| r.query_selector(".tl-in").ok().flatten()).and_then(|i| i.dyn_into::<web_sys::HtmlInputElement>().ok()).map(|i| i.value().chars().filter(|c| c.is_ascii_digit()).collect::<String>().parse().unwrap_or(0.0)).unwrap_or(0.0)
                } else {
                    0.0
                };
                if act == "list" && ask < 1.0 {
                    crate::shell::toast("팔 값을 멸공으로 적어 주세요");
                } else {
                    match cloud::call("landAsk", &[JsValue::from_str(&id), ask.into()]).await {
                        Ok(_) => {
                            crate::shell::toast(if ask >= 1.0 { "거래 탭에 땅을 올렸어요" } else { "땅을 내렸어요" });
                            crate::map::land_changed();
                            load_land().await;
                        }
                        Err(e) => crate::shell::toast(&format!("바꾸지 못했어요. {}", cloud::why(&e.code))),
                    }
                }
            }
            "landbuy" => buy_land(id).await,
            _ => {}
        }
        BUSY.set(false);
    });
}

async fn buy_land(id: String) {
    let Some(a) = ASKS.with(|x| x.borrow().iter().find(|a| a.id == id).cloned()) else { return };
    let title = crate::map::cell_title(a.i, a.j);
    if !crate::shell::ask(&format!("{title}을 살까요?"), &format!("{}이 빠지고 이 땅이 내 땅이 돼요. 땅 주인에게 대금이 가요.", crate::map::cell_won(a.ask)), "사기", "취소").await {
        return;
    }
    if let Err(m) = crate::money::ensure(a.ask).await {
        crate::shell::ask("살 수 없어요", &m, "확인", "").await;
        return;
    }
    let id2 = id.clone();
    let f = Closure::once_into_js(move || cloud::call_now("landTrade", &[JsValue::from_str(&id2)]).unwrap_or(JsValue::UNDEFINED));
    match cloud::settle(crate::money::wallet_op(f.unchecked_into()).into()).await {
        Ok(v) => {
            let paid = v.as_f64().unwrap_or(a.ask);
            crate::money::log(&dom::obj(&[("t", js_sys::Date::now().into()), ("name", JsValue::from_str(&format!("{title} 땅 구입"))), ("cat", "땅".into()), ("icon", "land".into()), ("amt", (-paid).into())]));
            dom::vibrate(14);
            crate::shell::toast(&format!("{title}을 샀어요"));
            crate::map::land_changed();
            load_land().await;
        }
        Err(e) => {
            crate::shell::toast(&format!("사지 못했어요. {}", cloud::why(&e.code)));
            load_land().await;
        }
    }
}

/// 내가 판 땅의 대금을 받아요 (사는 사람이 대금을 맡겨 두면 파는 사람이 앱을 열 때 알아서 받아 가요)
pub fn claim_land_pays() {
    if !cloud::signed_in() || PAYING.replace(true) {
        return;
    }
    spawn_local(async {
        if let Ok(list) = cloud::call("landPays", &[]).await {
            for p in js_sys::Array::from(&list).iter() {
                let pid = cloud::get(&p, "id").as_string().unwrap_or_default();
                let land = cloud::get(&p, "land").as_string().unwrap_or_default();
                let p2 = pid.clone();
                let f = Closure::once_into_js(move || cloud::call_now("landPayClaim", &[JsValue::from_str(&p2)]).unwrap_or(JsValue::UNDEFINED));
                if let Ok(v) = cloud::settle(crate::money::wallet_op(f.unchecked_into()).into()).await {
                    let amt = v.as_f64().unwrap_or(0.0);
                    let mut ij = land.split('_').map(|x| x.parse::<i64>().unwrap_or(0));
                    let title = crate::map::cell_title(ij.next().unwrap_or(0), ij.next().unwrap_or(0));
                    crate::money::log(&dom::obj(&[("t", js_sys::Date::now().into()), ("name", JsValue::from_str(&format!("{title} 땅 판매"))), ("cat", "땅".into()), ("icon", "land".into()), ("amt", amt.into())]));
                    crate::shell::toast(&format!("{title}이 팔려서 {}을 받았어요", crate::map::cell_won(amt)));
                    crate::map::land_changed();
                }
            }
        }
        // 내 땅을 지나간 사람들이 맡겨 둔 통행료 (한 번에 열 개까지, 모아서 한 번만 알려요)
        if let Ok(list) = cloud::call("tollList", &[]).await {
            let (mut got, mut n) = (0.0, 0);
            for p in js_sys::Array::from(&list).iter().take(10) {
                let tid = cloud::get(&p, "id").as_string().unwrap_or_default();
                let t2 = tid.clone();
                let f = Closure::<dyn Fn() -> JsValue>::new(move || cloud::call_now("tollClaim", &[JsValue::from_str(&t2)]).unwrap_or(JsValue::UNDEFINED)).into_js_value();
                if let Ok(v) = cloud::settle(crate::money::wallet_op(f.unchecked_into()).into()).await {
                    got += v.as_f64().unwrap_or(0.0);
                    n += 1;
                }
            }
            if n > 0 {
                crate::money::log(&dom::obj(&[("t", js_sys::Date::now().into()), ("name", JsValue::from_str(&format!("땅 통행료 {n}건"))), ("cat", "땅".into()), ("icon", "land".into()), ("amt", got.into())]));
                crate::shell::toast(&format!("내 땅을 지나간 사람들에게 통행료 {}을 받았어요", crate::map::cell_won(got)));
                dom::vibrate(14);
            }
        }
        PAYING.set(false);
    });
}
