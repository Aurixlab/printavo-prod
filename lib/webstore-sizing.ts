// Colour and Printavo size field for one ON-DEMAND webstore order line
// (app/api/webhooks/shopify/order-created). Pure, no network, so it can be
// tested on its own:
//   node lib/webstore-sizing.test.mjs
//
// The size labels and their Printavo fields are NOT defined here: they come
// from lib/webstore-routing (WEBSTORE_SIZES, printavoSizeField), the same
// mapping the bulk close batch uses, passed in as deps so adult and youth
// sizes go to the same fields on both paths.
//
// Rules, per line item (variant values in Shopify option order, e.g.
// "Black / Youth M", "Black / M / Text Only", "Charcoal"):
//   - a Customization value (lib/webstore-customization) is skipped
//   - a known size ("M", "2XL", "Youth XS"...) is the size
//   - "One Size" / "OS" / "OSFA" means one size
//   - the FIRST other value is the colour (the Color option comes first on
//     webstore products); a further unknown value is reported as an
//     unmapped size, never taken as the colour
//   - no size at all (caps, toques: only a Color option) -> one-size field
//
// ONE_SIZE_FIELD is Printavo's "Other" size column (size_other), which is what
// Merch Express already uses for caps and beanies in Printavo.

export const ONE_SIZE_FIELD = "size_other";

const ONE_SIZE_LABELS = ["ONE SIZE", "ONESIZE", "ONE SIZE FITS ALL", "OS", "OSFA"];

export type SizingDeps = {
    sizes: string[];                                     // WEBSTORE_SIZES (upper case)
    printavoSizeField: (size: unknown) => string | null; // lib/webstore-routing
    isCustomizationValue: (value: unknown) => boolean;   // lib/webstore-customization
};

export type LineSizing = {
    color: string;            // upper case, "Unknown" when the variant has none
    size: string;             // upper case size label, "ONE SIZE" when the product has no size
    field: string | null;     // Printavo size field to add the quantity to; null = unmapped
};

/** The parts of a Shopify order line item this file reads. */
export type VariantLine = {
    variant_options?: unknown[] | null;
    variant_title?: string | null;
};

/** The variant's option values, upper case, in Shopify option order. */
export function variantValues(item: VariantLine | null | undefined): string[] {
    const options = item?.variant_options;
    const raw: string[] = Array.isArray(options) && options.length
        ? options.map(v => String(v ?? ""))
        : String(item?.variant_title ?? "").split("/");
    return raw
        .map(v => v.trim().toUpperCase())
        .filter(v => v && v !== "DEFAULT TITLE");
}

export function onDemandLineSizing(item: VariantLine | null | undefined, deps: SizingDeps): LineSizing {
    let color: string | null = null;
    let size: string | null = null;
    const unknown: string[] = [];

    for (const v of variantValues(item)) {
        if (deps.isCustomizationValue(v)) continue;
        if (deps.sizes.includes(v)) size = v;
        else if (ONE_SIZE_LABELS.includes(v)) size = "ONE SIZE";
        else if (color === null) color = v;
        else unknown.push(v);
    }

    if (size === null && unknown.length) {
        // A size this code does not know (e.g. "2T"): report it, do not guess
        return { color: color ?? "Unknown", size: unknown.join(" / "), field: null };
    }
    if (size === null || size === "ONE SIZE") {
        return { color: color ?? "Unknown", size: "ONE SIZE", field: ONE_SIZE_FIELD };
    }
    return { color: color ?? "Unknown", size, field: deps.printavoSizeField(size) };
}
