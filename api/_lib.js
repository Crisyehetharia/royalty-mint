"use strict";
/**
 * RoyaltyMint backend shared library — Vercel serverless, CommonJS,
 * zero external dependencies (Node built-ins only: crypto + global fetch).
 *
 * On-chain facts mirrored from js/app.js + program/src/lib.rs:
 *  - Market (AMM) program: EFvMwgUTVZ9bFQQGfWuM21QBYsNnT56jjKhtYBmkyBa9 (devnet)
 *  - Pool state account: 128 bytes, layout
 *      magic "RMPOOL01" @0..8 | mint @8..40 | creator @40..72
 *      sol_reserve u64le @72 | token_reserve u64le @80
 *      virtual_sol u64le @88 | decimals u8 @96 | bump u8 @97 | pad @98..128
 *  - Pool PDA seeds ["pool", mint], vault PDA seeds ["vault", mint].
 *  - Price (SOL per whole token) = (virtual_sol + sol_reserve) / token_reserve
 *    with reserves converted from lamports / raw units.
 */
const crypto = require("crypto");

const MARKET_PROGRAM_ID = "EFvMwgUTVZ9bFQQGfWuM21QBYsNnT56jjKhtYBmkyBa9";
const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const GENESIS_MINT = "BrDDHqB4DhFS9XT88ZxwQQz9XW4c5FG9RDmauPbYoA59"; // devnet
const LAMPORTS_PER_SOL = 1_000_000_000;
const RPC_TIMEOUT_MS = 9000;

const NETWORKS = {
  devnet: {
    key: "devnet",
    rpc: process.env.SOLANA_DEVNET_RPC || "https://api.devnet.solana.com",
    explorerSuffix: "?cluster=devnet",
    isMainnet: false,
    marketDeployed: true,
  },
  mainnet: {
    key: "mainnet",
    rpc: process.env.SOLANA_MAINNET_RPC || "https://api.mainnet-beta.solana.com",
    explorerSuffix: "",
    isMainnet: true,
    // Market program is devnet-only until the post-Colosseum mainnet deploy.
    marketDeployed: false,
  },
};

function getNetwork(req, body) {
  const q = getQuery(req);
  const raw = String((body && body.network) || q.network || "devnet").toLowerCase();
  if (raw === "mainnet" || raw === "mainnet-beta") return NETWORKS.mainnet;
  if (raw === "devnet") return NETWORKS.devnet;
  throw httpError(400, "invalid_network", "network must be 'devnet' or 'mainnet'.");
}

/* ---------------- errors ---------------- */
function httpError(status, code, message) {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  return e;
}
function friendlyRpcError(e) {
  const msg = String((e && e.message) || e || "");
  if (/429|too many requests|rate.?limit/i.test(msg))
    return httpError(503, "rpc_rate_limited", "Solana RPC is rate-limiting us right now. Wait a few seconds and retry.");
  if (/timeout|timed out|abort/i.test(msg))
    return httpError(504, "rpc_timeout", "Solana RPC timed out. Please retry in a few seconds.");
  if (/fetch failed|network|econn|socket|ENOTFOUND/i.test(msg))
    return httpError(503, "rpc_unreachable", "Could not reach Solana RPC. Please retry in a few seconds.");
  return httpError(502, "rpc_error", "Solana RPC returned an error. Please retry in a few seconds.");
}

/* ---------------- base58 ---------------- */
const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B58_INDEX = new Map([...B58_ALPHABET].map((c, i) => [c, i]));

