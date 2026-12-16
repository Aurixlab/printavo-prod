

import fetch from "node-fetch";
import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import {
    CollectionInfo,
    isWebstoreTemplate,
    parseWebstoreType,
    pickCollection,
    printavoSizeField,
    routeOrder,
    WEBSTORE_SIZES
} from "@/lib/webstore-routing";
import { onDemandLineSizing } from "@/lib/webstore-sizing";
import { applyExtras, newEnrichCache, webstoreLineExtras } from "@/lib/webstore-enrich";
import { verifyShopifyHmac } from "@/lib/request-auth";
import { onDemandDueDate, parseClosedDays } from "@/lib/webstore-due-date";
import {
    customizationColumns,
    customizationKey,
    customizationLabel,
    isCustomizationValue,
    lineCustomization
} from "@/lib/webstore-customization";
import { designKey } from "@/lib/design-key";

// ----------------------------------
// SUPABASE
// ----------------------------------

const supabase = createClient(
    process.env.SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
);

// ----------------------------------
// VARIANT PARSER
// ----------------------------------

function extractVariant(item: any) {

    const sizes = WEBSTORE_SIZES;

    let size = "UNKNOWN";
    let color = "N/A";

    if (item.variant_options?.length) {

        for (const opt of item.variant_options) {

            const val = opt.toUpperCase().trim();

            // A personalized product's "Customization" value is neither (lib/webstore-customization)
            if (isCustomizationValue(val)) continue;

            if (sizes.includes(val)) {
                console.log(`Identified size: ${val} from variant options`);
                size = val;
            } else {
                console.log(`Identified color: ${val} from variant options`);
                color = val;
            }

        }

    } else {

        const parts = (item.variant_title || "")
            .split("/")
            .map((p: string) => p.trim().toUpperCase());

        for (const p of parts) {

            if (isCustomizationValue(p)) continue;
            if (sizes.includes(p)) size = p;
            else if (!p.includes("DESIGN")) color = p;

        }

    }

    return { size, color };

}

// ----------------------------------
// SAME DAY PICKUP PRINTAVO MAPPING
// ----------------------------------

const SAME_DAY_PRODUCT_STYLE_NUMBERS: Record<string, string> = {
    "PULLOVER HOODIE": "ATCF2500",
    "COTTON T-SHIRT": "ATC1000"
};

const DIGITAL_INK_TRANSFER_CATEGORY = "Digital Ink Transfer";
const SAME_DAY_NICKNAME = "SD**";

function getSameDayStyleNumber(item: any) {

    const productTitle = (item.title || "").trim().toUpperCase();

    return SAME_DAY_PRODUCT_STYLE_NUMBERS[productTitle] || null;

}

async function getPrintavoCategoryId(token: string) {

    const categoryRes = await fetch("https://www.printavo.com/api/v2", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            email: "aurixlab@gmail.com",
            token
        },
        body: JSON.stringify({
            query: `
                query {
                    account {
                        categories(first: 100) {
                            nodes {
                                id
                                name
                            }
                        }
                    }
                }
            `
        })
    });

    if (!categoryRes.ok) {
        throw new Error(`Unable to retrieve Printavo categories (${categoryRes.status})`);
    }

    const categoryData: any = await categoryRes.json();

    if (categoryData.errors?.length) {
        throw new Error(`Unable to retrieve Printavo categories: ${categoryData.errors[0].message}`);
    }

    const category = categoryData.data?.account?.categories?.nodes?.find(
        (item: any) => item.name?.trim().toLowerCase() === DIGITAL_INK_TRANSFER_CATEGORY.toLowerCase()
    );

    if (!category?.id) {
        throw new Error(`Printavo category \"${DIGITAL_INK_TRANSFER_CATEGORY}\" was not found`);
    }

    return category.id;

}

// ----------------------------------
// WEBHOOK
// ----------------------------------

