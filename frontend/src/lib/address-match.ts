/**
 * "Is this listing the address the user typed?"
 *
 * The same house is written differently by different sources: "4040 East Sixth
 * Street" / "4040 E 6th St", "Apt 3" / "#3", "Neopolitan" / "Neapolitan". The
 * old check compared whole strings with `includes`, which both missed those and
 * could match the wrong house ("40 E 6th St" is inside "4040 E 6th St").
 *
 * Here an address is broken into house number, direction, street name, street
 * type, unit and zip, and compared part by part. Pure — no I/O.
 */

const SUFFIXES: Record<string, string> = {
  street: "st", st: "st", str: "st",
  avenue: "ave", ave: "ave", av: "ave",
  drive: "dr", dr: "dr",
  boulevard: "blvd", blvd: "blvd",
  road: "rd", rd: "rd",
  lane: "ln", ln: "ln",
  court: "ct", ct: "ct",
  place: "pl", pl: "pl",
  circle: "cir", cir: "cir",
  terrace: "ter", ter: "ter", terr: "ter",
  parkway: "pkwy", pkwy: "pkwy", pky: "pkwy",
  highway: "hwy", hwy: "hwy",
  trail: "trl", trl: "trl",
  square: "sq", sq: "sq",
  way: "way", wy: "way",
  walk: "walk",
  loop: "loop",
  alley: "aly", aly: "aly",
  plaza: "plz", plz: "plz",
  point: "pt", pt: "pt",
  cove: "cv", cv: "cv",
  crossing: "xing", xing: "xing",
  heights: "hts", hts: "hts",
  ridge: "rdg", rdg: "rdg",
  run: "run",
  path: "path",
  row: "row",
};

const DIRECTIONS: Record<string, string> = {
  north: "n", n: "n", south: "s", s: "s", east: "e", e: "e", west: "w", w: "w",
  northeast: "ne", ne: "ne", northwest: "nw", nw: "nw", southeast: "se", se: "se", southwest: "sw", sw: "sw",
};

const WORDS: Record<string, string> = {
  first: "1st", second: "2nd", third: "3rd", fourth: "4th", fifth: "5th", sixth: "6th",
  seventh: "7th", eighth: "8th", ninth: "9th", tenth: "10th", eleventh: "11th", twelfth: "12th",
  saint: "st", mount: "mt", fort: "ft",
};