function base58Decode(str) {
  if (typeof str !== "string" || str.length === 0) throw new Error("empty base58 string");
  let zeros = 0;
  while (zeros < str.length && str[zeros] === "1") zeros++;
  // BigInt accumulation — inputs here are <= 88 chars (signatures), fine.
  let n = 0n;
  for (const ch of str) {
    const v = B58_INDEX.get(ch);
    if (v === undefined) throw new Error("invalid base58 character: " + ch);
    n = n * 58n + BigInt(v);
  }
  const body = [];
  while (n > 0n) { body.unshift(Number(n & 0xffn)); n >>= 8n; }
  return Buffer.from([...new Array(zeros).fill(0), ...body]);
}
function base58Encode(buf) {
  const bytes = Buffer.from(buf);
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) { out = B58_ALPHABET[Number(n % 58n)] + out; n /= 58n; }
  return "1".repeat(zeros) + out;
}

/** Validate a Solana public key string; returns raw 32-byte Buffer. */
function parsePubkey(value, field) {
  const name = field || "address";
  if (typeof value !== "string" || !value.trim())
    throw httpError(400, "invalid_pubkey", `${name} is required and must be a base58 Solana address.`);
  let raw;
  try { raw = base58Decode(value.trim()); }
  catch { throw httpError(400, "invalid_pubkey", `${name} is not valid base58.`); }
  if (raw.length !== 32)
    throw httpError(400, "invalid_pubkey", `${name} must decode to 32 bytes (got ${raw.length}). Paste the full address.`);
  // Canonical re-encode check rejects non-canonical encodings.
  if (base58Encode(raw) !== value.trim())
    throw httpError(400, "invalid_pubkey", `${name} is not a canonical base58 address.`);
  return raw;
}
const isValidPubkey = (v) => { try { parsePubkey(v); return true; } catch { return false; } };

/* ---------------- PDA derivation (no web3.js) ----------------
   PDA = sha256(seeds || bump || programId || "ProgramDerivedAddress"),
   bump searched 255..0 until the hash is NOT on the ed25519 curve. */
const ED_P = (1n << 255n) - 19n;
const ED_D = (-121665n * modInv(121666n, ED_P)) % ED_P; // curve constant d
function modInv(a, p) {
  let [oldR, r] = [((a % p) + p) % p, p];
  let [oldS, s] = [1n, 0n];
  while (r !== 0n) {
    const q = oldR / r;
    [oldR, r] = [r, oldR - q * r];
    [oldS, s] = [s, oldS - q * s];
  }
  return ((oldS % p) + p) % p;
}
function modPow(base, exp, p) {
  let result = 1n, b = ((base % p) + p) % p, e = exp;
  while (e > 0n) { if (e & 1n) result = (result * b) % p; b = (b * b) % p; e >>= 1n; }
  return result;
}
/** True if the 32-byte compressed point lies on ed25519 (i.e. NOT a PDA). */
function isOnCurve(bytes) {
  // y = little-endian with sign bit masked; x^2 = (y^2-1)/(d*y^2+1)
  const buf = Buffer.from(bytes);
  const sign = (buf[31] & 0x80) !== 0;
  buf[31] &= 0x7f;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(buf[i]);
  if (y >= ED_P) return false; // non-canonical y
  const y2 = (y * y) % ED_P;
  const u = (y2 - 1n + ED_P) % ED_P;
  const v = (ED_D * y2 + 1n) % ED_P;
  if (v === 0n) return false;
  const x2 = (u * modInv(v, ED_P)) % ED_P;
  if (x2 === 0n) return !sign; // x=0 with sign bit set is invalid
  // Legendre symbol: x2 is a quadratic residue iff x2^((p-1)/2) == 1
  return modPow(x2, (ED_P - 1n) / 2n, ED_P) === 1n;
}
function findProgramAddress(seeds, programIdB58) {
  const programId = parsePubkey(programIdB58, "programId");
  for (let bump = 255; bump >= 0; bump--) {
    const hash = crypto.createHash("sha256")
      .update(Buffer.concat([...seeds, Buffer.from([bump]), programId,
        Buffer.from("ProgramDerivedAddress", "utf8")]))
      .digest();
    if (!isOnCurve(hash)) return { address: base58Encode(hash), bump };
  }
  throw new Error("unable to find a viable program address bump");
}
function poolPdas(mintB58) {
  const mint = parsePubkey(mintB58, "mint");
  const pool = findProgramAddress([Buffer.from("pool"), mint], MARKET_PROGRAM_ID);
  const vault = findProgramAddress([Buffer.from("vault"), mint], MARKET_PROGRAM_ID);
  return { pool: pool.address, poolBump: pool.bump, vault: vault.address, vaultBump: vault.bump };
}

