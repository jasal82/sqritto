//! Diagramme als Code: Mermaid und PlantUML werden im Programm selbst zu SVG
//! gezeichnet, ohne Java, Graphviz, Browser oder Netzzugriff.
//!
//! Beide Bibliotheken messen Texte mit den Schriften, die auch im PDF und auf
//! der HTML-Seite verwendet werden (Inter und JetBrains Mono). So passen die
//! Kästen in beiden Ausgaben zum Text.

use std::collections::HashMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::rc::Rc;
use std::sync::OnceLock;

use parking_lot::Mutex;

use plantuml_core::klimt::font::{Dimension, StringBounder, UFont};
use plantuml_core::tim::resolver::{BundledResolver, ResolvedFile, Resolver};
use regex::Regex;
use serde::Serialize;

use crate::fonts;

/// Platzhalter vor allen IDs im SVG. Die Engine ersetzt ihn je Diagramm, damit
/// sich mehrere Diagramme auf einer HTML-Seite nicht ins Gehege kommen.
pub const ID_PREFIX: &str = "ts-dia-";

const SANS: &str = "Inter, sans-serif";
const MONO: &str = "'JetBrains Mono', monospace";

/// Ein gezeichnetes Diagramm; Maße in CSS-Pixeln.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Diagram {
    pub svg: String,
    pub width: f64,
    pub height: f64,
}

/// `line` zählt ab 1 innerhalb des Diagramm-Codes.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DiagramError {
    #[serde(rename = "error")]
    pub message: String,
    pub line: Option<usize>,
}

impl DiagramError {
    fn new(message: impl Into<String>, line: Option<usize>) -> Self {
        DiagramError { message: message.into(), line }
    }
}

/// Für die Engine: [`Diagram`] oder [`DiagramError`] als JSON. Fertige
/// Diagramme werden zwischengespeichert, sie hängen nur vom Code ab.
pub fn render_json(language: &str, code: &str) -> String {
    static CACHE: OnceLock<Mutex<HashMap<(String, String), String>>> = OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    let key = (language.to_string(), code.to_string());
    if let Some(json) = cache.lock().get(&key) {
        return json.clone();
    }
    match render(language, code) {
        Ok(diagram) => {
            let json = serde_json::to_string(&diagram).unwrap_or_default();
            let mut cache = cache.lock();
            if cache.len() > 300 {
                cache.clear();
            }
            cache.insert(key, json.clone());
            json
        }
        Err(e) => serde_json::to_string(&e).unwrap_or_default(),
    }
}

/// Zeichnet ein Diagramm. `language` ist `mermaid` oder `plantuml`.
pub fn render(language: &str, code: &str) -> Result<Diagram, DiagramError> {
    // Ein Fehler in einer der Bibliotheken darf nicht die Engine beenden.
    let svg = catch_unwind(AssertUnwindSafe(|| match language {
        "mermaid" => mermaid(code),
        _ => plantuml(code),
    }))
    .unwrap_or_else(|_| Err(DiagramError::new(tr!("interner Fehler beim Zeichnen", "internal error while drawing"), None)))?;
    clean(&svg)
}

// ---------------------------------------------------------------- Mermaid

fn mermaid(code: &str) -> Result<String, DiagramError> {
    // Auszeichnungen in Beschriftungen erschienen sonst als Text im Diagramm.
    static MARKUP: OnceLock<Regex> = OnceLock::new();
    let markup = MARKUP.get_or_init(|| Regex::new(r"(?i)</?(?:b|strong|i|em|u|small)>").expect("Muster"));
    let code = &*markup.replace_all(code, "");

    static RENDERER: OnceLock<merman::Renderer> = OnceLock::new();
    let renderer = RENDERER.get_or_init(|| {
        let environment = merman::SvgEnvironment::deterministic().with_line_width_measurer(|text, style| {
            let family = style.font_family.as_deref().unwrap_or_default();
            let weight = style.font_weight.as_deref().unwrap_or_default();
            let bold = weight.starts_with("bold") || weight.parse::<u32>().is_ok_and(|w| w >= 600);
            let italic = style.font_style.as_deref().is_some_and(|s| s != "normal");
            Some(fonts::text_width(text, is_mono(family), bold, italic) * style.font_size)
        });
        merman::Renderer::builder()
            .with_site_config(merman::MermaidConfig::from_value(serde_json::json!({
                "fontFamily": SANS,
                "themeVariables": { "fontFamily": SANS },
            })))
            .with_svg_environment(environment)
            .build()
            .expect("Mermaid-Einstellungen")
    });
    match renderer.render_svg(code) {
        Ok(svg) => Ok(svg.svg().to_string()),
        Err(e) => {
            let mut line = None;
            if let merman::RenderError::Parse(d) = &e {
                line = d.terminal_diagnostic_details().span.map(|s| line_at(code, s.start));
            }
            Err(mermaid_error(&e.to_string(), code, line))
        }
    }
}

