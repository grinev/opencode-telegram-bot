import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "dotenv";
import { encodeValue } from "./install-config.mjs";

test("installer and runtime preserve dotenv punctuation without executing shell text", () => {
  for (const value of ["", "abc#secret", "  spaces  ", "$(false)", '{"queue":true}', "a'#\"b", "C:\\tmp\\file"]) {
    assert.equal(parse(`VALUE=${encodeValue(value)}`).VALUE, value);
  }
});

test("installer rejects multiline input", () => {
  assert.throws(() => encodeValue("first\nSECOND=untrusted"), /single dotenv line/);
});
