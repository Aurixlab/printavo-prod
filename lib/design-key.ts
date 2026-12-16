// Same Day orders: each uploaded design needs its own Printavo line.
//
// The customizer puts the artwork of an item in these line item properties. Items
// of one product and colour may carry different artwork, so the files are part of
// the grouping key: same files (several sizes added together) share a line,
// different files do not. Items without these properties (regular and webstore
// orders) get "", so they group exactly as before.

const DESIGN_PROPERTIES = [
    "_design_front",
    "_design_back",
    "_original_front",
    "_original_back",
    "_text_art_front",
    "_text_art_back"
];

export function designKey(item: any): string {
    const props = Array.isArray(item?.properties) ? item.properties : [];
    const files = DESIGN_PROPERTIES.map(name =>
        String(props.find((p: any) => p?.name === name)?.value ?? "").trim()
    );
    return files.some(Boolean) ? files.join("|") : "";
}