/* ---------------- RPC ---------------- */
let rpcId = 0;
async function rpc(network, method, params) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error("RPC timeout")), RPC_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(network.rpc, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params: params || [] }),
      signal: ctrl.signal,
    });
  } catch (e) {
    throw friendlyRpcError(e);
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 429) throw friendlyRpcError(new Error("429 rate limit"));
  if (!res.ok) throw friendlyRpcError(new Error("RPC HTTP " + res.status));
  let json;
  try { json = await res.json(); }
  catch { throw httpError(502, "rpc_error", "Solana RPC returned a malformed response."); }
  if (json.error) {
    const err = friendlyRpcError(new Error(json.error.message || "RPC error"));
    err.rpcCode = json.error.code;
    throw err;
  }
  return json.result;
}
const rpcAccount = async (network, address) => {
  const r = await rpc(network, "getAccountInfo", [address, { encoding: "base64", commitment: "confirmed" }]);
  return r && r.value ? r.value : null;
};
async function rpcMultipleAccounts(network, addresses) {
  const out = [];
  for (let i = 0; i < addresses.length; i += 100) {
    const chunk = addresses.slice(i, i + 100);
    const r = await rpc(network, "getMultipleAccounts", [chunk, { encoding: "base64", commitment: "confirmed" }]);
    out.push(...((r && r.value) || chunk.map(() => null)));
  }
  return out;
}
const accountData = (info) =>
  info && Array.isArray(info.data) ? Buffer.from(info.data[0], "base64") : null;

/* ---------------- pool + mint parsing ---------------- */
function readU64le(buf, off) { return buf.readBigUInt64LE(off); }
const u64ToUi = (raw, decimals) => Number(raw) / 10 ** decimals;

function parsePoolState(data, poolAddress) {
  if (!data || data.length < 128) return null;
  if (data.subarray(0, 8).toString("utf8") !== "RMPOOL01") return null;
  const mint = base58Encode(data.subarray(8, 40));
  const creator = base58Encode(data.subarray(40, 72));
  const decimals = data[96];
  const solReserveLamports = readU64le(data, 72);
  const tokenReserveRaw = readU64le(data, 80);
  const virtualSolLamports = readU64le(data, 88);
  const solReserve = Number(solReserveLamports) / LAMPORTS_PER_SOL;
  const virtualSol = Number(virtualSolLamports) / LAMPORTS_PER_SOL;
  const tokenReserve = u64ToUi(tokenReserveRaw, decimals);
  const priceSol = tokenReserve > 0 ? (virtualSol + solReserve) / tokenReserve : null;
  let vault = null;
  try { vault = poolPdas(mint).vault; } catch { /* keep null */ }
  return {
    mint, creator,
    pool: poolAddress || null,
    vault,
    decimals,
    bump: data[97],
    solReserveLamports: solReserveLamports.toString(),
    tokenReserveRaw: tokenReserveRaw.toString(),
    virtualSolLamports: virtualSolLamports.toString(),
    solReserve, tokenReserve, virtualSol,
    liquiditySol: solReserve,
    priceSol,
  };
}

/** All global pools = every 128-byte account owned by the market program. */
async function fetchGlobalPools(network) {
  if (!network.marketDeployed) return { pools: [], source: null };
  const accounts = await rpc(network, "getProgramAccounts", [
    MARKET_PROGRAM_ID,
    { encoding: "base64", commitment: "confirmed", filters: [{ dataSize: 128 }] },
  ]);
  const pools = (accounts || [])
    .map((a) => parsePoolState(accountData(a.account), a.pubkey))
    .filter(Boolean);
  return { pools, source: "getProgramAccounts" };
}

