import postgres from "postgres";
import { reconcileBitcoinMainnetDepositsOnce } from "./bitcoin-deposit-settlement.js";

const DATABASE_URL = Bun.env.DATABASE_URL || "";
const OBSERVER_URL = (Bun.env.MAINNET_OBSERVER_URL || "").replace(/\/$/, "");
const OBSERVER_TOKEN = Bun.env.MAINNET_OBSERVER_TOKEN || "";
let sql;
let started = false;

function db() {
  if (!DATABASE_URL) throw new Error("DATABASE_URL is not configured");
  if (!sql) sql = postgres(DATABASE_URL, { max: 2, idle_timeout: 20, connect_timeout: 10 });
  return sql;
}

function validateEvent(ev) {
  if (!ev || typeof ev !== "object") return false;
  if (!/^[0-9a-f]{64}$/.test(ev.txid || "")) return false;
  if (!Number.isSafeInteger(ev.vout) || ev.vout < 0 || ev.vout > 0xffffffff) return false;
  if (!["confirming", "confirmed_observation", "reorged"].includes(ev.state)) return false;
  if (!Number.isSafeInteger(ev.confirmations) || ev.confirmations < 0) return false;
  if (typeof ev.proof_verified !== "boolean") return false;
  if (ev.block_hash && !/^[0-9a-f]{64}$/.test(ev.block_hash)) return false;
  if (ev.block_height !== undefined && (!Number.isSafeInteger(ev.block_height) || ev.block_height < 0)) return false;
  if (ev.amount_satoshis !== undefined && (!Number.isSafeInteger(ev.amount_satoshis) || ev.amount_satoshis <= 0)) return false;
  if (ev.script_pub_key !== undefined && !/^(?:[0-9a-f]{2})+$/.test(ev.script_pub_key)) return false;
  if (!ev.observed_at || !Number.isFinite(Date.parse(ev.observed_at))) return false;
  if (ev.state === "confirmed_observation" &&
      (!ev.proof_verified || !ev.block_hash || ev.block_height === undefined ||
       ev.amount_satoshis === undefined || !ev.script_pub_key)) return false;
  return true;
}

async function mirrorEvent(client, ev) {
  const observedAt = new Date(ev.observed_at);
  await client`
    INSERT INTO bitcoin_mainnet_observations
      (txid, output_index, state, block_hash, block_height, confirmations,
       amount_satoshis, script_pub_key, proof_verified, source_observed_at, raw_event, mirrored_at)
    VALUES
      (${ev.txid}, ${ev.vout}, ${ev.state}, ${ev.block_hash || null},
       ${ev.block_height ?? null}, ${ev.confirmations}, ${ev.amount_satoshis ?? null},
       ${ev.script_pub_key || null}, ${ev.proof_verified}, ${observedAt},
       ${client.json(ev)}, now())
    ON CONFLICT (txid, output_index) DO UPDATE SET
      state = EXCLUDED.state,
      block_hash = EXCLUDED.block_hash,
      block_height = EXCLUDED.block_height,
      confirmations = EXCLUDED.confirmations,
      amount_satoshis = EXCLUDED.amount_satoshis,
      script_pub_key = EXCLUDED.script_pub_key,
      proof_verified = EXCLUDED.proof_verified,
      source_observed_at = EXCLUDED.source_observed_at,
      raw_event = EXCLUDED.raw_event,
      mirrored_at = now()
    WHERE EXCLUDED.source_observed_at >= bitcoin_mainnet_observations.source_observed_at
  `;
}

export async function syncBitcoinMainnetObservationsOnce() {
  if (!OBSERVER_URL || !OBSERVER_TOKEN) throw new Error("MAINNET_OBSERVER_URL and MAINNET_OBSERVER_TOKEN are required");
  const response = await fetch(OBSERVER_URL + "/bridge/btc/events", {
    headers: { authorization: "Bearer " + OBSERVER_TOKEN, accept: "application/json" },
    signal: AbortSignal.timeout(20000)
  });
  if (!response.ok) throw new Error("Bitcoin observer events endpoint returned HTTP " + response.status);
  const payload = await response.json();
  if (!payload || !Array.isArray(payload.events) || payload.events.length > 10000) {
    throw new Error("Bitcoin observer returned an invalid or oversized event list");
  }
  const events = payload.events;
  if (events.some((ev) => !validateEvent(ev))) {
    throw new Error("Bitcoin observer event failed schema validation; no events mirrored");
  }
  const client = db();
  let mirrored = 0;
  await client.begin(async tx => {
    for (const ev of events) {
      await mirrorEvent(tx, ev);
      mirrored++;
    }
  });
  const settlement = await reconcileBitcoinMainnetDepositsOnce();
  return { received: events.length, mirrored, settlement };
}

export function startBitcoinMainnetObservationSync() {
  if (started) return;
  started = true;
  if (!OBSERVER_URL || !OBSERVER_TOKEN) {
    console.warn("Bitcoin Mainnet observation mirror disabled: observer URL/token are not configured");
    return;
  }
  (async () => {
    let delay = 15000;
    for (;;) {
      try {
        const result = await syncBitcoinMainnetObservationsOnce();
        if (result.received > 0) {
          console.log("Bitcoin Mainnet observer events mirrored to PostgreSQL:", result);
        }
        delay = 60000;
      } catch (error) {
        console.warn("Bitcoin Mainnet observer sync deferred:", error?.message || String(error));
        delay = Math.min(Math.max(delay * 2, 30000), 300000);
      }
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  })();
}
