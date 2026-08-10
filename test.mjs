/**
 * Tests for schema-drift.
 *
 * The cases are not invented. `BEFORE` is the exact JSON-LD that shipped on a live site and
 * told Google a product was free while every page of that site said it was not for sale.
 * If the tool cannot catch that, it has no reason to exist.
 *
 * Run: node test.mjs
 */
import {
  emptyValues, missingBasics, forbiddenClaims, bannedText, requiredFields, extractJsonLd,
} from "./schema-drift.mjs";

let failed = 0;
function check(label, condition, detail = "") {
  if (!condition) failed += 1;
  console.log(`${condition ? "ok  " : "FAIL"} ${label}${detail ? `  — ${detail}` : ""}`);
}

const BEFORE = {
  "@context": "https://schema.org",
  "@type": "Product",
  name: "Example Belt",
  description: "A black full-grain leather belt with a docked audio module.",
  releaseDate: "",
  offers: {
    "@type": "Offer",
    availability: "https://schema.org/PreOrder",
    priceCurrency: "EUR",
    price: "0",
  },
};

const AFTER = {
  "@context": "https://schema.org",
  "@type": "Product",
  name: "Example Belt",
  description: "A smart leather belt that works as a screen-free interface to a phone.",
  additionalProperty: [
    { "@type": "PropertyValue", name: "Availability", value: "Not for sale. Free waitlist only." },
  ],
};

const forSale = { mustNotClaim: ["forSale"] };

// --- the case the tool was written for
const beforeSale = forbiddenClaims(BEFORE, "Product", forSale);
check("catches price", beforeSale.some((f) => f.at.endsWith(".price")), JSON.stringify(beforeSale.map(f => f.at)));
check("catches priceCurrency", beforeSale.some((f) => f.at.endsWith(".priceCurrency")));
check("catches the offers node", beforeSale.some((f) => f.at === "Product.offers"));
check("catches PreOrder availability", beforeSale.some((f) => /PreOrder/.test(f.detail)));
check("catches the empty releaseDate", emptyValues(BEFORE, "Product", {})
  .some((f) => f.at === "Product.releaseDate"));

// --- and stays quiet on the fixed version
check("no sale claims after the fix", forbiddenClaims(AFTER, "Product", forSale).length === 0,
  JSON.stringify(forbiddenClaims(AFTER, "Product", forSale)));
check("no empty values after the fix", emptyValues(AFTER, "Product", {}).length === 0);
check("a text Availability property is allowed",
  forbiddenClaims(AFTER, "Product", forSale).length === 0);

// --- empty vs falsy: the distinction a naive implementation gets wrong
check("null is a finding", emptyValues({ a: null }, "X", {}).length === 1);
check("whitespace is a finding", emptyValues({ a: "  " }, "X", {}).length === 1);
check("the string 'undefined' is a finding", emptyValues({ a: "undefined" }, "X", {}).length === 1);
check("number 0 is NOT a finding", emptyValues({ a: 0 }, "X", {}).length === 0);
check("false is NOT a finding", emptyValues({ a: false }, "X", {}).length === 0);
check("empty array is NOT a finding", emptyValues({ a: [] }, "X", {}).length === 0);

// --- nesting
check("finds a price nested in an array",
  forbiddenClaims({ list: [{ offers: { price: "9" } }] }, "X", forSale).length > 0);
check("reports a usable path",
  forbiddenClaims({ list: [{ offers: { price: "9" } }] }, "X", forSale)
    .some((f) => f.at === "X.list[0].offers"));

// --- other claim families
check("catches aggregateRating when reviews are forbidden",
  forbiddenClaims({ aggregateRating: { ratingValue: "5" } }, "X", { mustNotClaim: ["reviewed"] })
    .length > 0);
check("catches numberOfEmployees when a team is forbidden",
  forbiddenClaims({ numberOfEmployees: 12 }, "X", { mustNotClaim: ["employs"] }).length > 0);
check("unknown claim names are ignored, not crashed",
  forbiddenClaims(BEFORE, "X", { mustNotClaim: ["nonsense"] }).length === 0);
check("no policy means no findings", forbiddenClaims(BEFORE, "X", {}).length === 0);

// --- basics
check("missing @type is a finding",
  missingBasics({ "@context": "https://schema.org" }, "X").length === 1);
check("missing @context at top level is a finding",
  missingBasics({ "@type": "Product" }, "Product").some((f) => f.rule === "no-context"));
check("nested nodes are not required to carry @context",
  missingBasics({ "@type": "Offer" }, "Product.offers").every((f) => f.rule !== "no-context"));

// --- banned wording
check("banned phrasing in a description is caught",
  bannedText(BEFORE, "Product", { bannedText: ["^a black .*belt"] }).length > 0);
check("banned phrasing does not match the rewritten description",
  bannedText(AFTER, "Product", { bannedText: ["^a black .*belt"] }).length === 0);

// --- required fields
check("a missing required field is caught",
  requiredFields({ "@type": "Product", name: "x" }, "Product",
    { require: { Product: ["name", "image"] } }).some((f) => f.at === "Product.image"));
check("present required fields are fine",
  requiredFields({ "@type": "Product", name: "x", image: "y" }, "Product",
    { require: { Product: ["name", "image"] } }).length === 0);

// --- extraction
check("extracts one block",
  extractJsonLd('<script type="application/ld+json">{"a":1}</script>').length === 1);
check("extracts a block with extra attributes",
  extractJsonLd('<script id="x" type="application/ld+json" data-y="1">{"a":1}</script>').length === 1);
check("handles single quotes",
  extractJsonLd("<script type='application/ld+json'>{\"a\":1}</script>").length === 1);
check("ignores other script tags",
  extractJsonLd('<script type="text/javascript">var a=1</script>').length === 0);
check("extracts several blocks",
  extractJsonLd('<script type="application/ld+json">{"a":1}</script>'
    + '<script type="application/ld+json">{"b":2}</script>').length === 2);

console.log(failed ? `\n${failed} test(s) failed` : "\nall tests passed");
process.exit(failed ? 1 : 0);