/* Token-2022 mint layout:
   base (82): mintAuthority COption @0 (tag u32 + 32), supply u64 @36,
              decimals u8 @44, isInitialized u8 @45, freezeAuthority COption @46
   extensions (if len > 82): padding to 165, accountType u8 @165 (=1 mint),
              TLV from 166: type u16le, length u16le, value[length]
   Extension types: 1 TransferFeeConfig, 18 MetadataPointer, 19 TokenMetadata */
const EXT = { TransferFeeConfig: 1, TransferFeeAmount: 2, MetadataPointer: 18, TokenMetadata: 19 };
function parseExtensions(data) {
  const exts = new Map();
  if (!data || data.length <= 166) return exts;
  let off = 166;
  while (off + 4 <= data.length) {
    const type = data.readUInt16LE(off);
    const len = data.readUInt16LE(off + 2);
    if (type === 0) break; // Uninitialized = padding
    const value = data.subarray(off + 4, off + 4 + len);
    if (value.length < len) break; // truncated — stop, keep what parsed
    exts.set(type, value);
    off += 4 + len;
  }
  return exts;
}
const optPubkey = (buf, off) => {
  // OptionalNonZeroPubkey: all-zero = None
  const slice = buf.subarray(off, off + 32);
  return slice.every((b) => b === 0) ? null : base58Encode(slice);
};
const coptionPubkey = (buf, off) =>
  buf.readUInt32LE(off) === 0 ? null : base58Encode(buf.subarray(off + 4, off + 36));

function parseTransferFeeConfig(v) {
  // authority(32) withdrawAuthority(32) withheld u64, then older/newer
  // { epoch u64, maximumFee u64, basisPoints u16 } (18 bytes each) = 108 total
  if (!v || v.length < 108) return null;
  const fee = (off) => ({
    epoch: readU64le(v, off).toString(),
    maximumFeeRaw: readU64le(v, off + 8).toString(),
    basisPoints: v.readUInt16LE(off + 16),
  });
  const newer = fee(90);
  return {
    transferFeeConfigAuthority: optPubkey(v, 0),
    withdrawWithheldAuthority: optPubkey(v, 32),
    withheldAmountRaw: readU64le(v, 64).toString(),
    olderTransferFee: fee(72),
    newerTransferFee: newer,
    feeBps: newer.basisPoints,
    feePct: newer.basisPoints / 100,
  };
}
function parseTokenMetadata(v) {
  // updateAuthority(32) mint(32) name/symbol/uri: u32le len + utf8,
  // additionalMetadata: u32le count, then key/value strings.
  if (!v || v.length < 64) return null;
  let off = 64;
  const readStr = () => {
    if (off + 4 > v.length) throw new Error("truncated metadata");
    const len = v.readUInt32LE(off); off += 4;
    if (off + len > v.length) throw new Error("truncated metadata string");
    const s = v.subarray(off, off + len).toString("utf8"); off += len;
    return s;
  };
  try {
    const name = readStr(), symbol = readStr(), uri = readStr();
    const additional = {};
    if (off + 4 <= v.length) {
      const count = v.readUInt32LE(off); off += 4;
      for (let i = 0; i < count; i++) { const k = readStr(); additional[k] = readStr(); }
    }
    return { updateAuthority: optPubkey(v, 0), name, symbol, uri, additionalMetadata: additional };
  } catch { return null; }
}
function parseMintAccount(data, owner) {
  if (!data || data.length < 82) return null;
  const decimals = data[44];
  const supplyRaw = readU64le(data, 36);
  const exts = parseExtensions(data);
  const feeConfig = parseTransferFeeConfig(exts.get(EXT.TransferFeeConfig));
  const metadata = parseTokenMetadata(exts.get(EXT.TokenMetadata));
  const mp = exts.get(EXT.MetadataPointer);
  const withheldRaw = feeConfig ? BigInt(feeConfig.withheldAmountRaw) : null;
  return {
    owner: owner || null,
    isToken2022: owner === TOKEN_2022_PROGRAM_ID,
    mintAuthority: coptionPubkey(data, 0),
    freezeAuthority: coptionPubkey(data, 46),
    supplyRaw: supplyRaw.toString(),
    supply: u64ToUi(supplyRaw, decimals),
    decimals,
    isInitialized: data[45] === 1,
    name: metadata ? metadata.name : null,
    symbol: metadata ? metadata.symbol : null,
    uri: metadata ? metadata.uri : null,
    description: metadata && metadata.additionalMetadata
      ? (metadata.additionalMetadata.description || null) : null,
    metadataUpdateAuthority: metadata ? metadata.updateAuthority : null,
    metadataPointer: mp && mp.length >= 64
      ? { authority: optPubkey(mp, 0), metadataAddress: optPubkey(mp, 32) } : null,
    feeConfig: feeConfig ? {
      ...feeConfig,
      withheldAmount: u64ToUi(withheldRaw, decimals),
      maximumFee: u64ToUi(BigInt(feeConfig.newerTransferFee.maximumFeeRaw), decimals),
    } : null,
  };
}
/** Token account: mint(32) owner(32) amount u64@64 ... extensions TLV@166 */
function parseTokenAccount(data) {
  if (!data || data.length < 72) return null;
  const exts = parseExtensions(data);
  const feeAmt = exts.get(EXT.TransferFeeAmount);
  return {
    mint: base58Encode(data.subarray(0, 32)),
    owner: base58Encode(data.subarray(32, 64)),
    amountRaw: readU64le(data, 64).toString(),
    withheldAmountRaw: feeAmt && feeAmt.length >= 8 ? readU64le(feeAmt, 0).toString() : null,
  };
}

