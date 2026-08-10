#!/usr/bin/env node
/**
 * schema-drift — finds structured data that contradicts your own website.
 *
 * Existing validators check whether your JSON-LD is well formed. That is a different
 * question from whether it is true. A page can carry perfectly valid schema.org that tells
 * Google the product is free, in stock and reviewed, while the page itself says the product
 * does not exist yet. The markup validates. The site is lying.
 *
 * That gap is what this checks. You declare what your site must never claim, and it reads
 * the deployed pages and fails if the machine-readable copy claims it anyway.
 *
 * Zero dependencies. Node 18 or newer.
 *
 * Usage:
 *   schema-drift https://example.com                 crawl the sitemap
 *   schema-drift https://example.com/a /b /c         specific paths
 *   schema-drift --config schema-drift.config.json
 *
 * Exit code 1 on any finding, so it works as a CI step.
 */

import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const VERSION = "1.0.1";

// ---------------------------------------------------------------- rules
//
// Each rule gets every JSON-LD node on every page and returns findings. They are separate
// functions rather than one pass because the useful ones are not syntax checks, and each
// answers a question a human would ask.

/** Empty strings and nulls. Not "unfilled" — a malformed field, which search engines drop. */
function emptyValues(node, path, options) {
  const findings = [];
  const walk = (value, at) => {
    if (value === null) {
      findings.push({ rule: "empty", at, detail: "null" });
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${at}[${index}]`));
    } else if (typeof value === "object") {
      for (const [key, inner] of Object.entries(value)) walk(inner, `${at}.${key}`);
    } else if (typeof value === "string" && (!value.trim() || value === "undefined"
               || value === "null" || value === "NaN")) {
      findings.push({ rule: "empty", at, detail: JSON.stringify(value) });
    }
  };
  walk(node, path);
  return findings;
}

/** A node with no @type is invisible; with no @context it is not linked data at all. */
function missingBasics(node, path) {
  const findings = [];
  if (typeof node !== "object" || node === null || Array.isArray(node)) return findings;
  if (!node["@type"]) findings.push({ rule: "no-type", at: path, detail: "missing @type" });
  if (!node["@context"] && !path.includes(".")) {
    findings.push({ rule: "no-context", at: path, detail: "top-level node missing @context" });
  }
  return findings;
}

/**
 * The rule this tool exists for: claims you have declared your site must not make.
 *
 * `mustNotClaim: ["forSale"]` fails on anything that turns the page into a purchasable
 * offer — a price, an Offer node, or an availability that means "you can order this".
 * A plain text property saying "not for sale" is deliberately allowed, because a machine
 * can read it and cannot convert it into a number.
 */
const CLAIMS = {
  forSale: {
    label: "claims the item is purchasable",
    keys: ["offers", "price", "priceCurrency", "priceSpecification", "lowPrice", "highPrice",
           "priceValidUntil", "acceptedPaymentMethod"],
    values: {
      availability: /PreOrder|InStock|BackOrder|OnlineOnly|LimitedAvailability|InStoreOnly/i,
    },
  },
  reviewed: {
    label: "claims ratings or reviews exist",
    keys: ["aggregateRating", "review", "reviewCount", "ratingValue"],
    values: {},
  },
  inStock: {
    label: "claims stock on hand",
    keys: ["inventoryLevel"],
    values: { availability: /InStock|InStoreOnly/i },
  },
  released: {
    label: "claims the item has shipped or released",
    keys: ["releaseDate", "datePublished", "productionDate"],
    values: {},
  },
  employs: {
    label: "claims employees or a team size",
    keys: ["numberOfEmployees", "employee", "employees"],
    values: {},
  },
  funded: {
    label: "claims funding",
    keys: ["funding", "funder", "investment"],
    values: {},
  },
};

function forbiddenClaims(node, path, options) {
  const forbidden = options.mustNotClaim || [];
  if (!forbidden.length) return [];
  const findings = [];
  const walk = (value, at) => {
    if (value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${at}[${index}]`));
      return;
    }
    for (const [key, inner] of Object.entries(value)) {
      const here = `${at}.${key}`;
      for (const name of forbidden) {
        const claim = CLAIMS[name];
        if (!claim) continue;
        if (claim.keys.includes(key)) {
          findings.push({
            rule: `claim:${name}`, at: here, detail: `${claim.label} — ${key}`,
          });
        }
        const pattern = claim.values[key];
        if (pattern && pattern.test(String(inner))) {
          findings.push({
            rule: `claim:${name}`, at: here, detail: `${claim.label} — ${key}=${inner}`,
          });
        }
      }
      walk(inner, here);
    }
  };
  walk(node, path);
  return findings;
}

