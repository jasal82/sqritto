//! Schriftverwaltung: eingebettete Schriften (Inter, JetBrains Mono, Typst-
//! Standardschriften), Systemschriften und dokumentlokale Schriften.

use std::path::Path;
use std::sync::{Arc, OnceLock};

use typst::foundations::Bytes;
use typst::text::{Font, FontBook};
use typst::utils::LazyHash;
use typst_kit::fonts::FontStore;

use crate::assets;

static BASE: OnceLock<Arc<FontStore>> = OnceLock::new();

/// Startet das Einlesen der Systemschriften im Hintergrund.
pub fn preload() {
    std::thread::spawn(|| {
        let _ = base();
    });
}

/// Gemeinsamer Schriftbestand aller Dokumente.
pub fn base() -> Arc<FontStore> {
    BASE.get_or_init(|| {
        let started = std::time::Instant::now();
        let mut store = FontStore::new();
        // Eingebettete Schriften zuerst, damit sie Vorrang haben.
        for path in assets::list("fonts/") {
            if !(path.ends_with(".ttf") || path.ends_with(".otf")) {
                continue;
            }
            if let Some(data) = assets::asset(&path) {
                let bytes = Bytes::new(data.into_owned());
                store.extend(Font::iter(bytes).map(|f| {
                    let info = f.info().clone();
                    (f, info)
                }));
            }
        }
        store.extend(typst_kit::fonts::embedded());
        store.extend(typst_kit::fonts::system());
        tracing::info!(
            "Schriften geladen: {} Schnitte in {:?}",
            store.book().families().count(),
            started.elapsed()
        );
        Arc::new(store)
    })
    .clone()
}

/// Breite eines Textes in Geviert mit den eingebetteten Schriften Inter bzw.
/// JetBrains Mono. Diagramme messen damit, wie groß ihre Kästen werden müssen.
pub fn text_width(text: &str, mono: bool, bold: bool, italic: bool) -> f64 {
    static FACES: OnceLock<Vec<Option<ttf_parser::Face<'static>>>> = OnceLock::new();
    let faces = FACES.get_or_init(|| {
        let load = |family: &str, style: &str| {
            let data = assets::asset(&format!("fonts/{family}-{style}.ttf"))?;
            ttf_parser::Face::parse(data.into_owned().leak(), 0).ok()
        };
        let styles = ["Regular", "Bold", "Italic", "BoldItalic"];
        ["Inter", "JetBrainsMono"].iter().flat_map(|f| styles.map(|s| load(f, s))).collect()
    });
    let face = faces[mono as usize * 4 + italic as usize * 2 + bold as usize].as_ref();
    text.chars()
        .map(|c| {
            let advance = face.and_then(|f| Some(f.glyph_hor_advance(f.glyph_index(c)?)? as f64 / f.units_per_em() as f64));
            // Zeichen aus Ersatzschriften: ostasiatische und Emojis sind breit.
            advance.unwrap_or(if c >= '\u{1100}' { 1.0 } else { 0.6 })
        })
        .sum()
}

/// Schriften eines Dokuments: gemeinsamer Bestand plus Ordner `fonts/`.
pub struct DocFonts {
    base: Arc<FontStore>,
    base_len: usize,
    extra: Vec<Font>,
    book: LazyHash<FontBook>,
}

impl DocFonts {
    pub fn new(root: &Path) -> Self {
        let base = base();
        let mut book: FontBook = (**base.book()).clone();
        let base_len = count(&book);
        let mut extra = Vec::new();
        let dir = root.join("fonts");
        if dir.is_dir() {
            for entry in walkdir::WalkDir::new(&dir).max_depth(3).into_iter().flatten() {
                let p = entry.path();
                let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
                if !matches!(ext.as_str(), "ttf" | "otf" | "ttc" | "otc") {
                    continue;
                }
                if let Ok(data) = std::fs::read(p) {
                    for font in Font::iter(Bytes::new(data)) {
                        book.push(font.info().clone());
                        extra.push(font);
                    }
                }
            }
        }
        Self { base, base_len, extra, book: LazyHash::new(book) }
    }

    pub fn book(&self) -> &LazyHash<FontBook> {
        &self.book
    }

    pub fn font(&self, index: usize) -> Option<Font> {
        if index < self.base_len {
            self.base.font(index)
        } else {
            self.extra.get(index - self.base_len).cloned()
        }
    }

    pub fn family_names(&self) -> Vec<String> {
        let mut v: Vec<String> = self.book.families().map(|(name, _)| name.to_string()).collect();
        v.sort_by_key(|a| a.to_lowercase());
        v.dedup();
        v
    }
}

fn count(book: &FontBook) -> usize {
    let mut n = 0;
    while book.info(n).is_some() {
        n += 1;
    }
    n
}
