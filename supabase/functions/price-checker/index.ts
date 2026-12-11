const PROJECT_URL = Deno.env.get("SUPABASE_URL");
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const WORKER_SECRET = Deno.env.get("WORKER_SECRET");
const KEEPA_API_KEY = Deno.env.get("KEEPA_API_KEY");
const RAINFOREST_API_KEY = Deno.env.get("RAINFOREST_API_KEY");
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const BATCH_SIZE = 20;
const CONCURRENCY = 4;
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_HTML_BYTES = 2_000_000;

type ProductRow = {
  id: string;
  user_id: string;
  url: string;
  name: string;
  image: string;
  price: number | null;
  price_history: Array<{ price: number; recordedAt: string; method?: string }>;
  last_checked_at: string | null;
};

type ProductDetails = {
  price: number | null;
  title: string;
  image: string;
  method: string;
  history?: Array<{ price: number; recordedAt: string; method: string }>;
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function constantTimeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  let difference = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    difference |= (left[i % (left.length || 1)] || 0) ^ (right[i % (right.length || 1)] || 0);
  }
  return difference === 0;
}

function isPrivateIPv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && parts[2] === 100) ||
    (a === 203 && b === 0 && parts[2] === 113);
}

function isPrivateIPv6(address: string): boolean {
  let value = address.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  if (value.includes(".")) {
    const mapped = value.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (!mapped) return true;
    const octets = mapped[1].split(".").map(Number);
    if (octets.some(part => part < 0 || part > 255)) return true;
    value = value.slice(0, -mapped[1].length) +
      `${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const halves = value.split("::");
  if (halves.length > 2) return true;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return true;
  const groups = [...left, ...Array(missing).fill("0"), ...right].map(part => {
    if (!/^[\da-f]{1,4}$/.test(part)) return NaN;
    return parseInt(part, 16);
  });
  if (groups.length !== 8 || groups.some(Number.isNaN)) return true;
  const allZeroPrefix = groups.slice(0, 5).every(part => part === 0);
  if (allZeroPrefix && groups[5] === 0xffff) {
    const octets = [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255];
    return isPrivateIPv4(octets.join("."));
  }
  return groups.slice(0, 6).every(part => part === 0) ||
    (groups[0] & 0xfe00) === 0xfc00 ||
    (groups[0] & 0xffc0) === 0xfe80 ||
    (groups[0] & 0xff00) === 0xff00 ||
    (groups[0] === 0x2001 && groups[1] === 0x0db8) ||
    (groups[0] & 0xffc0) === 0xfec0;
}

async function validatePublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Invalid product URL.");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
    (url.port && !["80", "443"].includes(url.port))) {
    throw new Error("Only public HTTP/HTTPS product URLs are supported.");
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (hostname === "localhost" || hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    throw new Error("Private product URLs are not supported.");
  }
  const isIPv4 = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname);
  const isIPv6 = hostname.includes(":");
  if (isIPv4 && isPrivateIPv4(hostname)) throw new Error("Private product URLs are not supported.");
  if (isIPv6 && isPrivateIPv6(hostname)) throw new Error("Private product URLs are not supported.");
  if (isIPv4 || isIPv6) return url;

  const answers: string[] = [];
  for (const recordType of ["A", "AAAA"] as const) {
    try {
      answers.push(...await Deno.resolveDns(hostname, recordType));
    } catch {
      // A host may legitimately have only one address family.
    }
  }
  if (!answers.length || answers.some(address =>
    address.includes(":") ? isPrivateIPv6(address) : isPrivateIPv4(address)
  )) {
    throw new Error("The product host is not publicly reachable.");
  }
  return url;
}

function clean(value: unknown): string {
  return String(value || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 1200);
}

function meta(html: string, keys: string[]): string {
  for (const key of keys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const patterns = [
      new RegExp(`<meta\\b[^>]*(?:property|name|itemprop)=["']${escaped}["'][^>]*content=["']([^"']*)["'][^>]*>`, "i"),
      new RegExp(`<meta\\b[^>]*content=["']([^"']*)["'][^>]*(?:property|name|itemprop)=["']${escaped}["'][^>]*>`, "i"),
    ];
    for (const pattern of patterns) {
      const match = html.match(pattern);
      if (match) return clean(match[1]);
    }
  }
  return "";
}

function productJsonLd(html: string): { title: string; image: string; price: number | null } {
  for (const match of html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const stack: unknown[] = [JSON.parse(match[1].trim())];
      while (stack.length) {
        const value = stack.shift();
        if (!value || typeof value !== "object") continue;
        if (Array.isArray(value)) {
          stack.push(...value);
          continue;
        }
        const item = value as Record<string, unknown>;
        if (item["@graph"]) stack.push(item["@graph"]);
        const types = ([] as unknown[]).concat(item["@type"] || []);
        if (!types.some(type => /Product/i.test(String(type)))) continue;
        const offers = Array.isArray(item.offers) ? item.offers[0] : item.offers;
        const offer = offers && typeof offers === "object" ? offers as Record<string, unknown> : {};
        const image = Array.isArray(item.image) ? item.image[0] : item.image;
        const imageUrl = image && typeof image === "object"
          ? (image as Record<string, unknown>).url || (image as Record<string, unknown>).contentUrl
          : image;
        const priceValue = offer.price ?? offer.lowPrice ?? offer.highPrice;
        const price = priceValue == null ? null : Number(String(priceValue).replace(/[^\d.]/g, ""));
        return {
          title: clean(item.name),
          image: typeof imageUrl === "string" ? imageUrl : "",
          price: Number.isFinite(price) && price > 0 ? price : null,
        };
      }
    } catch {
      // Ignore malformed JSON-LD and continue checking the page metadata.
    }
  }
  return { title: "", image: "", price: null };
}