/* ---------------- HTTP plumbing (Vercel req/res + local mocks) ---------------- */
function getQuery(req) {
  if (req.query && typeof req.query === "object") return req.query;
  try {
    const u = new URL(req.url || "/", "http://localhost");
    return Object.fromEntries(u.searchParams.entries());
  } catch { return {}; }
}
function getParam(req, name, segmentIndexFromEnd) {
  const q = getQuery(req);
  if (q[name]) return q[name];
  try {
    const parts = new URL(req.url || "/", "http://localhost").pathname.split("/").filter(Boolean);
    const v = parts[parts.length - (segmentIndexFromEnd || 1)];
    return v ? decodeURIComponent(v) : null;
  } catch { return null; }
}
async function readBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === "string") {
      if (!req.body.trim()) return {};
      try { return JSON.parse(req.body); }
      catch { throw httpError(400, "invalid_json", "Request body must be valid JSON."); }
    }
    if (Buffer.isBuffer(req.body)) {
      try { return JSON.parse(req.body.toString("utf8") || "{}"); }
      catch { throw httpError(400, "invalid_json", "Request body must be valid JSON."); }
    }
    return req.body;
  }
  if (typeof req.on !== "function") return {};
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) throw httpError(413, "body_too_large", "Request body too large (max 64 KB).");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return {};
  try { return JSON.parse(text); }
  catch { throw httpError(400, "invalid_json", "Request body must be valid JSON."); }
}
function clientIp(req) {
  const h = req.headers || {};
  const fwd = h["x-forwarded-for"];
  if (fwd) return String(fwd).split(",")[0].trim();
  return h["x-real-ip"] || (req.socket && req.socket.remoteAddress) || "unknown";
}

/* In-memory rate limit per IP. NOTE: per serverless instance only —
   a hard global limit needs Redis/DB (see docs/backend.md). */
