// Run: node lib/design-key.test.mjs   (Node 22.6+ loads the .ts module directly)
import test from "node:test";
import assert from "node:assert/strict";
import { designKey } from "./design-key.ts";

const item = (front, size = "XL") => ({
    variant_title: `Sand / ${size} / Front Design Only`,
    properties: [
        { name: "_same_day_order", value: "Yes" },
        { name: "_design_front", value: `https://x/mockup-${front}.png` },
        { name: "_original_front", value: `https://x/art-${front}.png` },
        { name: "_original_back", value: "" }
    ]
});

test("different designs on the same product, colour and size do not share a key", () => {
    assert.notEqual(designKey(item("a")), designKey(item("b")));
});

test("several sizes of one design share a key", () => {
    assert.equal(designKey(item("a", "S")), designKey(item("a", "XL")));
});

test("front and back art are not interchangeable", () => {
    const side = name => ({ properties: [{ name, value: "https://x/art.png" }] });
    assert.notEqual(designKey(side("_original_front")), designKey(side("_original_back")));
});

test("items without artwork keep the old grouping", () => {
    assert.equal(designKey({}), "");
    assert.equal(designKey({ properties: [{ name: "Pickup", value: "Ready" }, { name: "_original_front", value: "" }] }), "");
});