async function fetchWithTimeout(url: URL, headers: HeadersInit): Promise<Response> {
  return await fetch(url, {
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

function retryAfterMessage(response: Response): string {
  const retryAfter = response.headers.get("retry-after");
  const seconds = Number(retryAfter);
  const wait = Number.isFinite(seconds) && seconds > 0
    ? ` Retry after ${Math.ceil(seconds / 60) || 1} minute(s).`
    : "";
  return `Retailer is rate-limiting automated price checks.${wait}`;
}

async function fetchShopify(url: URL): Promise<ProductDetails | null> {
  const marker = "/products/";
  const start = url.pathname.indexOf(marker);
  if (start < 0) return null;
  const handle = url.pathname.slice(start + marker.length).split("/")[0];
  if (!handle) return null;
  const endpoint = new URL(`/products/${encodeURIComponent(handle)}.json`, url.origin);
  const response = await fetchWithTimeout(endpoint, {
    accept: "application/json",
    "user-agent": "ONE-SHELF-Price-Checker/1.0",
  });
  if (response.status === 429) throw Object.assign(new Error(retryAfterMessage(response)), { status: 429 });
  if ([301, 302, 303, 307, 308].includes(response.status)) return null;
  if (!response.ok) return null;
  const payload = await response.json();
  const product = payload?.product;
  if (!product) return null;
  const variant = product.variants?.[0];
  const price = variant?.price == null ? null : Number(variant.price);
  return {
    title: clean(product.title),
    image: product.image?.src || product.images?.[0]?.src || "",
    price: Number.isFinite(price) && price > 0 ? price : null,
    method: "shopify-json",
  };
}

function amazonAsin(url: string): string | null {
  return url.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:[/?]|$)/i)?.[1].toUpperCase() || null;
}

async function fetchAmazonAdapter(url: string): Promise<ProductDetails | null> {
  const asin = amazonAsin(url);
  if (!asin) return null;

  if (KEEPA_API_KEY) {
    try {
      const domainId = url.includes("amazon.in") ? 10 : 1;
      const endpoint = new URL("https://api.keepa.com/product");
      endpoint.search = new URLSearchParams({
        key: KEEPA_API_KEY,
        domain: String(domainId),
        asin,
        stats: "180",
      }).toString();
      const response = await fetchWithTimeout(endpoint, { accept: "application/json" });
      if (response.ok) {
        const product = (await response.json())?.products?.[0];
        if (product) {
          const current = product.stats?.current?.[0] ?? product.stats?.current?.[1] ?? -1;
          const csv = product.csv?.[0] || product.csv?.[1] || [];
          const history = [];
          for (let i = 0; i < csv.length - 1; i += 2) {
            if (csv[i + 1] > 0) {
              const time = (csv[i] + 21_564_000) * 60_000;
              history.push({
                price: Math.round(csv[i + 1] / 100),
                recordedAt: new Date(time).toISOString(),
                method: "keepa-api",
              });
            }
          }
          const imageId = product.imagesCSV?.split(",")[0];
          return {
            title: clean(product.title),
            image: imageId ? `https://images-na.ssl-images-amazon.com/images/I/${imageId}` : "",
            price: current > 0 ? Math.round(current / 100) : null,
            method: "keepa-api",
            history: history.slice(-60),
          };
        }
      }
    } catch (error) {
      console.error("Keepa price lookup failed:", error instanceof Error ? error.message : String(error));
    }
  }

  if (RAINFOREST_API_KEY) {
    try {
      const domain = new URL(url).hostname.replace(/^www\./, "");
      const endpoint = new URL("https://api.rainforestapi.com/request");
      endpoint.search = new URLSearchParams({
        api_key: RAINFOREST_API_KEY,
        type: "product",
        amazon_domain: domain,
        asin,
      }).toString();
      const response = await fetchWithTimeout(endpoint, { accept: "application/json" });
      if (response.ok) {
        const product = (await response.json())?.product;
        if (product) {
          const priceValue = product.buybox_winner?.price?.value;
          const price = priceValue == null ? null : Number(priceValue);
          return {
            title: clean(product.title),
            image: product.main_image?.link || "",
            price: Number.isFinite(price) && price > 0 ? price : null,
            method: "rainforest-api",
          };
        }
      }
    } catch (error) {
      console.error("Rainforest price lookup failed:", error instanceof Error ? error.message : String(error));
    }
  }
  return null;
}

async function fetchHtml(initialUrl: URL): Promise<{ html: string; url: URL }> {
  let url = initialUrl;
  for (let redirects = 0; redirects < 5; redirects++) {
    url = await validatePublicUrl(url.toString());
    const response = await fetchWithTimeout(url, {
      accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
      "accept-language": "en-IN,en;q=0.9",
      "user-agent": "Mozilla/5.0 (compatible; ONE-SHELF-Price-Checker/1.0)",
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw new Error("Retailer sent an invalid redirect.");
      url = new URL(location, url);
      continue;
    }
    if (response.status === 429) throw Object.assign(new Error(retryAfterMessage(response)), { status: 429 });
    if (!response.ok) throw new Error(`Retailer returned HTTP ${response.status}.`);
    const type = response.headers.get("content-type") || "";
    if (!/text\/html|application\/xhtml\+xml/i.test(type)) throw new Error("Retailer did not return an HTML product page.");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Retailer returned an empty product page.");
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_HTML_BYTES) {
        await reader.cancel();
        throw new Error("Retailer product page exceeds the 2 MB limit.");
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return { html: new TextDecoder().decode(bytes), url };
  }
  throw new Error("Retailer redirected too many times.");
}

async function extractProduct(url: string): Promise<ProductDetails> {
  const publicUrl = await validatePublicUrl(url);
  if (/amazon\./i.test(url)) {
    const amazon = await fetchAmazonAdapter(url);
    if (amazon) return amazon;
  }
  const shopify = await fetchShopify(publicUrl);
  if (shopify) return shopify;
  const { html, url: finalUrl } = await fetchHtml(publicUrl);
  const structured = productJsonLd(html);
  const title = structured.title || meta(html, ["og:title", "twitter:title"]) ||
    clean(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]);
  const image = structured.image || meta(html, ["og:image", "og:image:secure_url", "twitter:image"]);
  const priceRaw = structured.price ?? meta(html, ["product:price:amount", "og:price:amount", "price"]);
  const parsedPrice = priceRaw == null ? null : Number(String(priceRaw).replace(/[^\d.]/g, ""));
  return {
    title,
    image: image ? new URL(image, finalUrl).toString() : "",
    price: Number.isFinite(parsedPrice) && parsedPrice > 0 ? parsedPrice : null,
    method: "html-metadata",
  };
}

async function supabaseRequest(path: string, method = "GET", body?: unknown, prefer?: string): Promise<any> {
  const headers: Record<string, string> = {
    apikey: SERVICE_ROLE_KEY!,
    authorization: `Bearer ${SERVICE_ROLE_KEY}`,
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (prefer) headers.Prefer = prefer;
  const response = await fetch(`${PROJECT_URL}/rest/v1/${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Supabase database request failed (${response.status}): ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

function addSnapshot(product: ProductRow, details: ProductDetails, now: string): Record<string, unknown> {
  let history = Array.isArray(product.price_history) ? [...product.price_history] : [];
  if (details.history?.length && history.length < 2) history = details.history.slice(-60);
  const price = details.price;
  if (price == null || !Number.isFinite(price) || price <= 0) {
    const partial: Record<string, unknown> = { last_checked_at: now };
    if (details.image && !product.image) partial.image = details.image;
    return partial;
  }
  const last = history[history.length - 1];
  const lastAt = last ? new Date(last.recordedAt).getTime() : 0;
  if (!last || Number(last.price) !== price || Date.now() - lastAt >= 60 * 60 * 1000) {
    history.push({ price, recordedAt: now, method: details.method });
    if (history.length > 180) history.splice(0, history.length - 180);
  }
  const update: Record<string, unknown> = {
    price,
    price_history: history,
    last_checked_at: now,
  };
  if (details.title && product.name.startsWith("Amazon product ·")) update.name = details.title;
  if (details.image && !product.image) update.image = details.image;
  return update;
}

async function processProduct(product: ProductRow): Promise<boolean> {
  const now = new Date().toISOString();
  let update: Record<string, unknown>;
  try {
    const details = await extractProduct(product.url);
    update = addSnapshot(product, details, now);
  } catch (error) {
    console.error(`Price check failed for ${product.id}:`, error instanceof Error ? error.message : String(error));
    update = { last_checked_at: now };
  }
  const query = new URLSearchParams({
    id: `eq.${product.id}`,
    user_id: `eq.${product.user_id}`,
  });
  await supabaseRequest(`products?${query}`, "PATCH", update, "return=minimal");
  return Object.hasOwn(update, "price");
}

Deno.serve(async request => {
  if (request.method !== "POST") return jsonResponse(405, { error: "Method not allowed." });
  if (!PROJECT_URL || !SERVICE_ROLE_KEY || !WORKER_SECRET) {
    console.error("Price checker is missing required Supabase secrets.");
    return jsonResponse(503, { error: "Price checker is not configured." });
  }
  const supplied = request.headers.get("x-worker-secret") || "";
  if (!constantTimeEqual(supplied, WORKER_SECRET)) return jsonResponse(401, { error: "Unauthorized." });

  try {
    const cutoff = new Date(Date.now() - CHECK_INTERVAL_MS).toISOString();
    const query = new URLSearchParams({
      select: "id,user_id,url,name,image,price,price_history,last_checked_at",
      or: `(last_checked_at.is.null,last_checked_at.lte.${cutoff})`,
      order: "last_checked_at.asc.nullsfirst",
      limit: String(BATCH_SIZE),
    });
    const products = await supabaseRequest(`products?${query}`) as ProductRow[];
    let next = 0;
    let checked = 0;
    let failed = 0;
    const workers = Array.from({ length: Math.min(CONCURRENCY, products.length) }, async () => {
      while (next < products.length) {
        const product = products[next++];
        try {
          await processProduct(product);
          checked++;
        } catch (error) {
          failed++;
          console.error(`Could not save price check for ${product.id}:`, error instanceof Error ? error.message : String(error));
        }
      }
    });
    await Promise.all(workers);

    const lastTrackRun = new Date().toISOString();
    const userIds = [...new Set(products.map(product => product.user_id))];
    if (userIds.length) {
      await supabaseRequest(
        "user_settings?on_conflict=user_id",
        "POST",
        userIds.map(user_id => ({ user_id, last_track_run: lastTrackRun })),
        "resolution=merge-duplicates,return=minimal",
      );
    }
    return jsonResponse(200, { checked, failed, remainingBatchMayExist: products.length === BATCH_SIZE });
  } catch (error) {
    console.error("Price-check run failed:", error instanceof Error ? error.message : String(error));
    return jsonResponse(500, { error: "The price-check run failed." });
  }
});
