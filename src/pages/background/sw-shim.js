// Compatibility shim that lets the legacy (Manifest V2 era) helper modules
// utils.js and services.js run inside a Manifest V3 service worker.
//
// IMPORTANT: this module must be the FIRST import of background.js, because it
// has to run before utils.js / services.js are evaluated.
//
// 1. Service workers have no `window`. utils.js and services.js do
//    `window.browser = window.browser || window.chrome` at load time.
// 2. Service workers have no XMLHttpRequest. utils.addressToLatLng() uses a
//    *synchronous* XHR to the OSM Nominatim API. Synchronous network access is
//    impossible here, so we provide a replacement that answers from a cache.
//    When a response is not cached yet, it records the URL and throws (the
//    caller already catches that and returns `{}`). background.js then calls
//    resolveMissingGeocodes() to fetch the missing URLs asynchronously and runs
//    the redirect computation again, this time with the data in the cache.

if (typeof globalThis.window === "undefined") globalThis.window = globalThis

const GEO_CACHE_LIMIT = 200
const geoCache = new Map()
const geoMissing = new Set()

class CachedSyncXMLHttpRequest {
  open(_method, url) {
    this.url = String(url)
  }

  send() {
    const cached = geoCache.get(this.url)
    if (cached === undefined) {
      geoMissing.add(this.url)
      throw new Error("Response not cached yet")
    }
    this.status = 200
    this.responseText = cached
  }
}

if (typeof globalThis.XMLHttpRequest === "undefined") globalThis.XMLHttpRequest = CachedSyncXMLHttpRequest

/**
 * Fetches every URL that a previous redirect computation asked for but that was
 * not cached yet.
 * @returns {Promise<boolean>} true if something was fetched (so the caller should retry)
 */
export async function resolveMissingGeocodes() {
  if (geoMissing.size === 0) return false
  const urls = [...geoMissing]
  geoMissing.clear()
  await Promise.all(
    urls.map(async url => {
      let body = "[]" // an empty result, so a failed lookup is not retried forever
      try {
        const response = await fetch(url)
        if (response.ok) body = await response.text()
      } catch {}
      if (geoCache.size >= GEO_CACHE_LIMIT) geoCache.delete(geoCache.keys().next().value)
      geoCache.set(url, body)
    })
  )
  return true
}