/// Verständliche Meldungen für die häufigsten Fehler; sonst der Text der
/// Bibliothek ohne Vorspann und ohne lange Listen erwarteter Zeichen.
fn mermaid_error(message: &str, code: &str, line: Option<usize>) -> DiagramError {
    let first = code.lines().position(|l| !l.trim().is_empty()).map_or(1, |i| i + 1);
    if message.contains("no Mermaid diagram detected") {
        let text = tr!(
            "Die Diagrammart fehlt oder ist unbekannt. Sie steht in der ersten Zeile, z. B. `flowchart LR` oder `sequenceDiagram`.",
            "The diagram type is missing or unknown. It belongs in the first line, e.g. `flowchart LR` or `sequenceDiagram`."
        );
        return DiagramError::new(text, Some(first));
    }
    if message.contains("capability `math`") {
        let line = code.lines().position(|l| l.contains("$$")).map(|i| i + 1);
        return DiagramError::new(tr!("Formeln (`$$…$$`) sind in Diagrammen nicht möglich.", "Formulas (`$$…$$`) are not supported in diagrams."), line);
    }
    let text = message.split_once("): ").filter(|(p, _)| p.starts_with("Diagram parse error")).map_or(message, |(_, t)| t);
    let text = match text.split_once("; expected ") {
        Some((found, expected)) if expected.matches(',').count() > 2 => found,
        _ => text,
    };
    DiagramError::new(text, line)
}

fn line_at(code: &str, offset: usize) -> usize {
    code.bytes().take(offset).filter(|b| *b == b'\n').count() + 1
}

// --------------------------------------------------------------- PlantUML

/// Misst Texte für PlantUML mit Inter bzw. JetBrains Mono.
#[derive(Debug, Clone, Copy)]
struct Bounder;

impl StringBounder for Bounder {
    fn calculate_dimension(&self, font: &UFont, text: &str) -> Dimension {
        let width = fonts::text_width(text, is_mono(&font.svg_family()), font.face.is_bold(), font.face.italic);
        Dimension::new(width * font.size2d(), plantuml_core::klimt::font::line_height(font))
    }

    fn to_rc(&self) -> Rc<dyn StringBounder> {
        Rc::new(*self)
    }
}

/// Nur die mitgelieferten Bibliotheken und Designs, keine Dateien oder URLs –
/// aber mit der echten Uhrzeit für `%date()`.
struct Bundled;

impl Resolver for Bundled {
    fn read_file(&self, _name: &str, _current_dir: Option<&str>) -> Option<ResolvedFile> {
        None
    }
    fn read_stdlib(&self, name: &str) -> Option<String> {
        BundledResolver.read_stdlib(name)
    }
    fn all_stdlib_names(&self) -> Vec<String> {
        BundledResolver.all_stdlib_names()
    }
    fn read_theme(&self, name: &str, from: Option<&str>, dir: Option<&str>) -> Option<String> {
        BundledResolver.read_theme(name, from, dir)
    }
    fn all_theme_names(&self) -> Vec<String> {
        BundledResolver.all_theme_names()
    }
    fn now_millis(&self) -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as i64)
    }
}