/**
 * Text that must not appear in machine-readable fields.
 *
 * Wording bans are usually enforced on visible copy and forgotten in structured data, which
 * is where they count for more: it is the version a summariser quotes back as fact.
 */
function bannedText(node, path, options) {
  const patterns = options.bannedText || [];
  if (!patterns.length) return [];
  const findings = [];
  const walk = (value, at) => {
    if (typeof value === "string") {
      for (const raw of patterns) {
        if (new RegExp(raw, "i").test(value)) {
          findings.push({
            rule: "banned-text", at,
            detail: `matches /${raw}/i — "${value.slice(0, 60)}"`,
          });
        }
      }
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${at}[${index}]`));
    } else if (value && typeof value === "object") {
      for (const [key, inner] of Object.entries(value)) walk(inner, `${at}.${key}`);
    }
  };
  walk(node, path);
  return findings;
}

/** Fields that must be present on a given @type, for the types you care about. */
function requiredFields(node, path, options) {
  const required = options.require || {};
  if (typeof node !== "object" || node === null) return [];
  const kind = node["@type"];
  const fields = required[kind];
  if (!fields) return [];
  return fields
    .filter((field) => node[field] === undefined)
    .map((field) => ({ rule: "required", at: `${path}.${field}`, detail: `${kind} requires ${field}` }));
}

const RULES = [emptyValues, missingBasics, forbiddenClaims, bannedText, requiredFields];

// ---------------------------------------------------------------- fetching

async function get(url, userAgent) {
  const response = await fetch(url, { headers: { "User-Agent": userAgent }, redirect: "follow" });
  return { status: response.status, url: response.url, body: await response.text() };
}

function extractJsonLd(html) {
  const blocks = [];
  const pattern = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = pattern.exec(html)) !== null) blocks.push(match[1]);
  return blocks;
}

async function sitemapUrls(origin, userAgent, seen = new Set()) {
  const found = [];
  const queue = [`${origin}/sitemap.xml`];
  while (queue.length) {
    const url = queue.shift();
    if (seen.has(url)) continue;
    seen.add(url);
    let page;
    try {
      page = await get(url, userAgent);
    } catch {
      continue;
    }
    if (page.status !== 200) continue;
    // A sitemap index points at more sitemaps; follow those before collecting pages.
    const isIndex = /<sitemapindex/i.test(page.body);
    for (const loc of page.body.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) {
      if (isIndex) queue.push(loc[1]);
      else found.push(loc[1]);
    }
  }
  return found;
}

// ---------------------------------------------------------------- run

function parseArgs(argv) {
  const options = {
    userAgent: `schema-drift/${VERSION}`,
    mustNotClaim: [],
    bannedText: [],
    require: {},
    ignore: [],
    quiet: false,
  };
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--config") {
      options.configPath = argv[index += 1];
    } else if (arg === "--must-not-claim") {
      options.mustNotClaim.push(...argv[index += 1].split(","));
    } else if (arg === "--banned-text") {
      options.bannedText.push(argv[index += 1]);
    } else if (arg === "--ignore") {
      options.ignore.push(argv[index += 1]);
    } else if (arg === "--quiet") {
      options.quiet = true;
    } else if (arg === "--version") {
      console.log(VERSION);
      process.exit(0);
    } else if (arg === "--help" || arg === "-h") {
      console.log(HELP);
      process.exit(0);
    } else {
      positional.push(arg);
    }
  }
  return { options, positional };
}

const HELP = `schema-drift ${VERSION} — finds structured data that contradicts your own site

  schema-drift <origin>                      read the sitemap and check every page
  schema-drift <origin> /path /other         check specific paths
  schema-drift --config <file.json>          take everything from a config file

Options
  --must-not-claim <a,b>   claims the site must never make. Available:
                           ${Object.keys(CLAIMS).join(", ")}
  --banned-text <regex>    phrasing that must not appear in any machine-readable field
  --ignore <substring>     skip URLs containing this
  --quiet                  only print findings
  --version, --help

Exits 1 if anything is found, so it can gate a deploy.

Why this exists: https://vyldor.com/journal/we-told-google-the-belt-was-free
`;

async function main() {
  const { options, positional } = parseArgs(process.argv.slice(2));

  if (options.configPath) {
    const { readFileSync } = await import("node:fs");
    Object.assign(options, JSON.parse(readFileSync(options.configPath, "utf8")));
  }
  const origin = (options.origin || positional[0] || "").replace(/\/$/, "");
  if (!origin) {
    console.error(HELP);
    process.exit(2);
  }

  const paths = options.paths || positional.slice(1);
  let urls = paths.length
    ? paths.map((path) => (path.startsWith("http") ? path : `${origin}${path}`))
    : await sitemapUrls(origin, options.userAgent);
  urls = urls.filter((url) => !options.ignore.some((skip) => url.includes(skip)));

  if (!urls.length) {
    console.error(`no URLs found. Is ${origin}/sitemap.xml reachable?`);
    process.exit(2);
  }

  const findings = [];
  const types = new Map();
  let blocks = 0;

  for (const url of urls) {
    let page;
    try {
      page = await get(url, options.userAgent);
    } catch (error) {
      findings.push({ url, rule: "fetch", at: "-", detail: error.message });
      continue;
    }
    if (page.status !== 200) {
      findings.push({ url, rule: "fetch", at: "-", detail: `HTTP ${page.status}` });
      continue;
    }
    const raws = extractJsonLd(page.body);
    if (!raws.length && !options.allowMissing) {
      findings.push({ url, rule: "none", at: "-", detail: "no structured data on this page" });
    }
    for (const raw of raws) {
      blocks += 1;
      let data;
      try {
        data = JSON.parse(raw);
      } catch (error) {
        findings.push({ url, rule: "parse", at: "-", detail: error.message });
        continue;
      }
      const nodes = Array.isArray(data) ? data : [data];
      for (const node of nodes) {
        const kind = (node && node["@type"]) || "(no @type)";
        types.set(kind, (types.get(kind) || 0) + 1);
        for (const rule of RULES) {
          for (const finding of rule(node, String(kind), options)) {
            findings.push({ url, ...finding });
          }
        }
      }
    }
    if (!options.quiet) console.log(`  ${url}  ${raws.length} block(s)`);
  }

  if (!options.quiet) {
    console.log(`\n${urls.length} pages, ${blocks} JSON-LD blocks`);
    for (const [kind, count] of [...types].sort((a, b) => b[1] - a[1])) {
      console.log(`  ${String(count).padStart(3)}x ${kind}`);
    }
  }

  if (findings.length) {
    console.error(`\n${findings.length} finding(s):`);
    const byUrl = new Map();
    for (const finding of findings) {
      if (!byUrl.has(finding.url)) byUrl.set(finding.url, []);
      byUrl.get(finding.url).push(finding);
    }
    for (const [url, list] of byUrl) {
      console.error(`\n  ${url}`);
      for (const finding of list) {
        console.error(`    [${finding.rule}] ${finding.at} — ${finding.detail}`);
      }
    }
    process.exit(1);
  }
  console.log("\nno drift found");
}

/**
 * Run only when executed, so the rules stay importable from tests.
 *
 * The obvious `import.meta.url === "file://" + process.argv[1]` is wrong and fails silently,
 * which is the worst way to be wrong. npm and npx install a bin as a symlink, so argv[1] is
 * the link while import.meta.url is the real file: the comparison is false, main() never
 * runs, and the command exits 0 having printed nothing. Resolving the symlink first, and
 * building the URL with pathToFileURL rather than string concatenation, handles that and
 * Windows paths at the same time.
 */
function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main().catch((error) => {
    console.error(error.stack || error.message);
    process.exit(2);
  });
}

export { emptyValues, missingBasics, forbiddenClaims, bannedText, requiredFields, CLAIMS, extractJsonLd };