const UNIT_RE = /(?:\b(?:apt|apartment|unit|ste|suite|bldg|building|no)\b\.?\s*#?\s*|#\s*)([a-z0-9-]+)/i;

export interface AddressParts {
  number: string;
  /** Direction before or after the street name ("e" in "4040 E 6th St"), if any. */
  direction: string | null;
  /** The street name itself, without direction or street type ("6th", "the colonnade"). */
  name: string;
  /** Street type ("st", "ave"), if any. */
  suffix: string | null;
  unit: string | null;
  zip: string | null;
}

export function parseAddress(raw: string): AddressParts | null {
  if (!raw) return null;
  const s = raw.toLowerCase().replace(/,?\s*(usa|united states)\s*$/i, "").trim();
  const zip = s.match(/\b(\d{5})(?:-\d{4})?\s*$/)?.[1] ?? null;

  // The street line is everything before the first comma. A second segment that
  // is only a unit ("680 Grand Ave, Apt 103, Long Beach") belongs to it.
  const segments = s.split(",").map((x) => x.trim()).filter(Boolean);
  let line = segments[0] ?? "";
  const hasCommas = segments.length > 1;
  if (segments[1] && UNIT_RE.test(segments[1]) && segments[1].replace(UNIT_RE, "").trim() === "") {
    line = `${line} ${segments[1]}`;
  }

  let unit: string | null = null;
  const um = line.match(UNIT_RE);
  if (um) {
    unit = um[1].replace(/^0+(?=.)/, "");
    line = line.replace(UNIT_RE, " ");
  }

  let tokens = line.replace(/[.']/g, "").replace(/[^a-z0-9/-]+/g, " ").trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 2 || !/\d/.test(tokens[0])) return null;
  const number = tokens[0];
  tokens = tokens.slice(1).map((t) => WORDS[t] ?? t);

  // Typed without commas ("4040 E 6th St Long Beach CA 90814"): the street ends
  // at the last street-type word; what follows is city / state / zip.
  if (!hasCommas) {
    let end = -1;
    for (let i = tokens.length - 1; i >= 1; i--) {
      if (SUFFIXES[tokens[i]]) { end = i; break; }
    }
    if (end >= 0) {
      const after = tokens[end + 1];
      tokens = tokens.slice(0, end + 1 + (after && DIRECTIONS[after] && after.length <= 2 ? 1 : 0));
    } else {
      // No street type to anchor on: drop a trailing zip and state.
      if (/^\d{5}$/.test(tokens[tokens.length - 1] ?? "")) tokens = tokens.slice(0, -1);
      if (/^[a-z]{2}$/.test(tokens[tokens.length - 1] ?? "") && tokens.length > 2) tokens = tokens.slice(0, -1);
    }
  }

  let direction: string | null = null;
  let suffix: string | null = null;
  if (tokens.length > 1 && DIRECTIONS[tokens[tokens.length - 1]]) {
    direction = DIRECTIONS[tokens[tokens.length - 1]];
    tokens = tokens.slice(0, -1);
  }
  if (tokens.length > 1 && SUFFIXES[tokens[tokens.length - 1]]) {
    suffix = SUFFIXES[tokens[tokens.length - 1]];
    tokens = tokens.slice(0, -1);
  }
  if (tokens.length > 1 && DIRECTIONS[tokens[0]]) {
    direction = direction ?? DIRECTIONS[tokens[0]];
    tokens = tokens.slice(1);
  }
  if (tokens.length === 0) return null;
  return { number, direction, name: tokens.join(" "), suffix, unit, zip };
}

function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let last = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, last + (a[i - 1] === b[j - 1] ? 0 : 1));
      last = tmp;
    }
  }
  return prev[b.length];
}

/** Street names that differ only by a small misspelling. Never for numbered streets (115th vs 116th). */
function nearlySameName(a: string, b: string): boolean {
  if (/\d/.test(a) || /\d/.test(b)) return false;
  const len = Math.min(a.length, b.length);
  const allowed = len >= 9 ? 2 : len >= 5 ? 1 : 0;
  return allowed > 0 && editDistance(a, b) <= allowed;
}

export type MatchKind = "exact" | "close" | null;

/** Whether two written addresses are the same property. */
export function compareAddresses(a: string, b: string): MatchKind {
  const x = parseAddress(a);
  const y = parseAddress(b);
  if (!x || !y) return null;
  if (x.number !== y.number) return null;
  if ((x.unit ?? "") !== (y.unit ?? "")) return null;
  if (x.zip && y.zip && x.zip !== y.zip) return null;
  if (x.direction && y.direction && x.direction !== y.direction) return null;
  if (x.suffix && y.suffix && x.suffix !== y.suffix) return null;
  if (x.name === y.name) return "exact";
  // "The Colonnade" / "Colonnade"
  if (x.name.replace(/^the /, "") === y.name.replace(/^the /, "")) return "exact";
  return nearlySameName(x.name, y.name) ? "close" : null;
}

/**
 * The listing that is the searched address: an exact part-by-part match first,
 * a small-misspelling match only if nothing matches exactly. When several
 * records match (the same house listed more than once), the most recently
 * listed one wins.
 */
export function findAddressMatch<T extends { formattedAddress?: string; listedDate?: string | null }>(
  query: string,
  listings: T[],
): T | null {
  const newest = (xs: T[]) =>
    xs.slice().sort((p, q) => String(q.listedDate ?? "").localeCompare(String(p.listedDate ?? "")))[0] ?? null;
  const scored = listings.map((l) => ({ l, kind: compareAddresses(query, l.formattedAddress ?? "") }));
  return newest(scored.filter((s) => s.kind === "exact").map((s) => s.l))
    ?? newest(scored.filter((s) => s.kind === "close").map((s) => s.l));
}