/// Wie `plantuml_core::render`, aber mit eigenen Schriftmaßen, genaueren
/// Fehlerzeilen und den Korrekturen aus [`fix_symbols`].
fn plantuml(code: &str) -> Result<String, DiagramError> {
    use plantuml_core::{chrome, command::UmlSource, diagram::DiagramType, export, preproc, psystem, style, tim};

    // `@startuml` und `@enduml` dürfen fehlen, der Codeblock grenzt das
    // Diagramm schon ab.
    let find = |prefix: &str| code.lines().map(str::trim_start).find_map(|l| l.strip_prefix(prefix));
    let (source, offset) = match find("@start") {
        None => (format!("@startuml\n{code}\n@enduml\n"), 1),
        Some(_) if find("@end").is_some() => (code.to_string(), 0),
        Some(kind) => {
            let kind: String = kind.chars().take_while(|c| c.is_ascii_alphanumeric()).collect();
            (format!("{code}\n@end{kind}\n"), 0)
        }
    };
    let start = source.lines().position(|l| l.trim_start().starts_with("@start")).unwrap_or(0);
    let last = source.lines().count();
    // PlantUML zählt ab 0 = `@start…`; ausgegeben wird die Zeile im Codeblock.
    let at = |position: usize| Some((start + position + 1).min(last).saturating_sub(offset).max(1));

    let block = preproc::split_blocks(&source, &[]).into_iter().next().ok_or_else(|| DiagramError::new(empty(), None))?;
    let first = block.first().map(|l| l.string().to_string()).unwrap_or_default();
    let pre = tim::loader::preprocess(block, &tim::loader::Defines::new(), Rc::new(Bundled), Default::default());
    if let Some(e) = pre.error {
        return Err(DiagramError::new(plantuml_message(&e.message), at(e.location.location().map_or(0, |l| l.position))));
    }
    let source = UmlSource::from_lines(pre.lines);

    let types = DiagramType::find_start_types(&first);
    let mut parsed = None;
    let mut error: Option<(usize, String)> = None;
    for factory in psystem::factories().iter().filter(|f| types.contains(&f.diagram_type())) {
        match factory.create(&source) {
            Ok(d) => {
                parsed = Some(d);
                break;
            }
            // Am meisten hilft der Fehler, vor dem das meiste erkannt wurde.
            Err(e) => {
                let position = e.position();
                if error.as_ref().is_none_or(|(p, _)| position > *p) {
                    error = Some((position, e.message));
                }
            }
        }
    }
    let Some(mut diagram) = parsed else {
        return Err(match error {
            Some((position, message)) => DiagramError::new(plantuml_message(&message), at(position)),
            None => DiagramError::new(tr!("Unbekannte Diagrammart „{first}“.", "Unknown diagram type “{first}”."), at(0)),
        });
    };
    if let Some(d) = diagram.as_any().downcast_ref::<plantuml_core::classdiagram::ClassDiagram>() {
        fix_symbols(d, &source);
    }
    for w in &pre.artifact.warnings {
        diagram.base_mut().add_warning(w.clone());
    }

    let bounder: Rc<dyn StringBounder> = Rc::new(Bounder);
    let skin = Rc::new(diagram.base().skin_param.clone());
    let content = diagram.text_block(&bounder, &skin);
    let base = diagram.base();
    let margin = match skin.style_builder().merged_style(&style::queries::DOCUMENT) {
        Some(s) if s.has_value(style::PName::Margin) => s.margin(),
        _ => diagram.default_margins(),
    };
    let mut options = export::ExportOptions::new(&skin, base.diagram_type, margin);
    options.back_color = base.calculate_back_color();
    options.scale = base.scale;
    let content = chrome::create(content, base, &skin, &diagram.title());
    Ok(export::export_svg(content.as_ref(), bounder, &options))
}

fn plantuml_message(message: &str) -> String {
    if message.starts_with("Syntax Error?") {
        return tr!("Diese Zeile wurde nicht verstanden.", "This line was not understood.");
    }
    if let Some(file) = message.strip_prefix("cannot include ") {
        return tr!(
            "„{file}“ kann nicht eingebunden werden. Möglich sind nur die mitgelieferten Bibliotheken, z. B. `!include <C4/C4_Container>`.",
            "“{file}” cannot be included. Only the bundled libraries are available, e.g. `!include <C4/C4_Container>`."
        );
    }
    if message == "Cannot open URL" {
        return tr!(
            "Adressen können nicht eingebunden werden. Möglich sind nur die mitgelieferten Bibliotheken, z. B. `!include <C4/C4_Container>`.",
            "URLs cannot be included. Only the bundled libraries are available, e.g. `!include <C4/C4_Container>`."
        );
    }
    message.to_string()
}

