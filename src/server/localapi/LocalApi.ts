import { timingSafeEqual } from "crypto";
import express, { type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import fs from "fs";
import { importJWK, jwtVerify } from "jose";
import path from "path";
import cosmeticsRaw from "resources/cosmetics/cosmetics.json";
import {
  CosmeticsSchema,
  isUnlockComplete,
  type CosmeticStats,
} from "../../core/CosmeticSchemas";
import { securityHeaders } from "../SecurityHeaders";
import {
  ClansStore,
  isValidClanTag,
  memberActionAllowed,
  normalizeDiscordUrl,
} from "./clans";
import { GamesStore } from "./games";
import { createSigner } from "./keys";
import { MapsStore } from "./maps";
import { AccountStore, type Account } from "./store";

// The cosmetics catalog is bundled from the repo (single source of truth for
// both the served /cosmetics.json and the flare computation below). Parse once
// at startup so a malformed catalog fails loudly rather than silently granting
// nothing. Free items (no `unlock`) are granted to everyone; task-locked items
// are granted once the player's stats satisfy the task.
const cosmetics = CosmeticsSchema.parse(cosmeticsRaw);

function computeFlares(stats: CosmeticStats): string[] {
  const flares: string[] = [];
  for (const [name, p] of Object.entries(cosmetics.patterns)) {
    if (!p.unlock || isUnlockComplete(p.unlock, stats)) {
      flares.push(`pattern:${name}`);
    }
  }
  for (const byName of Object.values(cosmetics.effects ?? {})) {
    for (const [name, e] of Object.entries(byName ?? {})) {
      if (!e.unlock || isUnlockComplete(e.unlock, stats)) {
        flares.push(`effect:${name}`);
      }
    }
  }
  return flares;
}

// Identify an avatar's real image type from its magic bytes — we never trust the
// declared data-URL mime. Returns null for anything that isn't PNG/JPEG/WebP.
function detectImageExt(buf: Buffer): "png" | "jpg" | "webp" | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return "png";
  }
  if (
    buf.length >= 3 &&
    buf[0] === 0xff &&
    buf[1] === 0xd8 &&
    buf[2] === 0xff
  ) {
    return "jpg";
  }
  if (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "webp";
  }
  return null;
}

function avatarMime(ext: string): string {
  return ext === "png"
    ? "image/png"
    : ext === "webp"
      ? "image/webp"
      : "image/jpeg";
}

// Self-hosted replacement for the closed-source auth API. Serves email/password
// accounts, JWT issuance/refresh (cookie-based) and JWKS, all under /localapi so
// nginx can route it same-origin. Deliberately dependency-free (JSON store +
// crypto.scrypt + jose). Leaderboard/clans endpoints come in later stages.

const PORT = parseInt(process.env.LOCALAPI_PORT ?? "8090", 10);
const DOMAIN = process.env.DOMAIN ?? "localhost";
// All persistent localapi state lives under LOCALAPI_DATA_DIR (default /data).
// This directory MUST be backed by a persistent volume in production: accounts
// AND the JWT signing key live here, so a fresh dir on every redeploy wipes all
// accounts ("account not found") and invalidates every session (logs everyone
// out). See `VOLUME /data` in the Dockerfile. For a local run outside Docker,
// set LOCALAPI_DATA_DIR=./data.
const DATA_DIR = process.env.LOCALAPI_DATA_DIR ?? "/data";
const DB_PATH = process.env.LOCALAPI_DB_PATH ?? `${DATA_DIR}/accounts.json`;
const GAMES_PATH = process.env.LOCALAPI_GAMES_PATH ?? `${DATA_DIR}/games.json`;
const KEY_PATH =
  process.env.LOCALAPI_KEY_PATH ?? `${DATA_DIR}/jwt-ed25519.json`;