const rateBuckets = globalThis.__rmRateBuckets || (globalThis.__rmRateBuckets = new Map());
function rateLimit(req, { limit = 60, windowMs = 60_000, bucket = "default" } = {}) {
  const key = bucket + ":" + clientIp(req);
  const now = Date.now();
  let entry = rateBuckets.get(key);
  if (!entry || now - entry.start >= windowMs) {
    entry = { start: now, count: 0 };
    rateBuckets.set(key, entry);
  }
  entry.count++;
  if (rateBuckets.size > 5000) { // opportunistic sweep, bounds memory
    for (const [k, v] of rateBuckets) if (now - v.start >= windowMs) rateBuckets.delete(k);
  }
  if (entry.count > limit) {
    const retryAfter = Math.max(1, Math.ceil((entry.start + windowMs - now) / 1000));
    const e = httpError(429, "rate_limited", `Too many requests. Retry in ${retryAfter}s.`);
    e.retryAfter = retryAfter;
    throw e;
  }
  return { remaining: limit - entry.count, resetAt: entry.start + windowMs };
}

function setCors(req, res) {
  const origin = process.env.CORS_ORIGIN || "*";
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Max-Age", "86400");
  if (origin !== "*") res.setHeader("Vary", "Origin");
}
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  if (typeof res.end === "function") res.end(body);
  return payload;
}
function sendError(res, e) {
  const status = e && e.status ? e.status : 500;
  if (e && e.retryAfter) res.setHeader("Retry-After", String(e.retryAfter));
  if (status >= 500 && !(e && e.code)) console.error("[royaltymint-api]", e);
  return sendJson(res, status, {
    ok: false,
    error: {
      code: (e && e.code) || "internal_error",
      message: status === 500 && !(e && e.code)
        ? "Internal server error." : String((e && e.message) || "Request failed."),
    },
  });
}

/**
 * Wrap a handler: CORS + OPTIONS + method guard + rate limit + error JSON.
 * handler(req, res, ctx) returns payload object (sent as 200 {ok:true,...})
 * or sends its own response and returns undefined.
 */
function withApi({ methods = ["GET"], rate = { limit: 60, windowMs: 60_000, bucket: "read" } } = {}, handler) {
  return async function apiHandler(req, res) {
    setCors(req, res);
    if (req.method === "OPTIONS") { res.statusCode = 204; res.end(); return; }
    try {
      if (!methods.includes(req.method)) {
        res.setHeader("Allow", methods.concat("OPTIONS").join(", "));
        throw httpError(405, "method_not_allowed", `Method ${req.method} not allowed. Use ${methods.join(" or ")}.`);
      }
      if (rate) rateLimit(req, rate);
      const body = req.method === "POST" ? await readBody(req) : {};
      const payload = await handler(req, res, { body, query: getQuery(req) });
      if (payload !== undefined && !res.writableEnded)
        sendJson(res, 200, { ok: true, ...payload });
    } catch (e) {
      if (!res.writableEnded) sendError(res, e);
    }
  };
}

const explorerAddress = (network, addr) =>
  `https://explorer.solana.com/address/${addr}${network.explorerSuffix}`;
const explorerTx = (network, sig) =>
  `https://explorer.solana.com/tx/${sig}${network.explorerSuffix}`;

/** Bounded-concurrency map (public RPC 429s on wide fan-out). */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

module.exports = {
  MARKET_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, GENESIS_MINT,
  LAMPORTS_PER_SOL, RPC_TIMEOUT_MS, NETWORKS, getNetwork,
  httpError, friendlyRpcError,
  base58Decode, base58Encode, parsePubkey, isValidPubkey,
  findProgramAddress, isOnCurve, poolPdas,
  rpc, rpcAccount, rpcMultipleAccounts, accountData,
  parsePoolState, fetchGlobalPools, parseMintAccount, parseTokenAccount,
  getQuery, getParam, readBody, clientIp, rateLimit,
  setCors, sendJson, sendError, withApi,
  explorerAddress, explorerTx, mapLimit,
};
