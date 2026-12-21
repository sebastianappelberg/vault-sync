import { header, type Http } from "./http";

// Keep only the timestamp, in memory. A conditional poll may omit the header.
export class KeyExpiry {
  private expires?: number;
  private warned?: number;

  observe(http: Http): Http {
    return async request => {
      const response = await http(request);
      const raw = header(response, "GitHub-Authentication-Token-Expiration");
      if (raw && /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?(?: UTC|Z|[+-]\d\d:\d\d)$/.test(raw)) {
        const time = Date.parse(raw.replace(" UTC", "Z").replace(" ", "T"));
        if (Number.isFinite(time)) this.expires = time;
      }
      return response;
    };
  }

  warning(once = false, now = Date.now()) {
    const time = this.expires;
    if (time === undefined || time - now > 14 * 86400000 || (once && this.warned === time)) return;
    if (once) this.warned = time;
    return "Sync key " + (time <= now ? "expired" : "expires") + " on " +
      new Date(time).toISOString().slice(0, 10) + " UTC. Renew it in Forge Vault Sync settings.";
  }
}
