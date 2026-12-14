import fs from "fs";
import path from "path";
import { demoSummary } from "./lumepic-demo";
import { getDb } from "./db";
import type {
  ActivitySale,
  ConsolidatedPoint,
  ConsolidatedSummary,
  DashboardPayload,
  AlbumInsight,
  DashboardSummary,
  Sale,
  SalePhotograph,
  SalesPoint
} from "./lumepic-types";

const DEFAULT_API_BASE_URL = "https://photographer.lumepic.com/api";

// The photographer Bearer token only works against the photographer SPA API.
// api.lumepic.com is the partner API (requires x-api-key), so remap it.
function resolveApiBaseUrl(value: string | undefined) {
  const base = value?.trim().replace(/\/+$/, "");
  if (!base || /^https?:\/\/api\.lumepic\.com$/i.test(base)) return DEFAULT_API_BASE_URL;
  return base;
}

export const LUMEPIC_API_BASE_URL = resolveApiBaseUrl(process.env.LUMEPIC_API_BASE_URL);
const PROFILE_COLORS = ["#dceeb1", "#c5b0f4", "#efd4d4", "#c8e6cd", "#f3c9b6"];
const CACHE_TTL_MS = 5 * 60 * 1000;

type AnyRecord = Record<string, unknown>;
type CacheEntry = {
  expiresAt: number;
  value: unknown;
};
export type ProfileConfig = {
  id: string;
  label: string;
  token: string;
  color: string;
};

const lumepicCache = new Map<string, CacheEntry>();

// The Lumepic API throttles with several windows (x-ratelimit-*-short/medium/long,
// 429 ThrottlerException). Cap in-flight requests, retry only short waits, and once a
// long window is exhausted stop calling the API until it resets: retrying while
// blocked only burns more quota. State lives on globalThis so every API route bundle
// shares it.
const MAX_CONCURRENT_REQUESTS = 4;
const MAX_THROTTLE_RETRIES = 3;
const MAX_RETRY_WAIT_MS = 10_000;

type ThrottleState = { active: number; waiters: Array<() => void>; blockedUntil: Map<string, number> };
const throttleState: ThrottleState = ((globalThis as any).__lumepicThrottle ??= {
  active: 0,
  waiters: [],
  blockedUntil: new Map<string, number>()
});

async function acquireRequestSlot() {
  if (throttleState.active < MAX_CONCURRENT_REQUESTS) {
    throttleState.active += 1;
    return;
  }
  await new Promise<void>((resolve) => throttleState.waiters.push(resolve));
}

function releaseRequestSlot() {
  const next = throttleState.waiters.shift();
  if (next) next();
  else throttleState.active -= 1;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Largest wait among retry-after, retry-after-short/medium/long (seconds), in ms.
function throttleWaitMs(response: Response) {
  let seconds = 0;
  for (const name of ["retry-after", "retry-after-short", "retry-after-medium", "retry-after-long"]) {
    const value = Number(response.headers.get(name));
    if (Number.isFinite(value) && value > seconds) seconds = value;
  }
  return seconds * 1000;
}

function throttleBlockKey(token: string) {
  return normalizeToken(token).slice(-12);
}

function throttleBlockedError(path: string, untilMs: number) {
  const minutes = Math.max(1, Math.ceil((untilMs - Date.now()) / 60_000));
  return new Error(`${path} returned 429: Lumepic limito las peticiones; reintenta en ~${minutes} min.`);
}

async function fetchWithThrottleRetry(path: string, token: string, init: RequestInit) {
  const key = throttleBlockKey(token);
  for (let attempt = 0; ; attempt += 1) {
    const blockedUntil = throttleState.blockedUntil.get(key) ?? 0;
    if (blockedUntil > Date.now()) throw throttleBlockedError(path, blockedUntil);

    await acquireRequestSlot();
    let response: Response;
    try {
      response = await fetch(`${LUMEPIC_API_BASE_URL}${path}`, init);
    } finally {
      releaseRequestSlot();
    }
    if (response.status !== 429) return response;

    const waitMs = throttleWaitMs(response) || 1000 * 2 ** attempt;
    if (waitMs > MAX_RETRY_WAIT_MS) {
      throttleState.blockedUntil.set(key, Date.now() + waitMs);
      return response;
    }
    if (attempt >= MAX_THROTTLE_RETRIES) return response;
    await response.arrayBuffer().catch(() => null);
    await sleep(waitMs + Math.random() * 250);
  }
}

async function getCachedSales(ids: string[]): Promise<Record<string, Sale>> {
  const result: Record<string, Sale> = {};
  if (ids.length === 0) return result;
  try {
    const db = await getDb();
    const placeholders = ids.map(() => "?").join(",");
    const rows = await db.all(`SELECT id, data FROM sales_cache WHERE id IN (${placeholders})`, ...ids);
    for (const row of rows) {
      if (row.data) {
        result[row.id] = JSON.parse(row.data) as Sale;
      }
    }
  } catch (err) {
    console.error("Error batch loading cached sales from SQLite:", err);
  }
  return result;
}

async function setCachedSale(id: string, sale: Sale): Promise<void> {
  try {
    const db = await getDb();
    await db.run(
      "INSERT OR REPLACE INTO sales_cache (id, data, details_loaded) VALUES (?, ?, ?)",
      id,
      JSON.stringify(sale),
      sale.detailsLoaded ? 1 : 0
    );
  } catch (err) {
    console.error("Error setting cached sale to SQLite:", err);
  }
}

function asRecord(value: unknown): AnyRecord {
  return value && typeof value === "object" ? (value as AnyRecord) : {};
}

function arrayFrom(value: unknown): AnyRecord[] {
  if (Array.isArray(value)) return value.map(asRecord);
  const record = asRecord(value);
  for (const key of ["data", "items", "results", "sales", "albums", "photographs"]) {
    if (Array.isArray(record[key])) return (record[key] as unknown[]).map(asRecord);
  }
  return [];
}

function stringFrom(record: AnyRecord, keys: string[], fallback = "Sin datos") {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return fallback;
}

function numberFrom(record: AnyRecord, keys: string[], fallback = 0) {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
      return Number(value);
    }
  }
  return fallback;
}

