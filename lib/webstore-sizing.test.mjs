// Run: node lib/webstore-sizing.test.mjs   (Node 22.6+ loads the .ts module directly)
import test from "node:test";
import assert from "node:assert/strict";
import { onDemandLineSizing, variantValues, ONE_SIZE_FIELD } from "./webstore-sizing.ts";
import { WEBSTORE_SIZES, printavoSizeField } from "./webstore-routing.ts";
import { isCustomizationValue } from "./webstore-customization.ts";

const deps = { sizes: WEBSTORE_SIZES, printavoSizeField, isCustomizationValue };
const line = (variant_title, extra = {}) => ({ title: "Jennie Elliott Jaguars Tee", quantity: 1, variant_title, ...extra });
const sizing = (variant_title, extra) => onDemandLineSizing(line(variant_title, extra), deps);

test("adult sizes: same Printavo fields as before", () => {
    assert.deepEqual(sizing("Black / XS"), { color: "BLACK", size: "XS", field: "size_xs" });
    assert.deepEqual(sizing("Black / M"), { color: "BLACK", size: "M", field: "size_m" });
    assert.deepEqual(sizing("White / 2XL"), { color: "WHITE", size: "2XL", field: "size_2xl" });
    assert.deepEqual(sizing("White / XXL"), { color: "WHITE", size: "XXL", field: "size_2xl" });
    assert.deepEqual(sizing("Charcoal / 6XL"), { color: "CHARCOAL", size: "6XL", field: "size_6xl" });
});

test("youth sizes: the bulk batch's youth fields", () => {
    const expected = { "Youth XS": "size_yxs", "Youth S": "size_ys", "Youth M": "size_ym", "Youth L": "size_yl", "Youth XL": "size_yxl" };
    for (const [label, field] of Object.entries(expected)) {
        const s = sizing(`Black / ${label}`);
        assert.equal(s.color, "BLACK", label);
        assert.equal(s.field, field, label);
        // identical to the bulk path's mapping
        assert.equal(s.field, printavoSizeField(label), label);
    }
});

test("no Size option (caps, toques): one-size field, colour still read", () => {
    assert.equal(ONE_SIZE_FIELD, "size_other");
    assert.deepEqual(sizing("Black"), { color: "BLACK", size: "ONE SIZE", field: "size_other" });
    assert.deepEqual(sizing("Charcoal"), { color: "CHARCOAL", size: "ONE SIZE", field: "size_other" });
    // product with no options at all
    assert.deepEqual(sizing(null), { color: "Unknown", size: "ONE SIZE", field: "size_other" });
    assert.deepEqual(sizing("Default Title"), { color: "Unknown", size: "ONE SIZE", field: "size_other" });
});

test("explicit one-size labels", () => {
    for (const v of ["Black / One Size", "Black / OS", "Black / OSFA"]) {
        assert.deepEqual(sizing(v), { color: "BLACK", size: "ONE SIZE", field: "size_other" }, v);
    }
});

test("size first, or with a Customization option, still finds colour and size", () => {
    assert.deepEqual(sizing("Youth M / White"), { color: "WHITE", size: "YOUTH M", field: "size_ym" });
    assert.deepEqual(sizing("Black / L / Text + Number"), { color: "BLACK", size: "L", field: "size_l" });
    assert.deepEqual(sizing("Black / None"), { color: "BLACK", size: "ONE SIZE", field: "size_other" });
});

test("an unknown size is reported (field null), never taken as the colour", () => {
    assert.deepEqual(sizing("Black / 2T"), { color: "BLACK", size: "2T", field: null });
});

test("variant_options take priority over variant_title", () => {
    assert.deepEqual(variantValues({ variant_options: ["Black", "Youth S"], variant_title: "x / y" }), ["BLACK", "YOUTH S"]);
    assert.deepEqual(onDemandLineSizing({ variant_options: ["White"], variant_title: "x / M" }, deps), { color: "WHITE", size: "ONE SIZE", field: "size_other" });
});
