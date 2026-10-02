import type { NextFunction, Request, Response } from "express";

// Security headers for every response of the Node servers (app shell, assets,
// localapi). nginx passes upstream headers through, which also covers the
// locations that set their own add_header (nginx does not inherit those).
//
// Deliberately no script CSP: the client loads its bundle, workers and maps
// from CDN_BASE and talks to Turnstile, Stripe and Discord, so a script policy
// needs its own test round in a real browser. frame-ancestors alone already
// stops other sites from framing the game (clickjacking). CrazyGames stays
// allowed because the client ships its SDK (src/client/CrazyGamesSDK.ts).
export const FRAME_ANCESTORS =
  "frame-ancestors 'self' https://crazygames.com https://*.crazygames.com";

export function securityHeaders(
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Content-Security-Policy", FRAME_ANCESTORS);
  next();
}