export async function POST(req: NextRequest) {

    const rawBody = await req.text();

    const hmacHeader = req.headers.get("x-shopify-hmac-sha256") || "";

    if (!verifyShopifyHmac(rawBody, hmacHeader, process.env.SHOPIFY_WEBHOOK_SECRET)) {

        console.error("Invalid webhook signature");

        return new NextResponse("Unauthorized", { status: 401 });

    }

    const order = JSON.parse(rawBody);

    console.log("Shopify order received:", order);

    try {

        // After INSERT ORDER ITEMS, replace the collection block with this:

        const productId = order.line_items[0]?.product_id;

        console.log("=== COLLECTION DEBUG START ===");
        console.log("Product ID:", productId);
        console.log("SHOPIFY_SHOP_DOMAIN:", process.env.SHOPIFY_SHOP_DOMAIN);
        console.log("SHOPIFY_ADMIN_TOKEN exists:", !!process.env.SHOPIFY_ADMIN_TOKEN);

        // ----------------------------------
        // STEP 1: GET COLLECTION ID
        // ----------------------------------

        const collectUrl = `https://${process.env.SHOPIFY_SHOP_DOMAIN}/admin/api/2024-01/collects.json?product_id=${productId}`;
        console.log("Fetching collects URL:", collectUrl);

        const collectRes = await fetch(collectUrl, {
            headers: { "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN! }
        });

        console.log("Collects response status:", collectRes.status);
        const collectData: any = await collectRes.json();
        console.log("Collects raw response:", JSON.stringify(collectData, null, 2));

        const collectionIds: number[] = (collectData.collects || []).map((c: any) => c.collection_id);
        console.log("Collection IDs for product:", collectionIds);

        if (!collectionIds.length) {
            console.warn("⚠️ No collection ID found for product:", productId);
            console.warn("This means the product is either:");
            console.warn("  1. Not in any collection");
            console.warn("  2. Only in a smart collection (collects API won't return it)");
        }

        // ----------------------------------
        // STEP 2: READ EACH COLLECTION'S TEMPLATE
        // A product can be in several collections; the webstore one decides
        // the route, so stop as soon as it is found (see lib/webstore-routing).
        // ----------------------------------

        let templateSuffix: string | null = null;
        let storeStatus: string | null = null;
        let storeName: string | null = null;
        let webstoreType: string | null = null;

        const collections: CollectionInfo[] = [];

        for (const id of collectionIds) {

            const customRes = await fetch(
                `https://${process.env.SHOPIFY_SHOP_DOMAIN}/admin/api/2024-01/custom_collections/${id}.json`,
                { headers: { "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN! } }
            );
            const customData: any = customRes.ok ? await customRes.json() : {};
            let suffix: string | null = customData.custom_collection?.template_suffix ?? null;

            // STEP 3: FALLBACK TO SMART COLLECTION
            if (!customData.custom_collection) {
                const smartRes = await fetch(
                    `https://${process.env.SHOPIFY_SHOP_DOMAIN}/admin/api/2024-01/smart_collections/${id}.json`,
                    { headers: { "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN! } }
                );
                const smartData: any = smartRes.ok ? await smartRes.json() : {};
                suffix = smartData.smart_collection?.template_suffix ?? null;
            }

            console.log(`Collection ${id} template suffix:`, suffix);
            collections.push({ id, templateSuffix: suffix });
            if (isWebstoreTemplate(suffix)) break;
        }

        const chosenCollection = pickCollection(collections);
        const collectionId = chosenCollection?.id;
        templateSuffix = chosenCollection?.templateSuffix ?? null;
        console.log("Resolved collection ID:", collectionId);

        if (collectionId) {

            const metaUrl = `https://${process.env.SHOPIFY_SHOP_DOMAIN}/admin/api/2024-01/collections/${collectionId}/metafields.json`;

            // ----------------------------------
            // STEP 4: GET METAFIELDS
            // ----------------------------------

            console.log("Fetching metafields:", metaUrl);

            const metaRes = await fetch(metaUrl, {
                headers: { "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_TOKEN! }
            });

            console.log("Metafields response status:", metaRes.status);
            const metaData: any = await metaRes.json();
            console.log("Metafields raw response:", JSON.stringify(metaData, null, 2));

            storeStatus = metaData.metafields?.find(
                (m: any) => m.namespace === "custom" && m.key === "store_status"
            )?.value ?? null;

            storeName = metaData.metafields?.find(
                (m: any) => m.namespace === "custom" && m.key === "store_name"
            )?.value ?? null;

            webstoreType = metaData.metafields?.find(
                (m: any) => m.namespace === "custom" && m.key === "webstore_type"
            )?.value ?? null;

        }

        const route = routeOrder(templateSuffix, webstoreType);

        console.log("=== COLLECTION DEBUG RESULT ===");
        console.log("Template suffix:", templateSuffix);
        console.log("Store name:", storeName);
        console.log("Webstore type:", isWebstoreTemplate(templateSuffix) ? parseWebstoreType(webstoreType) : "n/a (not a webstore)");
        console.log("Route:", route);
        console.log("=== COLLECTION DEBUG END ===");

        // ----------------------------------
        // ROUTE BASED ON storeName
        // ----------------------------------


        // ----------------------------------
        // BASIC ORDER INFO
        // ----------------------------------

        const billing = order.billing_address || {};

        const customerName =
            `${order.customer?.first_name || ""} ${order.customer?.last_name || ""}`.trim();

        const vendorHandle = order.line_items[0]?.vendor
            ?.toLowerCase()
            .replace(/\s+/g, "-");

        // Bulk webstore: save for the batch sent when the store closes.
        // On-demand webstores fall through to the instant Printavo order below.
        if (route === "webstore_batch") {
            // ----------------------------------
            // INSERT Store
            // ----------------------------------
            // Check if there's already an active store
            const { data: existingStore, error: selectError } = await supabase
                .from("stores")
                .select("*")
                .eq("is_active", true)
                .limit(1);

            if (selectError) {
                console.error("Error checking existing stores:", selectError);
            } else if (!existingStore || existingStore.length === 0) {
                // No active store found, insert a new one
                const { data: newStore, error: insertError } = await supabase
                    .from("stores")
                    .insert({
                        name: storeName,
                        is_active: true,
                        created_at: new Date().toISOString()
                    });

                if (insertError) {
                    console.error("Error inserting store:", insertError);
                } else {
                    console.log("Store created:", newStore);
                }
            } else {
                console.log("An active store already exists. Skipping insert.");
            }


            const { data: newOrder, error: orderError } = await supabase
                .from("orders")
                .upsert(
                    {
                        shopify_order_id: order.id,
                        order_number: order.order_number,
                        customer_name: customerName,
                        email: order.email,
                        phone: billing.phone || null,
                        city: billing.city,
                        country: billing.country,
                        zip: billing.zip,
                        price_paid: order.total_price,
                        store_name: storeName,
                        ordered_at: new Date().toISOString()
                    },
                    { onConflict: "shopify_order_id" }
                )
                .select()
                .single();

            if (orderError) {

                console.error("Order insert failed:", orderError);

                return new NextResponse("DB Error", { status: 500 });

            }

            const orderId = newOrder.id;

            // ----------------------------------
            // INSERT ORDER ITEMS
            // ----------------------------------

            for (const item of order.line_items) {

                const { size, color } = extractVariant(item);
                // Personalized lines also save what to print; plain lines keep the old row shape
                const customization = lineCustomization(item);

                const { error: itemError } = await supabase
                    .from("order_items")
                    .upsert(
                        {
                            shopify_line_item_id: item.id,
                            order_id: orderId,
                            product_id: item.product_id,
                            product_name: item.title,
                            color,
                            size,
                            quantity: item.quantity,
                            price: item.price,
                            ...customizationColumns(customization)
                        },
                        { onConflict: "shopify_line_item_id" }
                    );

                if (itemError) {

                    console.error("Item insert failed:", itemError);

                }

            }
            console.log("Webstore order stored in DB only");

            return NextResponse.json({ stored: true });
        }



        const isOnDemandWebstore = isWebstoreTemplate(templateSuffix);

        console.log(isOnDemandWebstore
            ? `On-demand webstore order (${storeName}) → sending to Printavo`
            : "Budget promotion order detected → sending to Printavo");

        // ----------------------------------
        // LOGIN TO PRINTAVO
        // ----------------------------------

        const loginRes = await fetch(
            "https://www.printavo.com/api/v1/sessions",
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    email: "aurixlab@gmail.com",
                    password: process.env.PRINTAVO_PASSWORD
                })
            }
        );

        const loginData: any = await loginRes.json();

        const token = loginData.token;
        const myUserId = loginData.id;

        if (!token || !myUserId) {
            throw new Error("Printavo login did not return a token and user ID");
        }

        // ----------------------------------
        // FIND CUSTOMER
        // ----------------------------------

        const shopifyEmail = (order.email || "").toLowerCase().trim();

        const searchRes = await fetch(
            `https://www.printavo.com/api/v1/customers?email=aurixlab@gmail.com&token=${token}&query=${encodeURIComponent(shopifyEmail)}`
        );

        const searchData: any = await searchRes.json();

        let customerId = searchData.data?.find(
            (c: any) => c.email?.toLowerCase() === shopifyEmail
        )?.id;
        // On-demand webstore orders are shipped, so Printavo must get the
        // ship-to address. Every other order keeps billing first, as before.
        const addressSource = isOnDemandWebstore
            ? (order.shipping_address || order.billing_address)
            : (order.billing_address || order.shipping_address)
        if (!customerId) {

            const custRes = await fetch(
                `https://www.printavo.com/api/v1/customers?email=aurixlab@gmail.com&token=${token}`,
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        user_id: myUserId,
                        first_name: order.customer?.first_name || "Shopify",
                        last_name: order.customer?.last_name || "Customer",
                        customer_email: shopifyEmail,
                        phone: order.billing_address?.phone || "Unknown",
                        billing_address_attributes: {
                            address1: addressSource?.address1 || "",
                            city: addressSource?.city || "",
                            state: addressSource?.province || "",
                            zip: addressSource?.zip || "",
                            country: addressSource?.country_code || "CA",
                        }
                    })
                }
            );

            const newCust: any = await custRes.json();

            console.log("Printavo customer create response:", newCust);

            customerId = newCust?.id;
            console.log("Created new Printavo customer with ID:", customerId);
        }
        console.log("Found Printavo customer with ID:", customerId);
        // ----------------------------------
        // DELIVERY DATE
        // ----------------------------------

        const calgaryNow = new Date(
            new Date().toLocaleString("en-US", { timeZone: "America/Denver" })
        );

        const currentHour = calgaryNow.getHours();
        const day = calgaryNow.getDay(); // 0=Sun 1=Mon ... 6=Sat

        let deliveryDate = new Date(calgaryNow);

        // --- WEEKEND RULE ---
        if (day === 6) {
            // Saturday → Monday
            deliveryDate.setDate(deliveryDate.getDate() + 2);
        }
        else if (day === 0) {
            // Sunday → Monday
            deliveryDate.setDate(deliveryDate.getDate() + 1);
        }
        else {
            // Weekday rule
            if (currentHour >= 11) {
                deliveryDate.setDate(deliveryDate.getDate() + 1);
            }

            // If next day lands on weekend → push to Monday
            const nextDay = deliveryDate.getDay();
            if (nextDay === 6) deliveryDate.setDate(deliveryDate.getDate() + 2);
            if (nextDay === 0) deliveryDate.setDate(deliveryDate.getDate() + 1);
        }

        // Regular and Same Day orders use the rule above. On-demand webstore
        // orders are due 1 day after ordering (lib/webstore-due-date).
        const formattedDueDate = isOnDemandWebstore
            ? onDemandDueDate(new Date(), parseClosedDays(process.env.CLOSED_DAYS)).formatted
            : deliveryDate.toLocaleDateString("en-US");
        // ----------------------------------
        // GROUP ITEMS FOR PRINTAVO
        // ----------------------------------

        const groupedItems: Record<string, any> = {};
        // Shopify product/variant behind each line item group, for the
        // webstore artwork lookup below
        const groupSource: Record<string, { productId: any; variantId: any }> = {};
        const sameDayStyleNumbers = order.line_items
            .map((item: any) => getSameDayStyleNumber(item))
            .filter(Boolean);
        const isSameDayOrder = sameDayStyleNumbers.length > 0;
        const digitalInkTransferCategoryId = isSameDayOrder
            ? await getPrintavoCategoryId(token)
            : null;

        // On-demand webstore sizes the customer picked that Printavo has no
        // field for; listed in the order notes so they are added by hand.
        const unmappedSizes: string[] = [];

        order.line_items.forEach((item: any) => {

            let color: string;
            let sizeField: string | null;

            if (isOnDemandWebstore) {
                // Adult + youth sizes via the same mapping as the bulk batch;
                // products with no Size option (caps, toques) go in as one size
                // (lib/webstore-sizing).
                const sizing = onDemandLineSizing(item, {
                    sizes: WEBSTORE_SIZES,
                    printavoSizeField,
                    isCustomizationValue
                });
                color = sizing.color;
                sizeField = sizing.field;
                if (!sizeField) {
                    unmappedSizes.push(`${item.title} / ${color}: ${sizing.size} x${item.quantity}`);
                    console.warn(`On-demand: size "${sizing.size}" has no Printavo field (${item.title})`);
                }
            } else {
                // Regular and Same Day orders: "Color / Size", as before
                const variant = (item.variant_title || "").toUpperCase();
                const parts = variant.split("/").map((p: string) => p.trim());
                color = parts[0] || "Unknown";
                sizeField = printavoSizeField(parts[1] || "");
            }

            const qty = Number(item.quantity);

            // Personalized items get their own line with what to print on them
            // (lib/webstore-customization); plain items group exactly as before.
            const customization = lineCustomization(item);
            const customKey = customizationKey(customization);
            // Different artwork must not share a line, or only the first
            // item's files reach Printavo (lib/design-key)
            const design = designKey(item);
            const groupKey = [item.product_id, color, customKey, design]
                .filter(Boolean)
                .join("-");

            if (!groupedItems[groupKey]) {

                groupSource[groupKey] = { productId: item.product_id, variantId: item.variant_id };
                const imageDetailsProp = item.properties?.find((p: any) => p.name === "_image_details");
                const imageDetails = imageDetailsProp?.value || "";
                const sameDayStyleNumber = getSameDayStyleNumber(item);
                const title = customKey
                    ? `${item.title}\n${customizationLabel(customization)}`
                    : item.title;

                groupedItems[groupKey] = {
                    style_description: imageDetails
                        ? `${title}\n---\n${imageDetails}`
                        : title,
                    unit_cost: parseFloat(item.price),
                    color: color,
                    ...(sameDayStyleNumber
                        ? {
                            style_number: sameDayStyleNumber,
                            category_id: digitalInkTransferCategoryId
                        }
                        : {}),

                    size_xs: 0,
                    size_s: 0,
                    size_m: 0,
                    size_l: 0,
                    size_xl: 0,
                    size_2xl: 0,
                    size_3xl: 0,
                    size_4xl: 0,
                    size_5xl: 0,
                    size_6xl: 0,

                    images_attributes:
                        item.properties
                            ?.filter((p: any) => p.value?.toString().includes("http"))
                            .map((p: any) => ({
                                file_url: p.value,
                                mime_type: "image/png"
                            })) || []
                };
            }

            // Youth and one-size fields are only added when used (same as the bulk batch)
            if (sizeField) {
                groupedItems[groupKey][sizeField] = (groupedItems[groupKey][sizeField] || 0) + qty;
            }

        });

        // On-demand webstore orders: add the colour's artwork, item # and
        // category (lib/webstore-enrich). Regular and Same Day orders skip this.
        if (isOnDemandWebstore) {
            const enrichCache = newEnrichCache();
            for (const [key, src] of Object.entries(groupSource)) {
                const extras = await webstoreLineExtras(
                    { productId: src.productId, variantId: src.variantId },
                    token,
                    enrichCache
                );
                applyExtras(groupedItems[key], extras);
            }
        }

        const lineitems_attributes = Object.values(groupedItems);
        // Status IDs from your printed list
        const RUSH_STATUS_ID = 134404; // 📦ORDER ITEMS **RUSH**
        const QUOTE_STATUS_ID = 22634;  // Quote

        const isRush = order.shipping_lines?.some((s: any) => s.title.includes("Calgary Location"));
        // On-demand webstore orders never take the RUSH (pickup) status; they use
        // the same Webstore status as bulk batches (lib/printavo-store-close).
        const WEBSTORE_STATUS_ID = 533440;
        const finalStatusId = isOnDemandWebstore
            ? WEBSTORE_STATUS_ID
            : (isRush ? RUSH_STATUS_ID : QUOTE_STATUS_ID);
        // ----------------------------------
        // CREATE PRINTAVO ORDER
        // ----------------------------------
        const isPickup = !order.shipping_address;

        const orderPayload = {

            user_id: myUserId,
            customer_id: customerId,
            visual_id: order.order_number.toString(),
            orderstatus_id: finalStatusId,
            formatted_due_date: formattedDueDate,
            formatted_customer_due_date: formattedDueDate,

            notes: isOnDemandWebstore
                ? `Webstore: ${storeName || "Unnamed webstore"} - Shopify Order #${order.order_number}` +
                    (unmappedSizes.length
                        ? `\n\nSIZES PRINTAVO HAS NO FIELD FOR (add by hand): ${unmappedSizes.join("; ")}`
                        : "")
                : `Budget Promotion Shopify Order #${order.order_number}`,
            ...(isSameDayOrder ? { order_nickname: SAME_DAY_NICKNAME } : {}),
            order_addresses_attributes: [
                {
                    name: customerName || "Shopify Customer",
                    address1: addressSource?.address1 || (isPickup ? "LOCAL PICKUP" : ""),
                    city: addressSource?.city || "",
                    state: addressSource?.province || "",
                    zip: addressSource?.zip || "",
                    country: addressSource?.country_code || "CA",
                    phone: addressSource?.phone || ""
                }
            ],

            lineitems_attributes

        };

        const orderRes = await fetch(
            `https://www.printavo.com/api/v1/orders?email=aurixlab@gmail.com&token=${token}`,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(orderPayload)
            }
        );

        if (!orderRes.ok) {

            const err = await orderRes.text();

            console.error("Printavo error:", err);

            return new NextResponse(err, { status: 400 });

        }

        // const createdOrder: any = await orderRes.json();

        // const printavoOrderId = createdOrder.id;

        // console.log("Created Printavo Order ID:", printavoOrderId);

        // await fetch(
        //     `https://www.printavo.com/api/v1/orders/${printavoOrderId}?email=aurixlab@gmail.com&token=${token}`,
        //     {
        //         method: "PUT",
        //         headers: {
        //             "Content-Type": "application/json"
        //         },
        //         body: JSON.stringify({
        //             order_status_id: finalStatusId
        //         })
        //     }
        // );

        console.log("Printavo order created");

        return NextResponse.json({ success: true });

    } catch (err) {

        console.error("Webhook error:", err);

        return new NextResponse("Server Error", { status: 500 });

    }

}