const CLANS_PATH = process.env.LOCALAPI_CLANS_PATH ?? `${DATA_DIR}/clans.json`;
const MAPS_PATH = process.env.LOCALAPI_MAPS_PATH ?? `${DATA_DIR}/maps.json`;
// Profile pictures: one small file per account under this dir. Bounded storage
// (one image per account, each capped below), safe to keep on the same volume.
const AVATARS_DIR = process.env.LOCALAPI_AVATARS_DIR ?? `${DATA_DIR}/avatars`;
// Input caps (defence against abuse / unbounded storage). The body parsers
// enforce byte limits too; these give clear, early rejections.
const MAX_EMAIL_LENGTH = 254; // RFC 5321 practical max
const MAX_AVATAR_BYTES = 64 * 1024; // 64 KB decoded — a 128×128 image is far less
// Shared secret the game server sends when archiving finished games. Matches
// ServerEnv.apiKey() (process.env.API_KEY). When unset ("") the check is a
// no-op, matching the game server which also sends "".
const API_KEY = process.env.API_KEY ?? "";
const ISSUER =
  process.env.LOCALAPI_ISSUER ??
  (DOMAIN === "localhost"
    ? `http://localhost:${PORT}/localapi`
    : `https://${DOMAIN}/localapi`);
const AUDIENCE = process.env.LOCALAPI_AUDIENCE ?? DOMAIN;
const JWT_TTL_SECONDS = 60 * 60; // 1h; client refreshes ~3min before expiry
const SESSION_MAX_AGE = 60 * 60 * 24 * 30; // 30d
const COOKIE_NAME = "cf_session";
const COOKIE_PATH = "/localapi";

function getCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return undefined;
}

function isSecure(req: Request): boolean {
  return (
    req.secure ||
    (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0] ===
      "https"
  );
}

function setSessionCookie(res: Response, token: string, secure: boolean): void {
  const attrs = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    "HttpOnly",
    `Path=${COOKIE_PATH}`,
    "SameSite=Lax",
    `Max-Age=${SESSION_MAX_AGE}`,
  ];
  if (secure) attrs.push("Secure");
  res.setHeader("Set-Cookie", attrs.join("; "));
}

function clearSessionCookie(res: Response, secure: boolean): void {
  const attrs = [
    `${COOKIE_NAME}=`,
    "HttpOnly",
    `Path=${COOKIE_PATH}`,
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (secure) attrs.push("Secure");
  res.setHeader("Set-Cookie", attrs.join("; "));
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD_LENGTH = 8;

// Brute-force guard per email (not per IP: IPs are cheap to rotate). After
// LOGIN_MAX_FAILS wrong passwords within LOGIN_WINDOW_MS the email is locked
// until the window has passed. A correct login clears the counter.
const LOGIN_MAX_FAILS = 10;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const loginFails = new Map<string, number[]>();

function loginLocked(email: string, now = Date.now()): boolean {
  const key = email.trim().toLowerCase();
  const recent = (loginFails.get(key) ?? []).filter(
    (t) => now - t < LOGIN_WINDOW_MS,
  );
  if (recent.length) loginFails.set(key, recent);
  else loginFails.delete(key);
  return recent.length >= LOGIN_MAX_FAILS;
}

function loginFailed(email: string, now = Date.now()): void {
  const key = email.trim().toLowerCase();
  const list = loginFails.get(key) ?? [];
  list.push(now);
  loginFails.set(key, list.slice(-LOGIN_MAX_FAILS));
  // Bound memory: drop the oldest entries if someone sprays many emails.
  if (loginFails.size > 50_000) {
    const first = loginFails.keys().next().value;
    if (first !== undefined) loginFails.delete(first);
  }
}

// Requests that come straight from this container (the game server's archive
// call) rather than through nginx, which always sets X-Real-IP.
function isInternalRequest(req: Request): boolean {
  const remote = req.socket.remoteAddress ?? "";
  return (
    ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remote) &&
    req.headers["x-real-ip"] === undefined &&
    req.headers["x-forwarded-for"] === undefined
  );
}

function sameSecret(given: unknown, expected: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Per-IP limits on top of the per-email guard. JSON error bodies match the
// rest of the API.
const limiter = (windowMs: number, limit: number) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "rate_limited" },
  });