/// `plantuml-core` 0.6.1 zeichnet zwei verbreitete Schreibweisen mit dem
/// falschen Symbol: Anwendungsfälle (`usecase X`) als Komponente und Elemente,
/// die nur in einer Verbindung vorkommen (`[A] --> (B)`), als Schnittstelle.
/// Hier bekommen sie das richtige Symbol, bevor das Layout berechnet wird.
fn fix_symbols(diagram: &plantuml_core::classdiagram::ClassDiagram, source: &plantuml_core::command::UmlSource) {
    use plantuml_core::abel::LeafType;
    use plantuml_core::decoration::usymbol::usymbols;

    static ARROW: OnceLock<Regex> = OnceLock::new();
    let arrow = ARROW.get_or_init(|| {
        let end = r"(\[[^\[\]]+\]|\([^()]+\)/?|:[^:]+:/?)";
        Regex::new(&format!(r"^\s*(?:{end}|\S+|\x22[^\x22]+\x22)\s.*?[-=.~]\S*\s+(?:\x22[^\x22]*\x22\s+)?(?:{end})?")).expect("Muster")
    });
    let skin = &diagram.cuca.base.skin_param;
    let mut ends = std::collections::HashMap::new();
    for line in &source.lines {
        if let Some(c) = arrow.captures(line.string()) {
            for end in [c.get(1), c.get(2)].into_iter().flatten() {
                let end = end.as_str();
                let name = end.trim_end_matches('/');
                ends.insert(name[1..name.len() - 1].to_string(), end.to_string());
            }
        }
    }
    let default = usymbols::interface().snames();
    let actor = skin.actor_style().to_usymbol().snames();
    for leaf in diagram.cuca.leafs() {
        match (leaf.leaf_type(), leaf.usymbol()) {
            (Some(LeafType::Usecase), None) => leaf.set_usymbol(Some(usymbols::usecase())),
            (Some(LeafType::UsecaseBusiness), None) => leaf.set_usymbol(Some(usymbols::usecase_business())),
            (Some(LeafType::Description), Some(symbol)) if symbol.snames() == default || symbol.snames() == actor => {
                let symbol = match ends.get(&leaf.name()).map(String::as_str) {
                    Some(end) if end.starts_with('[') => skin.component_style().to_usymbol(),
                    Some(end) if end.starts_with('(') && end.ends_with('/') => usymbols::usecase_business(),
                    Some(end) if end.starts_with('(') => usymbols::usecase(),
                    Some(end) if end.ends_with('/') => usymbols::actor_stickman_business(),
                    Some(_) => skin.actor_style().to_usymbol(),
                    None => continue,
                };
                leaf.set_usymbol(Some(symbol));
            }
            _ => {}
        }
    }
}

// ------------------------------------------------------------- Nacharbeit

fn is_mono(family: &str) -> bool {
    let f = family.to_ascii_lowercase();
    ["mono", "courier", "consolas", "menlo"].iter().any(|m| f.contains(m))
}

/// Schreibt das SVG neu: eindeutige IDs, die Schriften des Dokuments, nichts
/// Ausführbares (Skripte, `on…`-Attribute, `javascript:`-Links) und keine Maße
/// am Wurzelelement, die bestimmt das Dokument.
fn clean(svg: &str) -> Result<Diagram, DiagramError> {
    let bad = |e: String| DiagramError::new(tr!("ungültiges SVG: {e}", "invalid SVG: {e}"), None);
    let options = roxmltree::ParsingOptions { allow_dtd: false, ..Default::default() };
    let doc = roxmltree::Document::parse_with_options(svg, options).map_err(|e| bad(e.to_string()))?;
    let root = doc.root_element();
    let view: Vec<f64> = root
        .attribute("viewBox")
        .unwrap_or_default()
        .split([' ', ','])
        .filter_map(|v| v.parse().ok())
        .collect();
    let &[_, _, width, height] = view.as_slice() else {
        return Err(bad("viewBox".into()));
    };
    if !(width > 0.0 && height > 0.0) {
        return Err(DiagramError::new(empty(), None));
    }
    let mut out = String::with_capacity(svg.len());
    write_element(root, true, &mut out);
    Ok(Diagram { svg: out, width, height })
}

fn empty() -> String {
    tr!("Das Diagramm ist leer.", "The diagram is empty.")
}

