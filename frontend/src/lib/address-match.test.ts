import { test } from "node:test";
import assert from "node:assert/strict";
import { compareAddresses, findAddressMatch, parseAddress } from "./address-match.ts";

test("same house written differently matches", () => {
  assert.equal(compareAddresses("4040 East Sixth Street, Long Beach, CA 90814, USA", "4040 E 6th St, Long Beach, CA 90814"), "exact");
  assert.equal(compareAddresses("4040 6th St, Long Beach, CA", "4040 E 6th St, Long Beach, CA 90814"), "exact");
  assert.equal(compareAddresses("56 Colonnade, Long Beach, CA 90803", "56 The Colonnade, Long Beach, CA 90803"), "exact");
  assert.equal(compareAddresses("680 Grand Avenue #103, Long Beach, CA", "680 Grand Ave, Apt 103, Long Beach, CA 90814"), "exact");
  assert.equal(compareAddresses("4040 E 6th St Long Beach CA 90814", "4040 E 6th St, Long Beach, CA 90814"), "exact");
  assert.equal(compareAddresses("12 Saint Joseph Ave, Long Beach, CA", "12 St Joseph Ave, Long Beach, CA 90803"), "exact");
});

test("a small misspelling is a close match", () => {
  assert.equal(compareAddresses("40 E Neopolitan Ln, Long Beach, CA", "40 E Neapolitan Ln, Long Beach, CA 90803"), "close");
});

test("different houses do not match", () => {
  // the old substring check matched this one
  assert.equal(compareAddresses("4040 E 6th St, Long Beach, CA", "40 E 6th St, Long Beach, CA 90814"), null);
  assert.equal(compareAddresses("4040 E 6th St, Long Beach, CA", "3938 E 5th St, Long Beach, CA 90814"), null);
  assert.equal(compareAddresses("4040 E 6th St, Long Beach, CA", "4040 E 7th St, Long Beach, CA 90814"), null);
  assert.equal(compareAddresses("4040 E 6th St, Long Beach, CA", "4040 W 6th St, Long Beach, CA 90814"), null);
  assert.equal(compareAddresses("4040 E 6th St, Long Beach, CA", "4040 E 6th Ave, Long Beach, CA 90814"), null);
  assert.equal(compareAddresses("210 115th St, Los Angeles, CA", "210 116th St, Los Angeles, CA"), null);
  assert.equal(compareAddresses("680 Grand Ave, Long Beach, CA", "680 Grand Ave, Apt 103, Long Beach, CA 90814"), null);
  assert.equal(compareAddresses("680 Grand Ave Apt 104, Long Beach, CA", "680 Grand Ave, Apt 103, Long Beach, CA 90814"), null);
  assert.equal(compareAddresses("56 The Colonnade, Long Beach, CA 90803", "56 The Colonnade, Long Beach, CA 90814"), null);
  assert.equal(compareAddresses("Long Beach, CA", "56 The Colonnade, Long Beach, CA 90803"), null);
});

test("a five-digit house number is not taken for a zip", () => {
  assert.equal(parseAddress("15000 Ventura Blvd, Sherman Oaks, CA 91403")?.number, "15000");
  assert.equal(parseAddress("15000 Ventura Blvd, Sherman Oaks, CA 91403")?.zip, "91403");
});

test("findAddressMatch picks the searched house, newest listing first", () => {
  const listings = [
    { formattedAddress: "3938 E 5th St, Long Beach, CA 90814", listedDate: "2026-10-23", price: 1200000 },
    { formattedAddress: "4040 E 6th St, Long Beach, CA 90814", listedDate: "2025-01-10", price: 1400000 },
    { formattedAddress: "4040 E 6th St, Long Beach, CA 90814", listedDate: "2026-09-23", price: 1599000 },
  ];
  assert.equal(findAddressMatch("4040 E 6th St, Long Beach, CA 90814, USA", listings)?.price, 1599000);
  assert.equal(findAddressMatch("4041 E 6th St, Long Beach, CA 90814", listings), null);
});