async function main() {
  const store = new AccountStore(DB_PATH);
  const games = new GamesStore(GAMES_PATH, store);
  const clanStore = new ClansStore(CLANS_PATH);
  const mapsStore = new MapsStore(MAPS_PATH);
  const signer = await createSigner(KEY_PATH);
  const verifyKey = await importJWK(signer.publicJwk, "EdDSA");

  const issueToken = (account: Account) =>
    signer.sign({
      userId: account.id,
      issuer: ISSUER,
      audience: AUDIENCE,
      ttlSeconds: JWT_TTL_SECONDS,
      role: account.role,
    });

  const avatarUrl = (account: Account): string | undefined =>
    account.avatar
      ? `/localapi/users/${account.publicId}/avatar?v=${
          Date.parse(account.avatar.updatedAt) || 0
        }`
      : undefined;

  const userMe = (account: Account) => {
    const stats = games.statsFor(account.publicId);
    return {
      user: { email: account.email },
      player: {
        publicId: account.publicId,
        adfree: false,
        // Ownership flares derived from the cosmetics catalog: free items +
        // task-locked items the player's stats have unlocked.
        flares: computeFlares(stats),
        stats,
        avatarUrl: avatarUrl(account),
        achievements: { singleplayerMap: [] as never[] },
        friends: [] as string[],
        clans: clanStore.clansForPlayer(account.publicId),
        clanRequests: clanStore.requestsForPlayer(account.publicId),
        subscription: null,
      },
    };
  };

  const app = express();
  app.set("trust proxy", 3);
  app.use(securityHeaders);
  // Auth: generous for real players (shared IPs), tight for password guessing
  // and account spam. Writes: everything that changes stored data.
  const loginLimit = limiter(15 * 60 * 1000, 30);
  const registerLimit = limiter(60 * 60 * 1000, 10);
  const writeLimit = limiter(60 * 1000, 60);
  // Auth bodies are tiny; game archive payloads (full turn logs) are large, so
  // parse per-route rather than globally.
  const jsonSmall = express.json({ limit: "16kb" });
  // Avatar uploads: a base64 data URL. Capped well below MAX_AVATAR_BYTES*~1.4
  // (base64 overhead) so an oversized upload is rejected by the parser first.
  const jsonMedium = express.json({ limit: "256kb" });
  const jsonLarge = express.json({ limit: "64mb" });
  // A published map carries its paint grid (base64). Worst case 512×512 ≈ 350 KB;
  // 1 MB leaves headroom for the JSON envelope.
  const jsonMaps = express.json({ limit: "1mb" });

  const r = express.Router();
  // Writes (anything that changes stored data) share one per-IP limit. Auth has
  // its own limits; game ingestion comes from the game server itself.
  r.use((req, res, next) => {
    if (
      req.method === "GET" ||
      req.method === "HEAD" ||
      req.path.startsWith("/auth/") ||
      req.path.startsWith("/game/")
    )
      return next();
    return writeLimit(req, res, next);
  });

  r.get("/.well-known/jwks.json", (_req, res) => {
    res.json({ keys: [signer.publicJwk] });
  });

  // Cosmetics catalog (patterns + effects). Static; served here so the client's
  // fetchCosmetics() (`${apiBase}/cosmetics.json`) resolves same-origin.
  r.get("/cosmetics.json", (_req, res) => {
    res.json(cosmeticsRaw);
  });

  r.post("/auth/register", registerLimit, jsonSmall, async (req, res) => {
    const { email, password } = req.body ?? {};
    if (typeof email !== "string" || typeof password !== "string") {
      return res.status(400).json({ error: "email_and_password_required" });
    }
    if (
      email.trim().length > MAX_EMAIL_LENGTH ||
      !EMAIL_RE.test(email.trim())
    ) {
      return res.status(400).json({ error: "invalid_email" });
    }
    if (password.length < MIN_PASSWORD_LENGTH || password.length > 200) {
      return res.status(400).json({ error: "invalid_password" });
    }
    let account: Account;
    try {
      account = await store.register(email, password);
    } catch {
      return res.status(409).json({ error: "email_taken" });
    }
    const session = store.createSession(account);
    setSessionCookie(res, session, isSecure(req));
    res.json({ jwt: await issueToken(account), expiresIn: JWT_TTL_SECONDS });
  });

  r.post("/auth/login", loginLimit, jsonSmall, async (req, res) => {
    const { email, password } = req.body ?? {};
    if (typeof email !== "string" || typeof password !== "string") {
      return res.status(400).json({ error: "email_and_password_required" });
    }
    if (email.length > MAX_EMAIL_LENGTH || password.length > 200) {
      return res.status(401).json({ error: "invalid_credentials" });
    }
    if (loginLocked(email)) {
      return res.status(429).json({ error: "rate_limited" });
    }
    const account = await store.verifyLogin(email, password);
    if (!account) {
      loginFailed(email);
      return res.status(401).json({ error: "invalid_credentials" });
    }
    loginFails.delete(email.trim().toLowerCase());
    const session = store.createSession(account);
    setSessionCookie(res, session, isSecure(req));
    res.json({ jwt: await issueToken(account), expiresIn: JWT_TTL_SECONDS });
  });

  r.post("/auth/refresh", async (req, res) => {
    const session = getCookie(req, COOKIE_NAME);
    const account = session ? store.findBySession(session) : undefined;
    if (!account) {
      return res.status(401).json({ error: "no_session" });
    }
    res.json({ jwt: await issueToken(account), expiresIn: JWT_TTL_SECONDS });
  });

  r.post("/auth/logout", (req, res) => {
    const session = getCookie(req, COOKIE_NAME);
    if (session) store.removeSession(session);
    clearSessionCookie(res, isSecure(req));
    res.json({ ok: true });
  });

  r.get("/users/@me", async (req, res) => {
    const auth = req.headers.authorization;
    if (!auth?.startsWith("Bearer ")) {
      return res.status(401).json({ error: "unauthorized" });
    }
    try {
      const { payload } = await jwtVerify(auth.slice(7), verifyKey, {
        issuer: ISSUER,
        audience: AUDIENCE,
      });
      // sub is base64url(uuid); look up by decoding is unnecessary — we store
      // the account by its raw uuid, and the token was minted from it.
      const account = store.findById(uuidFromSub(payload.sub));
      if (!account) return res.status(401).json({ error: "unknown_user" });
      res.json(userMe(account));
    } catch {
      return res.status(401).json({ error: "invalid_token" });
    }
  });

  // ---- Profile pictures (avatars) -------------------------------------------

  // Upload/replace the caller's avatar. Body { image: <data URL> }. The image is
  // validated by magic bytes (not the declared mime), size-capped, and written
  // as the single per-account file (any prior file is removed) — bounded storage.
  r.post("/users/@me/avatar", jsonMedium, async (req, res) => {
    const account = await authedAccount(req);
    if (!account) return res.status(401).json({ error: "unauthorized" });
    const image = (req.body ?? {}).image;
    if (typeof image !== "string") {
      return res.status(400).json({ error: "invalid_image" });
    }
    const m = /^data:image\/(?:png|jpe?g|webp);base64,([A-Za-z0-9+/=]+)$/.exec(
      image,
    );
    if (!m) return res.status(400).json({ error: "invalid_image" });
    const buf = Buffer.from(m[1], "base64");
    if (buf.length === 0 || buf.length > MAX_AVATAR_BYTES) {
      return res.status(413).json({ error: "image_too_large" });
    }
    const ext = detectImageExt(buf);
    if (!ext) return res.status(400).json({ error: "invalid_image" });
    try {
      fs.mkdirSync(AVATARS_DIR, { recursive: true });
      // Keep exactly one file per account: drop any prior other-extension file.
      for (const e of ["png", "jpg", "webp"]) {
        if (e !== ext) {
          try {
            fs.rmSync(path.join(AVATARS_DIR, `${account.publicId}.${e}`));
          } catch {
            /* not present */
          }
        }
      }
      fs.writeFileSync(
        path.join(AVATARS_DIR, `${account.publicId}.${ext}`),
        buf,
        { mode: 0o644 },
      );
      store.setAvatar(account, ext);
    } catch (e) {
      console.error("avatar write failed", e);
      return res.status(500).json({ error: "failed" });
    }
    res.json({ avatarUrl: avatarUrl(account) });
  });

  r.delete("/users/@me/avatar", async (req, res) => {
    const account = await authedAccount(req);
    if (!account) return res.status(401).json({ error: "unauthorized" });
    if (account.avatar) {
      try {
        fs.rmSync(
          path.join(AVATARS_DIR, `${account.publicId}.${account.avatar.ext}`),
        );
      } catch {
        /* already gone */
      }
      store.clearAvatar(account);
    }
    res.json({ ok: true });
  });

  // Public: serve a player's avatar image (used by userMe.player.avatarUrl).
  r.get("/users/:publicId/avatar", (req, res) => {
    const publicId = req.params.publicId;
    if (!/^[0-9A-Za-z]{1,16}$/.test(publicId)) return res.status(404).end();
    const account = store.findByPublicId(publicId);
    if (!account?.avatar) return res.status(404).end();
    const file = path.join(AVATARS_DIR, `${publicId}.${account.avatar.ext}`);
    if (!fs.existsSync(file)) return res.status(404).end();
    res.setHeader("Content-Type", avatarMime(account.avatar.ext));
    res.setHeader("Cache-Control", "public, max-age=300");
    fs.createReadStream(file).pipe(res);
  });

  // Game-result ingestion from the game server's archive() call. Results feed
  // stats, leaderboard and cosmetic unlocks, so outsiders must not post them:
  // with API_KEY set the key is required, without it only calls from inside
  // the container are accepted (nginx marks every outside request with
  // X-Real-IP). Body includes full turn logs -> large limit. GET is
  // intentionally unsupported (we don't store replays here).
  r.post("/game/:id", jsonLarge, (req, res) => {
    const allowed = API_KEY
      ? sameSecret(req.headers["x-api-key"], API_KEY)
      : isInternalRequest(req);
    if (!allowed) {
      return res.status(401).json({ error: "unauthorized" });
    }
    try {
      games.ingest(req.body);
    } catch (e) {
      console.error("game ingest failed", e);
    }
    res.json({ ok: true });
  });

  r.get("/game/:id", (_req, res) => {
    res.status(404).json({ error: "not_found" });
  });

  r.get("/leaderboard/ranked", (req, res) => {
    const page = parseInt(String(req.query.page ?? "1"), 10) || 1;
    res.json(games.leaderboard(page));
  });

  r.get("/player/:id", (req, res) => {
    const profile = games.playerProfile(req.params.id);
    if (!profile) return res.status(404).json({ error: "not_found" });
    res.json(profile);
  });

  r.get("/public/player/:publicId/games", (req, res) => {
    const cursor =
      typeof req.query.cursor === "string" ? req.query.cursor : undefined;
    res.json(games.playerGames(req.params.publicId, cursor));
  });

  // ---- Clans ----------------------------------------------------------------

  // Resolve the caller's account from the Bearer JWT (null if unauthenticated).
  const authedAccount = async (req: Request): Promise<Account | null> => {
    const auth = req.headers.authorization;
    if (!auth?.startsWith("Bearer ")) return null;
    try {
      const { payload } = await jwtVerify(auth.slice(7), verifyKey, {
        issuer: ISSUER,
        audience: AUDIENCE,
      });
      return store.findById(uuidFromSub(payload.sub)) ?? null;
    } catch {
      return null;
    }
  };

  const parsePage = (v: unknown) =>
    Math.max(1, parseInt(String(v ?? "1"), 10) || 1);
  const parseLimit = (v: unknown) =>
    Math.min(50, Math.max(1, parseInt(String(v ?? "20"), 10) || 20));

  // Public existence probe (uppercased tag in the route, per the client).
  r.get("/public/clan/:tag/exists", (req, res) => {
    if (clanStore.findByTag(req.params.tag))
      return res.status(200).json({ exists: true });
    return res.status(404).json({ exists: false });
  });

  // Clan leaderboard: not aggregated on this self-hosted instance yet.
  r.get("/public/clans/leaderboard", (_req, res) => {
    const now = new Date().toISOString();
    res.json({ start: now, end: now, clans: [], total: 0 });
  });

  // Browse clans.
  r.get("/clans", (req, res) => {
    const search =
      typeof req.query.search === "string" ? req.query.search : undefined;
    res.json(
      clanStore.browse(
        search,
        parsePage(req.query.page),
        parseLimit(req.query.limit),
      ),
    );
  });

  // Create a clan (auth). Body { tag, name }; the creator becomes leader.
  r.post("/clans", jsonSmall, async (req, res) => {
    const account = await authedAccount(req);
    if (!account) return res.status(401).json({ error: "unauthorized" });
    const { tag, name } = req.body ?? {};
    if (typeof tag !== "string" || !isValidClanTag(tag))
      return res.status(400).json({ error: "invalid_tag" });
    if (typeof name !== "string" || name.trim().length === 0)
      return res.status(400).json({ error: "invalid_name" });
    if (clanStore.findByTag(tag))
      return res.status(409).json({ error: "tag_taken", message: "tag taken" });
    const clan = clanStore.create(tag, name, account.publicId);
    res.json(clanStore.info(clan));
  });

  const membersResponse = (clan: ReturnType<typeof clanStore.findByTag>) => {
    if (!clan) return { results: [], total: 0, page: 1, limit: 0 };
    const rank = (role: string) =>
      role === "leader" ? 0 : role === "officer" ? 1 : 2;
    const results = [...clan.members]
      .sort(
        (a, b) =>
          rank(a.role) - rank(b.role) || a.joinedAt.localeCompare(b.joinedAt),
      )
      .map((m) => ({
        role: m.role,
        joinedAt: m.joinedAt,
        publicId: m.publicId,
      }));
    return {
      results,
      total: results.length,
      page: 1,
      limit: results.length,
      pendingRequests: clan.requests.length,
    };
  };

  // Clan detail / update / disband / members.
  r.get("/clans/:tag", (req, res) => {
    const clan = clanStore.findByTag(req.params.tag);
    if (!clan) return res.status(404).json({ error: "not_found" });
    res.json(clanStore.info(clan));
  });

  r.patch("/clans/:tag", jsonSmall, async (req, res) => {
    const account = await authedAccount(req);
    if (!account) return res.status(401).json({ error: "unauthorized" });
    const clan = clanStore.findByTag(req.params.tag);
    if (!clan) return res.status(404).json({ error: "not_found" });
    const role = clanStore.memberRole(clan, account.publicId);
    if (role !== "leader" && role !== "officer")
      return res.status(403).json({ error: "forbidden" });
    const body = req.body ?? {};
    // Only real Discord invites: the link is rendered as <a href> for everyone
    if (
      body.discordUrl !== undefined &&
      normalizeDiscordUrl(body.discordUrl) === undefined
    ) {
      return res.status(400).json({
        error: "invalid_discord_url",
        message: "Only Discord invite links (discord.gg/...) are allowed",
      });
    }
    clanStore.update(clan, body);
    res.json(clanStore.info(clan));
  });

  r.delete("/clans/:tag", async (req, res) => {
    const account = await authedAccount(req);
    if (!account) return res.status(401).json({ error: "unauthorized" });
    const clan = clanStore.findByTag(req.params.tag);
    if (!clan) return res.status(404).json({ error: "not_found" });
    if (clanStore.memberRole(clan, account.publicId) !== "leader")
      return res.status(403).json({ error: "forbidden" });
    clanStore.disband(clan.tag);
    res.json({ ok: true });
  });

  r.get("/clans/:tag/members", (req, res) => {
    const clan = clanStore.findByTag(req.params.tag);
    if (!clan) return res.status(404).json({ error: "not_found" });
    res.json(membersResponse(clan));
  });

  // Join / leave.
  r.post("/clans/:tag/join", async (req, res) => {
    const account = await authedAccount(req);
    if (!account) return res.status(401).json({ error: "unauthorized" });
    const clan = clanStore.findByTag(req.params.tag);
    if (!clan) return res.status(404).json({ error: "not_found" });
    const result = clanStore.join(clan, account.publicId);
    if (result === "banned")
      return res.status(403).json({ code: "BANNED", reason: null });
    if (result === "already_member")
      return res.status(409).json({ message: "already a member" });
    if (result === "request_pending")
      return res.status(409).json({ message: "request pending" });
    res.json({ status: result });
  });

  r.post("/clans/:tag/leave", async (req, res) => {
    const account = await authedAccount(req);
    if (!account) return res.status(401).json({ error: "unauthorized" });
    const clan = clanStore.findByTag(req.params.tag);
    if (!clan) return res.status(404).json({ error: "not_found" });
    clanStore.leave(clan, account.publicId);
    res.json({ ok: true });
  });

  // Join-request management (leader/officer), plus self-withdraw.
  r.get("/clans/:tag/requests", async (req, res) => {
    const account = await authedAccount(req);
    if (!account) return res.status(401).json({ error: "unauthorized" });
    const clan = clanStore.findByTag(req.params.tag);
    if (!clan) return res.status(404).json({ error: "not_found" });
    const role = clanStore.memberRole(clan, account.publicId);
    if (role !== "leader" && role !== "officer")
      return res.status(403).json({ error: "forbidden" });
    const page = parsePage(req.query.page);
    const limit = parseLimit(req.query.limit);
    const start = (page - 1) * limit;
    res.json({
      results: clan.requests.slice(start, start + limit),
      total: clan.requests.length,
      page,
      limit,
    });
  });

  for (const kind of ["approve", "deny"] as const) {
    r.post(`/clans/:tag/requests/${kind}`, jsonSmall, async (req, res) => {
      const account = await authedAccount(req);
      if (!account) return res.status(401).json({ error: "unauthorized" });
      const clan = clanStore.findByTag(req.params.tag);
      if (!clan) return res.status(404).json({ error: "not_found" });
      const role = clanStore.memberRole(clan, account.publicId);
      if (role !== "leader" && role !== "officer")
        return res.status(403).json({ error: "forbidden" });
      const target = (req.body ?? {}).targetPublicId;
      if (typeof target !== "string")
        return res.status(400).json({ error: "invalid_target" });
      if (kind === "approve") clanStore.approveRequest(clan, target);
      else clanStore.denyRequest(clan, target);
      res.json({ ok: true });
    });
  }

  r.post("/clans/:tag/requests/withdraw", async (req, res) => {
    const account = await authedAccount(req);
    if (!account) return res.status(401).json({ error: "unauthorized" });
    const clan = clanStore.findByTag(req.params.tag);
    if (!clan) return res.status(404).json({ error: "not_found" });
    clanStore.denyRequest(clan, account.publicId);
    res.json({ ok: true });
  });

  // Member actions: kick / promote / demote / transfer.
  const memberAction =
    (kind: "kick" | "promote" | "demote" | "transfer") =>
    async (req: Request<{ tag: string }>, res: Response) => {
      const account = await authedAccount(req);
      if (!account) return res.status(401).json({ error: "unauthorized" });
      const clan = clanStore.findByTag(req.params.tag);
      if (!clan) return res.status(404).json({ error: "not_found" });
      const role = clanStore.memberRole(clan, account.publicId);
      // kick: leader any non-leader, officer only plain members; promote,
      // demote, transfer: leader only. Nobody can kick or demote the leader.
      if (role !== "leader" && role !== "officer")
        return res.status(403).json({ error: "forbidden" });
      const target = (req.body ?? {}).targetPublicId;
      if (typeof target !== "string")
        return res.status(400).json({ error: "invalid_target" });
      const targetRole = clanStore.memberRole(clan, target);
      if (!targetRole) return res.status(404).json({ error: "not_a_member" });
      if (
        !memberActionAllowed(
          kind,
          role,
          targetRole,
          target === account.publicId,
        )
      )
        return res.status(403).json({ error: "forbidden" });
      if (kind === "kick") clanStore.kick(clan, target);
      else if (kind === "promote") clanStore.setRole(clan, target, "officer");
      else if (kind === "demote") clanStore.setRole(clan, target, "member");
      else clanStore.transferLeadership(clan, target);
      res.json({ ok: true });
    };
  r.post("/clans/:tag/kick", jsonSmall, memberAction("kick"));
  r.post("/clans/:tag/promote", jsonSmall, memberAction("promote"));
  r.post("/clans/:tag/demote", jsonSmall, memberAction("demote"));
  r.post("/clans/:tag/transfer", jsonSmall, memberAction("transfer"));

  // Bans + game history: not implemented on this instance → empty responses.
  r.get("/clans/:tag/bans", (_req, res) =>
    res.json({ results: [], total: 0, page: 1, limit: 0 }),
  );
  r.get("/clans/:tag/games", (_req, res) =>
    res.json({ results: [], nextCursor: null }),
  );
  for (const kind of ["ban", "unban"] as const) {
    r.post(`/clans/:tag/${kind}`, jsonSmall, async (_req, res) =>
      res.json({ ok: true }),
    );
  }

  // ---- Community maps -------------------------------------------------------

  const parseSort = (v: unknown): "likes" | "new" =>
    v === "new" ? "new" : "likes";

  // Browse published maps. Public; a Bearer token (optional) fills in likedByMe.
  r.get("/maps", async (req, res) => {
    const viewer = await authedAccount(req);
    res.json(
      mapsStore.browse({
        sort: parseSort(req.query.sort),
        search:
          typeof req.query.search === "string" ? req.query.search : undefined,
        page: parsePage(req.query.page),
        limit: parseLimit(req.query.limit),
        viewerPublicId: viewer?.publicId,
      }),
    );
  });

  // The caller's own published maps. Must precede /maps/:id.
  r.get("/maps/mine", async (req, res) => {
    const account = await authedAccount(req);
    if (!account) return res.status(401).json({ error: "unauthorized" });
    res.json({
      results: mapsStore.mapsForAuthor(account.publicId, account.publicId),
    });
  });

  // Publish a map (auth). Body { name, width, height, paint }.
  r.post("/maps", jsonMaps, async (req, res) => {
    const account = await authedAccount(req);
    if (!account) return res.status(401).json({ error: "unauthorized" });
    try {
      const rec = mapsStore.publish(account.publicId, req.body ?? {});
      res.json(mapsStore.detail(rec, account.publicId));
    } catch (e) {
      const msg = e instanceof Error ? e.message : "invalid";
      if (msg === "too_many")
        return res.status(409).json({ error: "too_many" });
      return res.status(400).json({ error: "invalid_map" });
    }
  });

  // Map detail incl. paint (for playing / adding to your custom maps).
  r.get("/maps/:id", async (req, res) => {
    const viewer = await authedAccount(req);
    const m = mapsStore.get(req.params.id);
    if (!m) return res.status(404).json({ error: "not_found" });
    res.json(mapsStore.detail(m, viewer?.publicId));
  });

  // Delete one of your own maps.
  r.delete("/maps/:id", async (req, res) => {
    const account = await authedAccount(req);
    if (!account) return res.status(401).json({ error: "unauthorized" });
    if (!mapsStore.remove(req.params.id, account.publicId))
      return res.status(404).json({ error: "not_found" });
    res.json({ ok: true });
  });

  // Like / unlike a map. Body { liked: boolean }.
  r.post("/maps/:id/like", jsonSmall, async (req, res) => {
    const account = await authedAccount(req);
    if (!account) return res.status(401).json({ error: "unauthorized" });
    const liked = (req.body ?? {}).liked !== false; // default: like
    const m = mapsStore.setLike(req.params.id, account.publicId, liked);
    if (!m) return res.status(404).json({ error: "not_found" });
    res.json({ likeCount: m.likes.length, likedByMe: liked });
  });

  app.use("/localapi", r);

  app.listen(PORT, () => {
    console.log(`localapi listening on http://localhost:${PORT}`);
    console.log(`  issuer=${ISSUER} audience=${AUDIENCE}`);
    console.log(`  db=${DB_PATH} key=${KEY_PATH}`);
  });
}

// The JWT sub is a base64url-encoded UUID; decode back to the raw uuid used as
// the account id. Kept inline to avoid importing browser-oriented helpers here.
function uuidFromSub(sub: string | undefined): string {
  if (!sub) return "";
  const bytes = Buffer.from(sub, "base64url");
  if (bytes.length !== 16) return "";
  const hex = bytes.toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

main().catch((err) => {
  console.error("localapi failed to start:", err);
  process.exit(1);
});