fn write_element(node: roxmltree::Node, is_root: bool, out: &mut String) {
    let name = node.tag_name().name();
    if matches!(name, "script" | "foreignObject" | "iframe") {
        return;
    }
    out.push('<');
    out.push_str(name);
    if is_root {
        out.push_str(" xmlns=\"http://www.w3.org/2000/svg\" xmlns:xlink=\"http://www.w3.org/1999/xlink\"");
    }
    for a in node.attributes() {
        let key = a.name();
        let value = a.value();
        let link = key == "href" || key == "src";
        let skip = key.starts_with("on")
            || key.starts_with("data-")
            || (is_root && matches!(key, "width" | "height" | "style" | "role" | "contentStyleType" | "zoomAndPan" | "version" | "preserveAspectRatio"))
            || key.starts_with("aria-")
            || (link && !safe_link(value))
            || (key == "target");
        if skip {
            continue;
        }
        let value = match key {
            "id" => format!("{ID_PREFIX}{value}"),
            "href" if value.starts_with('#') => format!("#{ID_PREFIX}{}", &value[1..]),
            "font-family" => (if is_mono(value) { MONO } else { SANS }).to_string(),
            _ => scope_urls(value),
        };
        let prefix = if a.namespace() == Some("http://www.w3.org/1999/xlink") {
            "xlink:"
        } else if a.namespace() == Some("http://www.w3.org/XML/1998/namespace") {
            "xml:"
        } else {
            ""
        };
        out.push_str(&format!(" {prefix}{key}=\"{}\"", escape(&value, true)));
    }
    if !node.has_children() {
        out.push_str("/>");
        return;
    }
    out.push('>');
    for child in node.children() {
        if child.is_element() {
            write_element(child, false, out);
        } else if child.is_text() {
            let text = child.text().unwrap_or_default();
            if name == "style" {
                out.push_str(&escape(&scope_css(text), false));
            } else {
                out.push_str(&escape(text, false));
            }
        }
    }
    out.push_str(&format!("</{name}>"));
}

fn safe_link(target: &str) -> bool {
    let t = target.trim().to_ascii_lowercase();
    ["#", "http://", "https://", "mailto:", "data:image/"].iter().any(|p| t.starts_with(p))
}

fn scope_urls(value: &str) -> String {
    value.replace("url(#", &format!("url(#{ID_PREFIX}")).replace("url('#", &format!("url('#{ID_PREFIX}")).replace("url(\"#", &format!("url(\"#{ID_PREFIX}"))
}

/// Setzt den Platzhalter vor die IDs aller Selektoren (`#a .x, #a .y {`), aber
/// nicht vor Farbwerte (`fill: #fff`), und trägt die Schriften ein.
fn scope_css(css: &str) -> String {
    static ID: OnceLock<Regex> = OnceLock::new();
    static FAMILY: OnceLock<Regex> = OnceLock::new();
    let id = ID.get_or_init(|| Regex::new(r"#([A-Za-z_])").expect("Muster"));
    let family = FAMILY.get_or_init(|| Regex::new(r"font-family:[^;}]+").expect("Muster"));
    let mut out = String::with_capacity(css.len() + 256);
    for part in css.split_inclusive(['{', '}']) {
        if part.ends_with('{') {
            out.push_str(&id.replace_all(part, format!("#{ID_PREFIX}$1")));
        } else {
            let part = scope_urls(part);
            out.push_str(&family.replace_all(&part, |c: &regex::Captures| format!("font-family:{}", if is_mono(&c[0]) { MONO } else { SANS })));
        }
    }
    out
}

