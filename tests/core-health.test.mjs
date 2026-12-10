import assert from "node:assert/strict";
import test from "node:test";
import { getHealth } from "../dist/core/src/health.mjs";

test("Der Core meldet seinen Dienstnamen und Status", () => {
  assert.deepStrictEqual(getHealth(), { service: "core", status: "ok" });
});
