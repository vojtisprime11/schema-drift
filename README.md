# schema-drift

**Finds structured data that contradicts your own website.**

Validators tell you whether your JSON-LD is well formed. That is a different question from
whether it is *true*.

A page can carry perfectly valid schema.org that tells Google the product is free, in stock
and has a five-star rating, while the page itself says the product does not exist yet. Every
validator passes. The site is lying, and nothing tells you.

```bash
npx github:vojtisprime11/schema-drift https://example.com --must-not-claim forSale
```

Zero dependencies. Node 18+. Reads the **deployed** site, not your source, because what
matters is what is actually being served.

---

## Why this exists

Every page of a site I built said the same thing: not for sale, no price, no ship date,
nothing manufactured. Then I read the JSON-LD I was feeding search engines:

```json
{
  "@type": "Product",
  "releaseDate": "",
  "offers": {
    "@type": "Offer",
    "availability": "https://schema.org/PreOrder",
    "priceCurrency": "EUR",
    "price": "0"
  }
}
```

That does not say "not for sale". To a machine it says the item is **free and orderable
now**. Search Console had already opened its Merchant listings reports, because it had taken
me at my word.

Nobody wrote that sentence. It assembled itself out of four fields that each looked
reasonable. The underlying problem is that `Offer` has no field for *there is no offer*: a
price of zero is still a price, and `PreOrder` is still a claim. Prose can carry a negation.
A schema field cannot, because the vocabulary only contains values that assert something.

The full write-up is here:
[Our own structured data told Google the belt was free](https://vyldor.com/journal/we-told-google-the-belt-was-free).

Structured data also fails silently by design. Google does not report a block it discarded
for an empty value; the rich result simply never appears. So this is a check you have to run
yourself, and it belongs in CI next to your tests.

---

## Usage

```bash
# crawl the sitemap and check every page
schema-drift https://example.com

# specific paths only
schema-drift https://example.com /product /pricing

# everything from a config file
schema-drift --config schema-drift.config.json
```

Exits `1` on any finding, so it can gate a deploy.

### Options

| Option | What it does |
|---|---|
| `--must-not-claim a,b` | claims your site must never make (see below) |
| `--banned-text <regex>` | phrasing that must not appear in any machine-readable field |
| `--ignore <substring>` | skip URLs containing this |
| `--quiet` | print findings only |

### Config file

```json
{
  "origin": "https://example.com",
  "mustNotClaim": ["forSale", "reviewed", "employs", "funded"],
  "bannedText": ["^a (black|brown) .*belt", "revolutionary"],
  "require": {
    "Product": ["name", "image", "description"],
    "Organization": ["url", "logo"]
  },
  "ignore": ["/admin", "/preview"],
  "allowMissing": false
}
```

---

## Rules

### Claims you have forbidden

The reason the tool exists. You declare what is not true about your project, and it fails if
the markup claims it anyway.

| Name | Fails on |
|---|---|
| `forSale` | `offers`, `price`, `priceCurrency`, `priceSpecification`, `lowPrice`, `highPrice`, `acceptedPaymentMethod`, or an `availability` meaning you can order it |
| `reviewed` | `aggregateRating`, `review`, `reviewCount`, `ratingValue` |
| `inStock` | `inventoryLevel`, or `availability: InStock` |
| `released` | `releaseDate`, `datePublished`, `productionDate` |
| `employs` | `numberOfEmployees`, `employee` |
| `funded` | `funding`, `funder`, `investment` |

A plain text property is deliberately **allowed**:

```json
{
  "@type": "PropertyValue",
  "name": "Availability",
  "value": "Not for sale. No price set, no ship date."
}
```

A machine can read that, and it cannot turn it into a number. That is the whole trick: if
you cannot state something truthfully in a typed field, state it in an untyped one rather
than picking the nearest wrong value.

### Empty values

`""`, `null`, `"undefined"`, `"null"` and `"NaN"` are not blanks. They are malformed fields,
and a search engine may drop the entire block over one of them.

Numbers `0`, `false` and `[]` are **not** findings. An implementation that flags those is
worse than no check, because you will start ignoring it.

### Missing basics

A node with no `@type` is invisible. A top-level node with no `@context` is not linked data
at all. Nested nodes are not expected to repeat `@context`.

### Banned wording

Wording rules usually get enforced on visible copy and forgotten in structured data — which
is where they matter more, because that is the version a summariser quotes back as fact.

### Required fields

Per `@type`, for the types you care about. Not a full schema.org conformance check; use
Google's Rich Results Test for that. This is for the two or three fields you keep
forgetting.

---

## In CI

```yaml
name: schema
on: [push]
jobs:
  drift:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 20 }
      - run: npx github:vojtisprime11/schema-drift --config schema-drift.config.json
```

Run it against production on a schedule too. Drift arrives through a CMS edit or a
dependency bump as often as through a commit.

---

## What this is not

- **Not a schema.org conformance validator.** Use the
  [Rich Results Test](https://search.google.com/test/rich-results) or the
  [schema.org validator](https://validator.schema.org/) for that. They answer "is this
  valid". This answers "is this true".
- **Not an SEO score.** There is no number at the end. Either something contradicts your
  stated policy or it does not.
- **Not a crawler.** It reads your sitemap or the paths you give it, once, sequentially, and
  identifies itself honestly in the user agent.

## Tests

```bash
node test.mjs
```

Thirty cases, and the important ones are not invented — the fixtures are the exact JSON-LD
that shipped on a live site and claimed a product was free. A check that always passes
proves nothing, so the suite requires that the tool catches that markup and stays quiet on
the corrected version.

## Licence

MIT.