function booleanFrom(record: AnyRecord, keys: string[], fallback = false) {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "boolean") return value;
  }
  return fallback;
}

function nestedString(record: AnyRecord, keys: string[], fallback = "Sin datos") {
  for (const key of keys) {
    const parts = key.split(".");
    let current: unknown = record;
    for (const part of parts) current = asRecord(current)[part];
    if (typeof current === "string" && current.trim()) return current;
  }
  return fallback;
}

function nestedNumber(record: AnyRecord, keys: string[], fallback = 0) {
  for (const key of keys) {
    const parts = key.split(".");
    let current: unknown = record;
    for (const part of parts) current = asRecord(current)[part];
    if (typeof current === "number" && Number.isFinite(current)) return current;
    if (typeof current === "string" && Number.isFinite(Number(current))) return Number(current);
  }
  return fallback;
}

function nestedValue(record: AnyRecord, key: string): unknown {
  const parts = key.split(".");
  let current: unknown = record;
  for (const part of parts) current = asRecord(current)[part];
  return current;
}

function normalizeToken(token: string) {
  return token.replace(/^Bearer\s+/i, "").trim();
}

export function getLumepicAuthHeaders(token: string, extraHeaders: Record<string, string> = {}) {
  return {
    Authorization: `Bearer ${normalizeToken(token)}`,
    Accept: "application/json",
    ...extraHeaders
  };
}

function slugify(value: string, fallback: string) {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return slug || fallback;
}

export function getProfileConfigs(): ProfileConfig[] {
  const parsedProfiles = process.env.LUMEPIC_PROFILES;
  if (parsedProfiles) {
    try {
      const rows = JSON.parse(parsedProfiles) as Array<{
        id?: string;
        label?: string;
        token?: string;
        color?: string;
      }>;
      return rows
        .filter((row) => row.token)
        .map((row, index) => {
          const label = row.label || `Fotografo ${index + 1}`;
          return {
            id: row.id || slugify(label, `profile-${index + 1}`),
            label,
            token: row.token || "",
            color: row.color || PROFILE_COLORS[index % PROFILE_COLORS.length]
          };
        });
    } catch {
      // Fall through to env var profiles.
    }
  }

  const configs: ProfileConfig[] = [];
  for (let index = 1; index <= 5; index += 1) {
    const suffix = index === 1 ? "" : `_${index}`;
    const token = process.env[`LUMEPIC_PHOTOGRAPHER_TOKEN${suffix}`];
    if (!token) continue;
    const label = process.env[`LUMEPIC_PHOTOGRAPHER_LABEL${suffix}`] || `Fotografo ${index}`;
    configs.push({
      id: slugify(label, `profile-${index}`),
      label,
      token,
      color: process.env[`LUMEPIC_PHOTOGRAPHER_COLOR${suffix}`] || PROFILE_COLORS[(index - 1) % PROFILE_COLORS.length]
    });
  }
  return configs;
}

