import { RateLimiter } from "limiter";
import { ClientID } from "../core/Schemas";

// Generous on purpose: one click can send a batch (ships dealt out over
// several ports go one intent per ship), and anything beyond this is
// silently dropped. Still far below what would strain the server.
const INTENTS_PER_SECOND = 40;
const INTENTS_PER_MINUTE = 600;
const MAX_INTENT_SIZE = 2000;
// Each rejoin makes the server serialise and send the whole turn history, so
// an unlimited stream of them is a cheap way to bury a worker.
const REJOINS_PER_MINUTE = 5;
const TOTAL_BYTES = 5 * 1024 * 1024; // 5MB per client
// A lobby config may carry a custom map (hundreds of KB) and is not stored in
// turn history, so it has its own size cap and does not eat the byte budget.
const MAX_LOBBY_CONFIG_SIZE = 1024 * 1024;
export type RateLimitResult = "ok" | "limit" | "kick";

interface ClientBucket {
  perSecond: RateLimiter;
  perMinute: RateLimiter;
  rejoinPerMinute: RateLimiter;
  totalBytes: number;
}

export class ClientMsgRateLimiter {
  private buckets = new Map<ClientID, ClientBucket>();

  check(clientID: ClientID, type: string, bytes: number): RateLimitResult {
    const bucket = this.getOrCreate(clientID);

    if (type === "lobby_config") {
      if (bytes > MAX_LOBBY_CONFIG_SIZE) return "kick";
      if (
        !bucket.perSecond.tryRemoveTokens(1) ||
        !bucket.perMinute.tryRemoveTokens(1)
      ) {
        return "limit";
      }
      return "ok";
    }

    bucket.totalBytes += bytes;

    if (bucket.totalBytes >= TOTAL_BYTES) return "kick";

    if (type === "intent") {
      // Intents are stored in turn history for the duration of the game, so
      // oversized intents would accumulate and fill up server RAM.
      // Intents are also sent to all players, so it increase outgoing
      // data.
      // Intents should never be larger than MAX_INTENT_SIZE, so we assume the client is malicious.
      if (bytes > MAX_INTENT_SIZE) {
        return "kick";
      }
      if (
        !bucket.perSecond.tryRemoveTokens(1) ||
        !bucket.perMinute.tryRemoveTokens(1)
      ) {
        return "limit";
      }
    }

    if (type === "rejoin" && !bucket.rejoinPerMinute.tryRemoveTokens(1)) {
      return "limit";
    }

    return "ok";
  }

  private getOrCreate(clientID: ClientID): ClientBucket {
    const existing = this.buckets.get(clientID);
    if (existing) {
      return existing;
    }
    const bucket = {
      perSecond: new RateLimiter({
        tokensPerInterval: INTENTS_PER_SECOND,
        interval: "second",
      }),
      perMinute: new RateLimiter({
        tokensPerInterval: INTENTS_PER_MINUTE,
        interval: "minute",
      }),
      rejoinPerMinute: new RateLimiter({
        tokensPerInterval: REJOINS_PER_MINUTE,
        interval: "minute",
      }),
      totalBytes: 0,
    };
    this.buckets.set(clientID, bucket);
    return bucket;
  }
}
