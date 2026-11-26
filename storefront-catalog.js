// Client-side Shopify Storefront API catalog.
// Prefer this over a manual snapshot copy. products.json remains the fallback
// when the request fails (password wall, network, or a locked Online Store).
// A Storefront public token is optional and is meant to be public; never send
// an Admin token or a Headless private token from the browser.
import { CONFIG } from "./config.js";

const PRODUCTS_QUERY = `query Products($after: String) {
  products(first: 50, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes {
      title
      handle
      productType
      tags
      featuredImage { url altText }
      priceRange {
        minVariantPrice { amount currencyCode }
        maxVariantPrice { amount }
      }
      collections(first: 20) { nodes { handle } }
      variants(first: 1) { nodes { id } }
    }
  }
}`;

const COLLECTIONS_QUERY = `query Collections {
  collections(first: 100) {
    nodes { handle title }
  }
}`;

const variantNumericId = (gid) => {
  if (!gid) return null;
  const m = String(gid).match(/(\d+)\s*$/);
  return m ? m[1] : null;
};

const moneyAmount = (value) => {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(2) : String(value);
};

function mapProduct(p, linkBase) {
  const img = p.featuredImage;
  const pr = p.priceRange;
  const collections = (p.collections?.nodes || [])
    .map((c) => c.handle)
    .filter((h) => h && h !== "frontpage");
  return {
    title: p.title,
    handle: p.handle,
    url: `${linkBase}/products/${p.handle}`,
    image: img?.url || null,
    image_alt: img?.altText || p.title,
    price: moneyAmount(pr?.minVariantPrice?.amount),
    price_max: moneyAmount(pr?.maxVariantPrice?.amount),
    currency: pr?.minVariantPrice?.currencyCode || "USD",
    product_type: p.productType || "",
    tags: p.tags || [],
    collections,
    variant_id: variantNumericId(p.variants?.nodes?.[0]?.id),
  };
}

async function graphql(query, variables, { timeoutMs, domain, version, token }) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  const headers = { "content-type": "application/json", accept: "application/json" };
  if (token) headers["X-Shopify-Storefront-Access-Token"] = token;
  try {
    const res = await fetch(`https://${domain}/api/${version}/graphql.json`, {
      method: "POST",
      headers,
      body: JSON.stringify({ query, variables: variables || {} }),
      signal: ctl.signal,
      cache: "no-cache",
    });
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    if (!res.ok && !body) {
      const err = new Error(`Storefront HTTP ${res.status}`);
      err.code = res.status === 401 || res.status === 403 ? "store_password" : `http_${res.status}`;
      throw err;
    }
    const msg = body?.errors?.[0]?.message || "";
    if (/online store channel is locked/i.test(msg) || /password/i.test(msg)) {
      const err = new Error(msg || "Online Store channel is locked.");
      err.code = "store_password";
      throw err;
    }
    if (body?.errors?.length) {
      const err = new Error(msg || "Storefront GraphQL error");
      err.code = "graphql";
      throw err;
    }
    return body?.data;
  } catch (err) {
    if (err?.name === "AbortError") {
      const timeout = new Error("Storefront request timed out");
      timeout.code = "timeout";
      throw timeout;
    }
    throw err;
  } finally {
    clearTimeout(t);
  }
}

export async function fetchStorefrontCatalog({ timeoutMs = 8000 } = {}) {
  const domain = CONFIG.shopifyDomain;
  const version = CONFIG.storefrontApiVersion || "2026-10";
  const token = (CONFIG.storefrontPublicToken || "").trim();
  const linkBase = (CONFIG.shopPublicUrl || `https://${domain}`).replace(/\/$/, "");
  const auth = token ? "public-token" : "tokenless";
  const opts = { timeoutMs, domain, version, token };
  try {
    const products = [];
    let after = null;
    for (let i = 0; i < 20; i++) {
      const data = await graphql(PRODUCTS_QUERY, { after }, opts);
      const conn = data?.products;
      if (!conn) break;
      for (const node of conn.nodes || []) products.push(mapProduct(node, linkBase));
      if (!conn.pageInfo?.hasNextPage) break;
      after = conn.pageInfo.endCursor;
    }
    if (!products.length) {
      return { ok: false, reason: "empty", message: "Storefront API returned no products", auth, products: [], collections: [], product_count: 0 };
    }
    let collectionNodes = [];
    try {
      const cdata = await graphql(COLLECTIONS_QUERY, {}, { ...opts, timeoutMs: Math.min(timeoutMs, 4000) });
      collectionNodes = cdata?.collections?.nodes || [];
    } catch {
      collectionNodes = [];
    }
    const counts = new Map();
    for (const p of products) {
      for (const h of p.collections || []) counts.set(h, (counts.get(h) || 0) + 1);
    }
    const collections = collectionNodes
      .filter((c) => c.handle && c.handle !== "frontpage")
      .map((c) => ({
        handle: c.handle,
        title: c.title,
        count: counts.get(c.handle) || 0,
        url: `${linkBase}/collections/${c.handle}`,
      }));
    if (!collections.length) {
      for (const [handle, count] of counts) {
        collections.push({ handle, title: handle, count, url: `${linkBase}/collections/${handle}` });
      }
    }
    return {
      ok: true,
      generated_at: new Date().toISOString(),
      source: `live: storefront (${auth})`,
      auth,
      store: { name: CONFIG.siteName, url: linkBase, myshopify: domain },
      product_count: products.length,
      products,
      collections,
    };
  } catch (err) {
    return {
      ok: false,
      reason: err.code || "error",
      message: err.message || "Storefront fetch failed",
      auth,
      products: [],
      collections: [],
      product_count: 0,
    };
  }
}

export { PRODUCTS_QUERY, COLLECTIONS_QUERY };