export async function lumepicFetch(path: string, token: string, bypassCache = false) {
  const cacheKey = `${normalizeToken(token).slice(-12)}:${path}`;
  if (!bypassCache) {
    const cached = lumepicCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
  }

  const response = await fetchWithThrottleRetry(path, token, {
    headers: getLumepicAuthHeaders(token),
    cache: "no-store"
  });

  if (!response.ok) {
    const errorText = await response.text();
    const parsedError = (() => {
      try {
        return JSON.parse(errorText) as { message?: string; error?: string };
      } catch {
        return null;
      }
    })();

    const apiMessage = parsedError?.message || parsedError?.error || errorText.trim();
    const helpText =
      response.status === 401 || response.status === 403
        ? " Revisa que LUMEPIC_PHOTOGRAPHER_TOKEN sea un token vigente del panel de fotógrafo."
        : "";

    throw new Error(`${path} returned ${response.status}${apiMessage ? `: ${apiMessage}` : ""}.${helpText}`);
  }

  const value = (await response.json()) as unknown;
  if (!bypassCache) {
    lumepicCache.set(cacheKey, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  }
  return value;
}

export async function fetchAllAlbums(token: string, bypassCache = false): Promise<any[]> {
  let allAlbums: any[] = [];
  const limit = 50;
  let skip = 0;
  let hasMore = true;
  let safetyCount = 0;

  while (hasMore && safetyCount < 20) {
    safetyCount++;
    const path = `/albums?pagination%5Blimit%5D=${limit}&pagination%5Bskip%5D=${skip}&order%5Bfield%5D=CREATED_AT&order%5Bsort%5D=DESC`;
    const res = await lumepicFetch(path, token, bypassCache);
    const albums = arrayFrom(res);
    allAlbums = allAlbums.concat(albums);
    
    if (albums.length < limit) {
      hasMore = false;
    } else {
      skip += limit;
    }
  }
  return allAlbums;
}

// The quick first load asks for a small `limit`; anything from FULL_SALES_LIMIT up
// pages through the whole history so older events keep their cohort rows.
const FULL_SALES_LIMIT = 500;

export async function fetchAllSales(token: string, limit: number, bypassCache = false) {
  const pageSize = 100;
  const max = limit >= FULL_SALES_LIMIT ? Infinity : limit;
  const items: AnyRecord[] = [];
  let count = 0;
  for (let page = 0; page < 100 && items.length < max; page += 1) {
    const take = Math.min(pageSize, max - items.length);
    const res = await lumepicFetch(
      `/sales?pagination%5Blimit%5D=${take}&pagination%5Bskip%5D=${items.length}&status=approved`,
      token,
      bypassCache
    );
    const rows = arrayFrom(res);
    items.push(...rows);
    count = numberFrom(asRecord(res), ["count"], count);
    if (rows.length < take || (count && items.length >= count)) break;
  }
  return { items, count: count || items.length };
}

// /dashboard/photographer/stats replaces the decommissioned metrics, insights and
// sales-by-activity endpoints. Without a date range it returns all-time totals.
// Per-album stats rarely change, so they are persisted in SQLite and reused for
// ALBUM_STATS_TTL_MS even when the caller bypasses the in-memory cache. If the API
// fails (e.g. throttled) a stale row is served instead of losing the album's numbers.
const ALBUM_STATS_TTL_MS = 15 * 60 * 1000;

// Max album stats requested from the API per dashboard load; the rest keep their
// cached values and fill in on following loads.
const ALBUM_STATS_FETCH_BUDGET = 25;
type StatsBudget = { left: number; skipped: number };

async function fetchAlbumStatsPersisted(token: string, albumId: string, budget?: StatsBudget) {
  const key = `${normalizeToken(token).slice(-12)}:${albumId}`;
  let stale: unknown;
  try {
    const db = await getDb();
    const row = await db.get<{ data: string; fetched_at: number }>(
      "SELECT data, fetched_at FROM album_stats_cache WHERE key = ?",
      key
    );
    if (row) {
      stale = JSON.parse(row.data);
      if (Date.now() - row.fetched_at < ALBUM_STATS_TTL_MS) return stale;
    }
  } catch (e) {
    console.error("Error reading album stats cache:", e);
  }

  if (budget) {
    if (budget.left <= 0) {
      budget.skipped += 1;
      return stale;
    }
    budget.left -= 1;
  }

  try {
    const value = await lumepicFetch(
      `/dashboard/photographer/stats?currency=usd&albumId=${encodeURIComponent(albumId)}`,
      token,
      true
    );
    try {
      const db = await getDb();
      await db.run(
        "INSERT OR REPLACE INTO album_stats_cache (key, data, fetched_at) VALUES (?, ?, ?)",
        key,
        JSON.stringify(value),
        Date.now()
      );
    } catch (e) {
      console.error("Error writing album stats cache:", e);
    }
    return value;
  } catch (e) {
    if (stale !== undefined) return stale;
    throw e;
  }
}

function fetchPhotographerStats(token: string, bypassCache = false, albumId?: string, budget?: StatsBudget) {
  if (albumId) return fetchAlbumStatsPersisted(token, albumId, budget);
  return lumepicFetch("/dashboard/photographer/stats?currency=usd", token, bypassCache);
}

function extractBuyerInfo(
  record: AnyRecord,
  summaryRecord?: AnyRecord,
  firstPayment?: AnyRecord,
  isComped: boolean = false
) {
  const primary = record;
  const secondary = summaryRecord || {};
  const payment = firstPayment || {};

  const buyerObj = asRecord(
    primary.buyer || primary.customer || primary.user ||
    secondary.buyer || secondary.customer || secondary.user
  );

  const email = stringFrom(buyerObj, ["email"], stringFrom(payment, ["payerEmail"], "")).trim();
  
  let name = stringFrom(buyerObj, ["name", "fullName"], "").trim();
  if (!name) {
    name = stringFrom(payment, ["payerName"], "").trim();
  }
  if (!name) {
    name = email || (isComped ? "Comprador bonificado" : "Comprador");
  }

  return { name, email };
}

function normalizeSale(record: AnyRecord): Sale {
  const album = asRecord(record.album);
  const activity = asRecord(record.activity || album.activity);
  const grossTotal = numberFrom(record, ["sellerRevenue", "totalEarnings", "totalPrice", "total", "amount"], 0);
  const subtotal = numberFrom(record, ["value", "subtotalPrice", "subtotal"], grossTotal);
  const discount = numberFrom(record, ["discountTotal", "discount"], Math.max(subtotal - grossTotal, 0));
  const fees = numberFrom(record, ["fees"], 0);
  const isComped = grossTotal <= 0;

  const buyerInfo = extractBuyerInfo(record, undefined, undefined, isComped);

  return {
    id: stringFrom(record, ["id", "uuid", "_id"], "sale"),
    buyer: buyerInfo.name,
    buyerEmail: buyerInfo.email,
    album: stringFrom(album, ["title", "name"], nestedString(record, ["albumName"], "Album")).trim(),
    activity: stringFrom(activity, ["name", "title"], nestedString(record, ["activityName"], "General")),
    status: stringFrom(record, ["status"], "approved"),
    date: stringFrom(record, ["createdAt", "created_at", "approvedAt", "date"], new Date().toISOString()),
    photos: numberFrom(record, ["photographsCount", "photosCount", "quantity", "itemsCount"], 1),
    subtotal,
    discount,
    total: Math.max(grossTotal - fees, 0),
    grossTotal,
    fees,
    isComped,
    detailsLoaded: false,
    photographs: []
  };
}

function normalizePhotograph(record: AnyRecord): SalePhotograph {
  return {
    id: stringFrom(record, ["id"], ""),
    thumbnailUrl: stringFrom(record, ["thumbnailUrl"], ""),
    url: stringFrom(record, ["url"], ""),
    originalFileName: stringFrom(record, ["originalFileName"], ""),
    albumId: stringFrom(record, ["albumId"], ""),
    takenDate: stringFrom(record, ["takenDate"], "")
  };
}

function normalizeSalePhotographs(value: unknown): SalePhotograph[] {
  const record = asRecord(value);
  const rows = [
    ...arrayFrom(record.eventPhotographs),
    ...arrayFrom(record.albumPhotographs),
    ...arrayFrom(record.photographs),
    ...arrayFrom(record.items)
  ];
  return rows.map(normalizePhotograph).filter((photo) => photo.thumbnailUrl || photo.url);
}

function normalizeDetailedSale(
  record: AnyRecord,
  summaryRecord: AnyRecord,
  sellerId: string,
  photographs: SalePhotograph[]
): Sale {
  const lineItems = arrayFrom(record.lineItems);
  const sellerLineItems = lineItems.filter((item) => nestedString(item, ["metadata.sellerId"], "") === sellerId);
  const relevantLineItems = sellerLineItems.length ? sellerLineItems : lineItems;
  const relevantLineItemIds = new Set(relevantLineItems.map((item) => stringFrom(item, ["id"], "")));
  const payments = arrayFrom(record.payments);
  const fees = payments
    .flatMap((payment) => arrayFrom(payment.fees))
    .filter((fee) => relevantLineItemIds.has(stringFrom(fee, ["lineItemId"], "")))
    .reduce((sum, fee) => sum + numberFrom(fee, ["amount"], 0), 0);
  const stripeFee = payments
    .flatMap((payment) => arrayFrom(payment.fees))
    .filter((fee) => relevantLineItemIds.has(stringFrom(fee, ["lineItemId"], "")) && stringFrom(fee, ["type"], "") === "stripe_fee")
    .reduce((sum, fee) => sum + numberFrom(fee, ["amount"], 0), 0);
  const firstLineItem = relevantLineItems[0] || asRecord(record);
  const firstAlbum = asRecord(firstLineItem.album || record.album);
  const firstEvent = asRecord(nestedValue(firstAlbum, "event"));
  const firstActivity = asRecord(firstAlbum.activity || firstEvent.activity || record.activity);
  const firstPayment = payments[0] || {};
  const subtotal = relevantLineItems.reduce((sum, item) => sum + numberFrom(item, ["subtotalPrice"], 0), 0);
  const discount = relevantLineItems.reduce((sum, item) => sum + numberFrom(item, ["discountTotal"], 0), 0);
  const grossTotal =
    numberFrom(summaryRecord, ["sellerRevenue", "totalEarnings"], 0) ||
    relevantLineItems.reduce((sum, item) => sum + numberFrom(item, ["totalPrice"], 0), 0);
  const paidPhotoCount = relevantLineItems.filter((item) => numberFrom(item, ["totalPrice"], 0) > 0).length;
  const isComped = grossTotal <= 0;

  const buyerInfo = extractBuyerInfo(record, summaryRecord, firstPayment, isComped);

  return {
    id: stringFrom(record, ["id", "uuid", "_id"], stringFrom(summaryRecord, ["id"], "sale")),
    buyer: buyerInfo.name,
    buyerEmail: buyerInfo.email,
    album: stringFrom(firstAlbum, ["description", "title", "name"], stringFrom(firstEvent, ["name"], "Album")).trim(),
    activity: stringFrom(firstActivity, ["name", "title"], "General"),
    status: stringFrom(record, ["status"], stringFrom(summaryRecord, ["status"], "approved")),
    date: stringFrom(record, ["createdAt", "created_at", "approvedAt", "date"], new Date().toISOString()),
    photos: paidPhotoCount || relevantLineItems.length || 1,
    subtotal: subtotal || grossTotal + discount,
    discount,
    total: Math.max(grossTotal - fees, 0),
    grossTotal,
    fees,
    stripeFee,
    isComped,
    detailsLoaded: true,
    photographs
  };
}

async function settleDetailedSales(salesRows: AnyRecord[], token: string, sellerId: string, bypassCache = false) {
  const details: Sale[] = [];
  let failed = 0;
  
  const chunkSize = 10;
  // Caps network detail fetches per load; cached details never count against it.
  const maxDetailFetches = 1500;
  let detailFetches = 0;

  for (let i = 0; i < salesRows.length; i += chunkSize) {
    const chunk = salesRows.slice(i, i + chunkSize);
    const ids = chunk.map((sale) => stringFrom(sale, ["id"], "")).filter(Boolean);
    const cachedSales = await getCachedSales(ids);

    const promises = chunk.map(async (sale) => {
      const id = stringFrom(sale, ["id"], "");
      if (!id) {
        return normalizeSale(sale);
      }

      // Check if details are already cached in SQLite
      const cached = cachedSales[id];
      if (cached && cached.detailsLoaded) {
        return cached;
      }

      if (detailFetches >= maxDetailFetches) {
        return normalizeSale(sale);
      }
      detailFetches += 1;

      try {
        const [detail, photographsRaw] = await Promise.all([
          lumepicFetch(`/sales/${id}`, token, bypassCache),
          lumepicFetch(`/sales/${id}/photographs?pagination[limit]=20&pagination[skip]=0`, token, bypassCache)
            .catch(() => ({ eventPhotographs: [], albumPhotographs: [] }))
        ]);
        const normalized = normalizeDetailedSale(asRecord(detail), sale, sellerId, normalizeSalePhotographs(photographsRaw));
        
        // Update cache in SQLite
        await setCachedSale(id, normalized);
        
        return normalized;
      } catch {
        failed += 1;
        return normalizeSale(sale);
      }
    });

    const results = await Promise.all(promises);
    details.push(...results);
  }

  return { details, failed };
}

function applyEstimatedFees(sales: Sale[], feeRate: number, stripeFeeRate: number) {
  return sales.map((sale) => {
    if (sale.isComped || sale.fees > 0) {
      if (sale.stripeFee === undefined) {
        sale.stripeFee = sale.isComped ? 0 : Number((sale.fees * 0.25).toFixed(2));
      }
      return sale;
    }
    const fees = sale.grossTotal * feeRate;
    const stripeFee = sale.grossTotal * stripeFeeRate;
    return {
      ...sale,
      fees,
      stripeFee,
      total: Math.max(sale.grossTotal - fees, 0)
    };
  });
}

function normalizeAlbum(record: AnyRecord): AlbumInsight {
  const event = asRecord(record.event || record.eventInsight);
  const resolvedDate = stringFrom(record, ["takenDate", "eventDate"], 
    stringFrom(event, ["takenDate", "date", "createdAt", "created_at"], 
      stringFrom(record, ["createdAt", "created_at"], new Date().toISOString())
    )
  );

  return {
    id: stringFrom(record, ["id", "uuid", "_id"], "album"),
    title: stringFrom(record, ["description", "title", "name"], "Album"),
    createdAt: resolvedDate,
    views: numberFrom(record, ["views", "visits", "totalViews"], 0),
    photos: numberFrom(record, ["photographCount", "photographsCount", "photosCount", "totalPhotographs"], 0),
    soldPhotos: numberFrom(record, ["photographsSold", "soldPhotos", "photosSold"], 0),
    sales: numberFrom(record, ["salesCount", "sales", "orders"], 0),
    revenue: numberFrom(record, ["grossSalesAmountInUsd", "revenue", "total", "amount"], 0),
    conversion: numberFrom(record, ["ratio", "conversion", "conversionRate"], 0)
  };
}

function normalizeActivities(value: unknown, sales: Sale[]): ActivitySale[] {
  const rows = arrayFrom(value);
  const fromApi = rows.map((row) => ({
    name: stringFrom(row, ["activity", "activityName", "name", "title"], "General"),
    sales: numberFrom(row, ["salesCount", "sales", "count", "orders"], 0),
    revenue: numberFrom(row, ["salesAmountInUsd", "revenue", "total", "amount"], 0),
    share: numberFrom(row, ["share", "percentage"], 0)
  }));

  const meaningful = fromApi.filter((item) => item.sales || item.revenue);
  if (meaningful.length) return withShare(meaningful);

  const grouped = new Map<string, ActivitySale>();
  for (const sale of sales) {
    const current = grouped.get(sale.activity) || {
      name: sale.activity,
      sales: 0,
      revenue: 0,
      share: 0
    };
    current.sales += 1;
    current.revenue += sale.total;
    grouped.set(sale.activity, current);
  }
  return withShare([...grouped.values()]);
}

function withShare(activities: ActivitySale[]) {
  const totalSales = activities.reduce((sum, item) => sum + item.sales, 0) || 1;
  return activities
    .map((item) => ({ ...item, share: item.share || Math.round((item.sales / totalSales) * 100) }))
    .sort((a, b) => b.revenue - a.revenue);
}

function buildTrend(sales: Sale[]): SalesPoint[] {
  const groups = new Map<string, { label: string; sales: number; revenue: number }>();
  for (const sale of sales) {
    const date = new Date(sale.date);
    if (isNaN(date.getTime())) continue;
    const key = date.toISOString().split("T")[0];
    let current = groups.get(key);
    if (!current) {
      const label = date.toLocaleDateString("en-US", { month: "short", day: "2-digit", timeZone: "UTC" });
      current = { label, sales: 0, revenue: 0 };
      groups.set(key, current);
    }
    current.sales += 1;
    current.revenue += sale.total;
  }
  const sortedKeys = Array.from(groups.keys()).sort((a, b) => a.localeCompare(b));
  const points = sortedKeys.map((key) => {
    const item = groups.get(key)!;
    return {
      label: item.label,
      sales: item.sales,
      revenue: Number(item.revenue.toFixed(2))
    };
  });
  return points.slice(-8);
}

function normalizeProfile(value: unknown) {
  const record = asRecord(value);
  const fullName = [stringFrom(record, ["firstName"], ""), stringFrom(record, ["lastName"], "")]
    .filter(Boolean)
    .join(" ");
  const personalCodeDiscount = asRecord(record.personalCodeDiscount);
  const code = stringFrom(personalCodeDiscount, ["code"], "");
  return {
    name: stringFrom(record, ["name", "fullName", "displayName"], fullName || "Photographer"),
    email: stringFrom(record, ["email"], "Sin email"),
    studio: nestedString(record, ["studio.name", "company.name", "businessName"], "Lumepic"),
    fidelityCode: code
      ? {
          id: stringFrom(personalCodeDiscount, ["id"], ""),
          code,
          amount: numberFrom(personalCodeDiscount, ["amount"], 0),
          unit: stringFrom(personalCodeDiscount, ["unit"], ""),
          usability: stringFrom(personalCodeDiscount, ["usability"], ""),
          validity: stringFrom(personalCodeDiscount, ["validity"], ""),
          application: stringFrom(personalCodeDiscount, ["application"], ""),
          isSuspended: booleanFrom(personalCodeDiscount, ["isSuspended"], false)
        }
      : undefined
  };
}

async function getLumepicSummaryForProfile(config: ProfileConfig, limit: number = 500, bypassCache = false): Promise<DashboardSummary> {
  try {
    const token = config.token;
    const [salesRaw, albumsRaw, statsRaw, profileRaw] =
      await Promise.all([
        fetchAllSales(token, limit, bypassCache),
        fetchAllAlbums(token, bypassCache),
        // Only feeds the album count, which falls back to albums.length.
        Promise.resolve(fetchPhotographerStats(token, bypassCache)).catch((e) => {
          console.warn("Global photographer stats unavailable:", e instanceof Error ? e.message : e);
          return {};
        }),
        lumepicFetch("/users/profile", token, bypassCache)
      ]);

    const profile = normalizeProfile(profileRaw);
    const sellerId = stringFrom(asRecord(profileRaw), ["id"], "");
    const salesRows = arrayFrom(salesRaw);
    const rawAlbumsItems = arrayFrom(albumsRaw);
    const albumEventIdMap = new Map<string, string>();
    // Publication dates come from the albums list (createdAt).
    const albumPublishedAtMap = new Map<string, string>();
    rawAlbumsItems.forEach(item => {
      const albumId = stringFrom(item, ["id"], "");
      const eventId = stringFrom(item, ["eventId"], "") || stringFrom(asRecord(item.event), ["id"], "");
      if (albumId && eventId) {
        albumEventIdMap.set(albumId, eventId);
      }
      const publishedAt = stringFrom(item, ["createdAt", "created_at"], "");
      if (albumId && publishedAt) {
        albumPublishedAtMap.set(albumId, publishedAt);
      }
    });

    let albums = rawAlbumsItems.map(normalizeAlbum).map((album) => ({
      ...album,
      publishedAt: albumPublishedAtMap.get(album.id) || album.createdAt,
      eventId: albumEventIdMap.get(album.id) || ""
    }));

    const statsBudget: StatsBudget = { left: ALBUM_STATS_FETCH_BUDGET, skipped: 0 };
    albums = await Promise.all(
      albums.map(async (album) => {
        try {
          const rawStats = await fetchPhotographerStats(token, bypassCache, album.id, statsBudget);
          if (rawStats === undefined) return { ...album, netRevenue: 0 };
          const stats = asRecord(rawStats);
          const photos = numberFrom(stats, ["photosUploadedCount"], album.photos);
          const soldPhotos = numberFrom(stats, ["photosSoldCount"], album.soldPhotos);
          return {
            ...album,
            photos,
            soldPhotos,
            sales: numberFrom(stats, ["salesCount"], album.sales),
            views: numberFrom(stats, ["visitsCount"], album.views),
            netRevenue: numberFrom(stats, ["netIncome"], 0),
            conversion: photos ? (soldPhotos / photos) * 100 : album.conversion
          };
        } catch (e) {
          console.error(`Error fetching stats for album ${album.id}:`, e);
          return { ...album, netRevenue: 0 };
        }
      })
    );

    const detailResult = sellerId
      ? await settleDetailedSales(salesRows, token, sellerId, bypassCache)
      : { details: salesRows.map(normalizeSale), failed: 0 };

    const observedFeeRate =
      detailResult.details
        .filter((sale) => sale.grossTotal > 0 && sale.fees > 0)
        .reduce(
          (acc, sale) => ({
            fees: acc.fees + sale.fees,
            gross: acc.gross + sale.grossTotal
          }),
          { fees: 0, gross: 0 }
        );
    const feeRate = observedFeeRate.gross ? observedFeeRate.fees / observedFeeRate.gross : 0.2;

    const observedStripeFeeRate =
      detailResult.details
        .filter((sale) => sale.grossTotal > 0 && sale.stripeFee && sale.stripeFee > 0)
        .reduce(
          (acc, sale) => ({
            stripeFees: acc.stripeFees + (sale.stripeFee || 0),
            gross: acc.gross + sale.grossTotal
          }),
          { stripeFees: 0, gross: 0 }
        );
    const stripeFeeRate = observedStripeFeeRate.gross ? observedStripeFeeRate.stripeFees / observedStripeFeeRate.gross : 0.04;

    const detailedSales = applyEstimatedFees(detailResult.details, feeRate, stripeFeeRate);
    // Stats only reports net income per album; estimate gross with the observed fee rate.
    albums = albums.map((album) => ({
      ...album,
      revenue: album.revenue || (feeRate < 1 ? (album.netRevenue || 0) / (1 - feeRate) : 0)
    }));
    const paidSales = detailedSales.filter((sale) => !sale.isComped && sale.grossTotal > 0);
    const activities = normalizeActivities(null, paidSales);
    const stats = asRecord(statsRaw);
    // Album estimates cover all-time sales; the sales list is capped by `limit`.
    const grossRevenue =
      albums.reduce((sum, album) => sum + album.revenue, 0) ||
      paidSales.reduce((sum, sale) => sum + sale.grossTotal, 0);
    const revenue = numberFrom(stats, ["netIncome"], Math.max(grossRevenue - paidSales.reduce((sum, sale) => sum + sale.fees, 0), 0));
    const fees = Math.max(grossRevenue - revenue, 0);
    const loadedPaidSales = paidSales.filter((sale) => sale.detailsLoaded);
    const loadedGross = loadedPaidSales.reduce((sum, sale) => sum + sale.grossTotal, 0);
    const loadedDiscounts = loadedPaidSales.reduce((sum, sale) => sum + sale.discount, 0);
    const discountRate = loadedGross ? loadedDiscounts / loadedGross : 0;
    const missingGross = Math.max(grossRevenue - loadedGross, 0);
    const estimatedMissingDiscounts = missingGross * discountRate;
    const discounts = loadedDiscounts + estimatedMissingDiscounts;
    const subtotal = grossRevenue + discounts;
    const photos =
      numberFrom(stats, ["photosSoldCount"], 0) ||
      albums.reduce((sum, album) => sum + album.soldPhotos, 0) ||
      paidSales.reduce((sum, sale) => sum + sale.photos, 0);
    const publishedPhotos =
      numberFrom(stats, ["photosUploadedCount"], 0) ||
      albums.reduce((sum, album) => sum + album.photos, 0);
    const conversion = publishedPhotos ? (photos / publishedPhotos) * 100 : 0;

    const salesCount = numberFrom(stats, ["salesCount"], paidSales.length);
    const totalStripeFee = paidSales.reduce((sum, sale) => sum + (sale.stripeFee || 0), 0);
    const adjustedFees = Math.max(fees - totalStripeFee, 0);

    return {
      id: config.id,
      label: config.label,
      color: config.color,
      currency: "USD",
      source: "live",
      updatedAt: new Date().toISOString(),
      profile,
      totals: {
        revenue,
        grossRevenue,
        subtotal,
        discounts,
        fees: adjustedFees,
        stripeFee: totalStripeFee,
        sales: salesCount,
        orders: numberFrom(asRecord(salesRaw), ["count"], detailedSales.length),
        albums: numberFrom(stats, ["albumsCount"], albums.length),
        publishedPhotos,
        photos,
        avgOrder: salesCount ? grossRevenue / salesCount : 0,
        conversion
      },
      trend: buildTrend(paidSales),
      activities,
      albums,
      sales: detailedSales,
      warning:
        [
          detailResult.failed
            ? `Algunas ventas no cargaron detalle por limite de Lumepic; estime fees con ${(feeRate * 100).toFixed(1)}%.`
            : "",
          statsBudget.skipped
            ? `Stats de ${statsBudget.skipped} albumes pendientes por limite de Lumepic; se completan en las proximas cargas.`
            : ""
        ]
          .filter(Boolean)
          .join(" ") || undefined
    };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : "error desconocido";
    return {
      id: config.id,
      label: config.label,
      color: config.color,
      currency: "USD",
      source: "live",
      updatedAt: new Date().toISOString(),
      profile: {
        name: config.label,
        email: "Sin datos",
        studio: "Sin datos"
      },
      totals: {
        revenue: 0,
        grossRevenue: 0,
        subtotal: 0,
        discounts: 0,
        fees: 0,
        stripeFee: 0,
        sales: 0,
        orders: 0,
        albums: 0,
        photos: 0,
        publishedPhotos: 0,
        avgOrder: 0,
        conversion: 0
      },
      trend: [],
      activities: [],
      albums: [],
      sales: [],
      warning: `No pude conectar ${config.label}: ${errorMsg}.`
    };
  }
}

function buildConsolidatedTrend(profiles: DashboardSummary[]): ConsolidatedPoint[] {
  const groups = new Map<string, {
    label: string;
    totalRevenue: number;
    totalSales: number;
    profileRevenues: Record<string, number>;
  }>();

  for (const profile of profiles) {
    for (const sale of profile.sales) {
      if (sale.isComped) continue;
      const date = new Date(sale.date);
      if (isNaN(date.getTime())) continue;
      const key = date.toISOString().split("T")[0];
      
      let current = groups.get(key);
      if (!current) {
        const label = date.toLocaleDateString("en-US", { month: "short", day: "2-digit", timeZone: "UTC" });
        current = {
          label,
          totalRevenue: 0,
          totalSales: 0,
          profileRevenues: {}
        };
        groups.set(key, current);
      }
      current.totalRevenue += sale.total;
      current.totalSales += 1;
      current.profileRevenues[profile.id] = (current.profileRevenues[profile.id] || 0) + sale.total;
    }
  }

  const sortedKeys = Array.from(groups.keys()).sort((a, b) => a.localeCompare(b));
  
  const points = sortedKeys.map((key) => {
    const item = groups.get(key)!;
    const point: ConsolidatedPoint = {
      label: item.label,
      totalRevenue: Number(item.totalRevenue.toFixed(2)),
      totalSales: item.totalSales
    };
    for (const profile of profiles) {
      point[profile.id] = Number((item.profileRevenues[profile.id] || 0).toFixed(2));
    }
    return point;
  });

  return points.slice(-10);
}

function buildConsolidatedSummary(profiles: DashboardSummary[]): ConsolidatedSummary {
  const totals = profiles.reduce<DashboardSummary["totals"]>(
    (acc, profile) => {
      acc.revenue += profile.totals.revenue;
      acc.grossRevenue += profile.totals.grossRevenue;
      acc.subtotal += profile.totals.subtotal;
      acc.discounts += profile.totals.discounts;
      acc.fees += profile.totals.fees;
      acc.stripeFee = (acc.stripeFee || 0) + (profile.totals.stripeFee || 0);
      acc.sales += profile.totals.sales;
      acc.orders += profile.totals.orders;
      acc.albums += profile.totals.albums;
      acc.photos += profile.totals.photos;
      acc.publishedPhotos += profile.totals.publishedPhotos;
      return acc;
    },
    {
      revenue: 0,
      grossRevenue: 0,
      subtotal: 0,
      discounts: 0,
      fees: 0,
      stripeFee: 0,
      sales: 0,
      orders: 0,
      albums: 0,
      photos: 0,
      publishedPhotos: 0,
      avgOrder: 0,
      conversion: 0
    }
  );

  totals.avgOrder = totals.sales ? totals.grossRevenue / totals.sales : 0;
  totals.conversion = totals.publishedPhotos ? (totals.photos / totals.publishedPhotos) * 100 : 0;

  return {
    currency: "USD",
    totals,
    trend: buildConsolidatedTrend(profiles),
    profiles: profiles.map((profile) => ({
      id: profile.id,
      label: profile.label,
      color: profile.color,
      photographer: profile.profile.name,
      revenue: profile.totals.revenue,
      grossRevenue: profile.totals.grossRevenue,
      sales: profile.totals.sales,
      orders: profile.totals.orders,
      photos: profile.totals.photos,
      avgOrder: profile.totals.avgOrder
    }))
  };
}

export async function getLumepicDashboard(limit: number = 500, bypassCache = false): Promise<DashboardPayload> {
  const configs = getProfileConfigs();
  const updatedAt = new Date().toISOString();

  if (!configs.length) {
    const profile = {
      ...demoSummary,
      updatedAt,
      warning: "Modo demo: agrega LUMEPIC_PHOTOGRAPHER_TOKEN para conectar datos reales."
    };

    return {
      profiles: [profile],
      consolidated: buildConsolidatedSummary([profile]),
      updatedAt,
      source: "demo",
      warning: profile.warning
    };
  }

  const profiles = await Promise.all(configs.map((config) => getLumepicSummaryForProfile(config, limit, bypassCache)));
  const warnings = profiles.map((profile) => profile.warning).filter(Boolean);

  return {
    profiles,
    consolidated: buildConsolidatedSummary(profiles),
    updatedAt,
    source: profiles.some((profile) => profile.source === "live") ? "live" : "demo",
    warning: warnings.length ? warnings.join(" ") : undefined
  };
}

export async function getLumepicSummary(): Promise<DashboardSummary> {
  const dashboard = await getLumepicDashboard();
  return dashboard.profiles[0] || demoSummary;
}
