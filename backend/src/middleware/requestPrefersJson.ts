import type { Request } from "express";

const JSON_MEDIA_TYPE = "application/json";

/**
 * Browser navigations send `Accept: text/html,...`, while the frontend API
 * client always sends `Accept: application/json`. Routes that normally answer
 * with a redirect use this to hand the target URL to the client instead, so the
 * client can navigate after an authenticated background request.
 */
export function requestPrefersJson(request: Request): boolean {
  const accept = request.get?.("accept") ?? "";
  return accept.toLowerCase().includes(JSON_MEDIA_TYPE);
}