fn escape(text: &str, attribute: bool) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' if attribute => out.push_str("&quot;"),
            c => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn draw(language: &str, code: &str) -> Diagram {
        render(language, code).unwrap_or_else(|e| panic!("{e:?}\n{code}"))
    }

    fn error(language: &str, code: &str) -> (Option<usize>, String) {
        let e = render(language, code).unwrap_err();
        (e.line, e.message)
    }

    #[test]
    fn common_diagrams() {
        for code in [
            "flowchart TD\n  A[Eins] --> B{Zwei}",
            "sequenceDiagram\n  A->>B: Hallo",
            "classDiagram\n  A <|-- B",
            "stateDiagram-v2\n  [*] --> An",
            "erDiagram\n  A ||--o{ B : hat",
            "gantt\n  dateFormat YYYY-MM-DD\n  section S\n  T :a, 2026-01-01, 3d",
            "pie\n  \"A\" : 3\n  \"B\" : 1",
            "mindmap\n  root\n    Ast",
        ] {
            assert!(draw("mermaid", code).width > 10.0, "{code}");
        }
        for code in [
            "Alice -> Bob : Hallo",
            "class A\nA <|-- B",
            "start\n:Schritt;\nstop",
            "[*] --> An",
            "@startmindmap\n* A\n** B\n@endmindmap",
            "@startgantt\n[A] lasts 3 days\n@endgantt",
            "@startjson\n{\"a\": 1}\n@endjson",
            "!include <C4/C4_Container>\nPerson(k, \"Kunde\")",
            "!theme plain\nA -> B",
        ] {
            assert!(draw("plantuml", code).width > 10.0, "{code}");
        }
    }

    /// Umgehung der beiden Fehler in `plantuml-core` (siehe `fix_symbols`):
    /// Anwendungsfälle sind Ellipsen mit Text darin, Komponenten Rechtecke.
    #[test]
    fn plantuml_symbols() {
        let explicit = draw("plantuml", "usecase Bestellen\n[API]\nBestellen --> [API]").svg;
        let implicit = draw("plantuml", ":Kunde: --> (Bestellen)\n(Bestellen) --> [API]").svg;
        for svg in [&explicit, &implicit] {
            assert_eq!(svg.matches("<ellipse").count(), if svg == &implicit { 2 } else { 1 }, "{svg}");
            assert!(svg.contains("<rect"), "{svg}");
        }
    }

    #[test]
    fn plantuml_frame_is_optional() {
        let full = draw("plantuml", "@startuml\nA -> B\n@enduml");
        assert_eq!(draw("plantuml", "A -> B"), full);
        assert_eq!(draw("plantuml", "@startuml\nA -> B"), full);
    }

    #[test]
    fn errors_name_the_line() {
        assert_eq!(error("mermaid", "flowchart LR\n  A --> B\n  B --> C[offen").0, Some(3));
        assert_eq!(error("plantuml", "@startuml\nA -> B\ndas ist nichts\n@enduml"), (Some(3), "Diese Zeile wurde nicht verstanden.".into()));
        assert_eq!(error("plantuml", "A -> B\ndas ist nichts").0, Some(2));
        let (line, message) = error("mermaid", "\nunbekannt\n  A");
        assert!(line == Some(2) && message.starts_with("Die Diagrammart fehlt"), "{line:?} {message}");
        let (line, message) = error("mermaid", "flowchart LR\n  A --> B[\"$$x^2$$\"]");
        assert!(line == Some(2) && message.starts_with("Formeln"), "{line:?} {message}");
        // Dateien und Adressen werden nicht gelesen.
        for file in ["/etc/passwd", "../sqritto.toml", "https://example.org/x.puml"] {
            let (line, message) = error("plantuml", &format!("!include {file}\nA -> B"));
            assert!(line == Some(1) && message.contains("nicht eingebunden werden"), "{message}");
        }
        assert_eq!(error("plantuml", "!while 1 == 1\nA -> B\n!endwhile").1, "Infinite loop?");
    }

    /// Das SVG steht direkt in der HTML-Seite: nichts Ausführbares, IDs mit
    /// Platzhalter, nur die Schriften des Dokuments.
    #[test]
    fn svg_is_safe_to_embed() {
        let mermaid = draw("mermaid", "flowchart LR\n  A[<b>Fett</b>] --> B\n  click A \"javascript:alert(1)\"\n  click B \"https://example.org\"").svg;
        assert!(mermaid.contains(">Fett<") && mermaid.contains("https://example.org"), "{mermaid}");
        let plantuml = draw("plantuml", "class A [[javascript:alert(1)]]\nclass B [[https://example.org]]").svg;
        for svg in [&mermaid, &plantuml] {
            for bad in ["<script", "javascript:", " onclick", "foreignObject", "Helvetica", "trebuchet"] {
                assert!(!svg.contains(bad), "{bad}: {svg}");
            }
            let ids: Vec<_> = svg.match_indices(" id=\"").map(|(i, m)| &svg[i + m.len()..]).collect();
            assert!(ids.iter().all(|id| id.starts_with(ID_PREFIX)), "{svg}");
        }
        assert!(mermaid.contains(&format!("#{ID_PREFIX}")));
    }
}
