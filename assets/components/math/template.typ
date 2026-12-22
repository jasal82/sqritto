#let ts-math-inline(formula: "", alt: none) = math.equation(
  block: false,
  alt: if alt in (none, "") { formula } else { alt },
  eval(formula, mode: "math"),
)
