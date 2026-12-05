"use strict"

// MUST stay the first import, see the comment at the top of sw-shim.js.
import { resolveMissingGeocodes } from "./sw-shim.js"
import utils from "../../assets/javascripts/utils.js"
import servicesHelper from "../../assets/javascripts/services.js"

const browser = globalThis.browser ?? globalThis.chrome
const isChrome = browser.runtime.getBrowserInfo === undefined

// ---------------------------------------------------------------------------
// Install / update
// ---------------------------------------------------------------------------

browser.runtime.onInstalled.addListener(async details => {
  if (details.previousVersion != browser.runtime.getManifest().version) {
    // ^Used to prevent this running when debugging with auto-reload
    if (details.reason == "install") {
      if (!(await utils.getOptions())) {
        await servicesHelper.initDefaults()
      }
    } else if (details.reason == "update") {
      await servicesHelper.processUpdate()
    }
  }
})

// ---------------------------------------------------------------------------
// Per-tab state
//
// true  == always redirect in this tab
// false == never redirect in this tab (bypass)
// undefined == follow the options for each service
//
// A Manifest V3 service worker is shut down when idle, so the state lives in
// storage.session instead of a plain variable.
// ---------------------------------------------------------------------------

const memoryState = {} // fallback for browsers without storage.session
let stateLock = Promise.resolve()

async function loadTabState() {
  if (browser.storage.session) {
    const result = await browser.storage.session.get("tabIdRedirects")
    return result.tabIdRedirects ?? {}
  }
  return memoryState
}

async function getTabState(tabId) {
  await stateLock
  return (await loadTabState())[tabId]
}

function setTabState(tabId, value) {
  const run = stateLock.then(async () => {
    const state = await loadTabState()
    if (value === undefined) delete state[tabId]
    else state[tabId] = value
    if (browser.storage.session) await browser.storage.session.set({ tabIdRedirects: state })
  })
  stateLock = run.catch(() => {})
  return run
}

// tab that opened a new tab -> used as the "origin" of its first navigation
const openers = new Map()
// URLs opened in a new tab that must not be redirected ("Redirect to original", "Bypass")
const pendingBypass = new Set()

// ---------------------------------------------------------------------------
// Redirect helpers
// ---------------------------------------------------------------------------

let readyPromise
/**
 * services.js loads the options and the config asynchronously. After the service
 * worker is started again we have to wait until that has finished.
 */
function ensureReady() {
  readyPromise ??= servicesHelper
    .redirectAsync(new URL("https://libredirect.invalid/"), "other", null, null, false, false)
    .catch(() => {})
  return readyPromise
}

/**
 * Wraps servicesHelper.redirect(). Some rewrites (Google Maps -> OpenStreetMap)
 * need geocoding results that cannot be fetched synchronously, see sw-shim.js.
 */
async function computeRedirect(url, type, originUrl, documentUrl, incognito, forceRedirection) {
  await ensureReady()
  let result
  for (let pass = 0; pass < 3; pass++) {
    // rewrite() modifies url.searchParams, so every pass gets a fresh copy
    result = servicesHelper.redirect(new URL(url.href), type, originUrl, documentUrl, incognito, forceRedirection)
    if (!(await resolveMissingGeocodes())) break
  }
  return result
}

function toHttpUrl(value) {
  try {
    const url = new URL(value)
    return /^https?:$/.test(url.protocol) ? url : undefined
  } catch {
    return undefined
  }
}

async function getFrameUrl(tabId, frameId) {
  try {
    const frame = await browser.webNavigation.getFrame({ tabId, frameId })
    return toHttpUrl(frame?.url)
  } catch {
    return undefined
  }
}

async function getActiveTab() {
  const [tab] = await browser.tabs.query({ active: true, lastFocusedWindow: true })
  return tab
}

/** Navigate an existing tab. The tab state is stored first so the new navigation already sees it. */
async function openInTab(tabId, newUrl, state) {
  await setTabState(tabId, state)
  await browser.tabs.update(tabId, { url: newUrl })
}

async function openInNewTab(newUrl, state) {
  if (state === false) {
    try {
      pendingBypass.add(new URL(newUrl).href)
    } catch {}
  }
  await browser.tabs.create({ url: newUrl })
}

// ---------------------------------------------------------------------------
// Navigation handling (replaces the blocking webRequest listener of MV2)
// ---------------------------------------------------------------------------

async function navigate(details, target) {
  if (details.frameId === 0) {
    await browser.tabs.update(details.tabId, { url: target })
  } else {
    await browser.scripting.executeScript({
      target: { tabId: details.tabId, frameIds: [details.frameId] },
      func: u => location.replace(u),
      args: [target],
    })
  }
}

async function handleNavigation(details, committed = false) {
  try {
    if (details.tabId < 0) return
    const url = new URL(details.url)
    const isMainFrame = details.frameId === 0

    if (isMainFrame && !committed && pendingBypass.delete(url.href)) {
      await setTabState(details.tabId, false)
      return
    }

    await ensureReady()

    const tabState = await getTabState(details.tabId)
    // if url is previously bypassed
    if (tabState === false) return

    // Bypass embeds from excepted urls
    let parentUrl
    if (!isMainFrame) {
      parentUrl = await getFrameUrl(details.tabId, details.parentFrameId)
      if (parentUrl && servicesHelper.isException(parentUrl)) return
    }

    if (servicesHelper.isException(url)) {
      if (isMainFrame) {
        console.log(`Bypassing ${details.tabId} ${url}`)
        await setTabState(details.tabId, false)
      }
      return
    }

    const tab = await browser.tabs.get(details.tabId).catch(() => undefined)
    const incognito = tab?.incognito ?? false

    // webNavigation does not report who started a navigation. For the main frame the
    // page that is currently shown in the tab (or the tab that opened this one) is used.
    let originUrl
    let documentUrl
    if (isMainFrame) {
      if (!committed) {
        originUrl = toHttpUrl(tab?.url)
        if (!originUrl && openers.has(details.tabId)) {
          const source = await browser.tabs.get(openers.get(details.tabId)).catch(() => undefined)
          originUrl = toHttpUrl(source?.url)
        }
        openers.delete(details.tabId)
      }
    } else {
      originUrl = parentUrl
      documentUrl = parentUrl
    }

    let newUrl = await computeRedirect(
      url,
      isMainFrame ? "main_frame" : "sub_frame",
      originUrl,
      documentUrl,
      incognito,
      tabState
    )

    if (
      (newUrl && newUrl.startsWith("https://no-instance.libredirect.invalid")) ||
      (!newUrl && url.href.startsWith("https://no-instance.libredirect.invalid"))
    ) {
      if (!isMainFrame) return
      const noInstanceUrl = newUrl ? new URL(newUrl) : url
      const params = new URLSearchParams({
        message: "no_instance",
        url: new URL(noInstanceUrl.searchParams.get("url")).href,
        frontend: noInstanceUrl.searchParams.get("frontend"),
      })
      await browser.tabs.update(details.tabId, {
        url: browser.runtime.getURL(`pages/messages/index.html?${params.toString()}`),
      })
      return
    }

    if (!newUrl && url.href.match(/^https?:\/{2}(.*\.)?libredirect\.invalid.*/)) {
      if (!isMainFrame) return
      const params = new URLSearchParams({
        message: "disabled",
        url: url.href,
      })
      await browser.tabs.update(details.tabId, {
        url: browser.runtime.getURL(`pages/messages/index.html?${params.toString()}`),
      })
      return
    }

    if (newUrl === "CANCEL") {
      // MV3 cannot cancel a request, so the navigation is replaced by an empty page
      console.log(`Cancelling ${url}`)
      await navigate(details, "about:blank")
      return
    }
    if (newUrl === "BYPASSTAB") {
      if (isMainFrame) {
        console.log(`Bypassing ${details.tabId} ${url}`)
        await setTabState(details.tabId, false)
      }
      return
    }
    if (newUrl) {
      console.log("Redirecting", details.url, "=>", newUrl)
      await navigate(details, newUrl)
    }
  } catch (error) {
    console.error("LibRedirect: failed to handle navigation", details, error)
  }
}

const httpFilter = { url: [{ schemes: ["http", "https"] }] }

browser.webNavigation.onCreatedNavigationTarget.addListener(details => {
  openers.set(details.tabId, details.sourceTabId)
})

// Main frame: redirect before the page is requested.
browser.webNavigation.onBeforeNavigate.addListener(details => {
  if (details.frameId === 0) handleNavigation(details)
}, httpFilter)

// Frames (embeds), and main frame navigations that ended up somewhere else because of a
// server redirect (for example link shorteners). Frames cannot be redirected before they
// are loaded, so the committed frame is replaced.
browser.webNavigation.onCommitted.addListener(details => {
  if (details.frameId !== 0 || details.transitionQualifiers?.includes("server_redirect")) {
    handleNavigation(details, true)
  }
}, httpFilter)

browser.tabs.onRemoved.addListener(async tabId => {
  openers.delete(tabId)
  if ((await getTabState(tabId)) !== undefined) {
    await setTabState(tabId, undefined)
    console.log(`Removed tab ${tabId} from tabIdRedirects`)
  }
})

browser.runtime.onMessage.addListener((request, _sender, sendResponse) => {
  if (!request || request.target === "offscreen") return
  if (request.message == "reverse" || request.message == "redirect") {
    setTabState(request.tabId, request.message == "redirect").then(() => sendResponse({ ok: true }))
    return true // keep the channel open for the async response
  }
})

// ---------------------------------------------------------------------------
// Clipboard
// ---------------------------------------------------------------------------

let creatingOffscreen
async function ensureOffscreenDocument() {
  if (creatingOffscreen) return creatingOffscreen
  creatingOffscreen = browser.offscreen
    .createDocument({
      url: "pages/offscreen/offscreen.html",
      reasons: ["CLIPBOARD"],
      justification: "Copy the original link to the clipboard",
    })
    .catch(error => {
      // already open
      if (!String(error?.message ?? error).includes("single offscreen")) throw error
    })
    .finally(() => (creatingOffscreen = undefined))
  return creatingOffscreen
}

async function copyToClipboard(text) {
  if (browser.offscreen) {
    await ensureOffscreenDocument()
    await browser.runtime.sendMessage({ target: "offscreen", type: "copy", text })
  } else {
    await navigator.clipboard.writeText(text)
  }
}

async function copyRaw(url) {
  const newUrl = await servicesHelper.reverse(url)
  if (newUrl) await copyToClipboard(newUrl)
}

// ---------------------------------------------------------------------------
// Actions shared by keyboard shortcuts and context menus
// ---------------------------------------------------------------------------

async function switchInstanceInTab(tab) {
  if (!tab?.url) return
  const newUrl = await servicesHelper.switchInstance(new URL(tab.url))
  if (newUrl) await browser.tabs.update(tab.id, { url: newUrl })
}

async function copyRawOfTab(tab) {
  if (tab?.url) await copyRaw(new URL(tab.url))
}

async function redirectTab(tab) {
  if (!tab?.url) return
  const newUrl = await computeRedirect(new URL(tab.url), "main_frame", null, null, false, true)
  if (newUrl) await openInTab(tab.id, newUrl, true)
}

async function reverseTab(tab) {
  if (!tab?.url) return
  const newUrl = await servicesHelper.reverse(new URL(tab.url))
  if (newUrl) await openInTab(tab.id, newUrl, false)
}

// ---------------------------------------------------------------------------
// Keyboard shortcuts (not available on Android)
// ---------------------------------------------------------------------------

if (browser.commands) {
  browser.commands.onCommand.addListener(async command => {
    try {
      const tab = await getActiveTab()
      switch (command) {
        case "switchInstance":
          return await switchInstanceInTab(tab)
        case "copyRaw":
          return await copyRawOfTab(tab)
        case "redirect":
          return await redirectTab(tab)
        case "reverse":
          return await reverseTab(tab)
      }
    } catch (error) {
      console.error("LibRedirect: command failed", command, error)
    }
  })
}

// ---------------------------------------------------------------------------
// Context menus (not available on Android)
// ---------------------------------------------------------------------------

browser.runtime.onInstalled.addListener(async () => {
  if (!browser.contextMenus) return
  try {
    const platform = await browser.runtime.getPlatformInfo()
    if (platform.os == "fuchsia" || platform.os == "ios" || platform.os == "android") return

    await browser.contextMenus.removeAll()
    const add = (id, title, contexts) => browser.contextMenus.create({ id, title, contexts })

    add("settingsTab", browser.i18n.getMessage("settings"), ["action"])
    add("switchInstanceTab", browser.i18n.getMessage("switchInstance"), ["action"])
    add("copyReverseTab", "Copy Original", ["action"])
    add("redirectTab", "Redirect", ["action"])
    add("reverseTab", "Redirect To Original", ["action"])

    add("redirectLink", "Redirect", ["link"])
    add("redirectLinkInNewTab", "Redirect In New Tab", ["link"])
    add("reverseLink", "Redirect To Original", ["link"])
    add("reverseLinkInNewTab", "Redirect To Original In New Tab", ["link"])
    add("copyReverseLink", "Copy Original", ["link"])
    add("bypassLink", "Bypass", ["link"])
    add("bypassLinkInNewTab", "Bypass In New Tab", ["link"])

    if (!isChrome) {
      add("redirectBookmark", "Redirect", ["bookmark"])
      add("redirectBookmarkInNewTab", "Redirect In New Tab", ["bookmark"])
      add("reverseBookmark", "Redirect To Original", ["bookmark"])
      add("reverseBookmarkInNewTab", "Redirect To Original In New Tab", ["bookmark"])
      add("copyReverseBookmark", "Copy Original", ["bookmark"])
      add("bypassBookmark", "Bypass", ["bookmark"])
      add("bypassBookmarkInNewTab", "Bypass In New Tab", ["bookmark"])
    }
  } catch (error) {
    console.error("LibRedirect: failed to create context menus", error)
  }
})

async function handleMenuClick(info, clickedTab) {
  const currentTab = async () => clickedTab ?? (await getActiveTab())

  switch (info.menuItemId) {
    case "settingsTab":
      await browser.runtime.openOptionsPage()
      return
    case "switchInstanceTab":
      return await switchInstanceInTab(await currentTab())
    case "copyReverseTab":
      return await copyRawOfTab(await currentTab())
    case "reverseTab":
      return await reverseTab(await currentTab())
    case "redirectTab":
      return await redirectTab(await currentTab())

    case "copyReverseLink":
      return await copyRaw(new URL(info.linkUrl))
    case "redirectLink":
    case "redirectLinkInNewTab": {
      const newUrl = await computeRedirect(new URL(info.linkUrl), "main_frame", null, null, false, true)
      if (!newUrl) return
      if (info.menuItemId == "redirectLink") await browser.tabs.update({ url: newUrl })
      else await openInNewTab(newUrl, true)
      return
    }
    case "reverseLink":
    case "reverseLinkInNewTab": {
      const newUrl = await servicesHelper.reverse(new URL(info.linkUrl))
      if (!newUrl) return
      if (info.menuItemId == "reverseLink") await openInTab((await currentTab()).id, newUrl, false)
      else await openInNewTab(newUrl, false)
      return
    }
    case "bypassLink":
    case "bypassLinkInNewTab": {
      const target = new URL(info.linkUrl).href
      if (info.menuItemId == "bypassLink") await openInTab((await currentTab()).id, target, false)
      else await openInNewTab(target, false)
      return
    }

    case "copyReverseBookmark": {
      const [bookmark] = await browser.bookmarks.get(info.bookmarkId)
      return await copyRaw(new URL(bookmark.url))
    }
    case "redirectBookmark":
    case "redirectBookmarkInNewTab": {
      const [bookmark] = await browser.bookmarks.get(info.bookmarkId)
      const newUrl = await computeRedirect(new URL(bookmark.url), "main_frame", null, null, false, true)
      if (!newUrl) return
      if (info.menuItemId == "redirectBookmark") await browser.tabs.update({ url: newUrl })
      else await openInNewTab(newUrl, true)
      return
    }
    case "reverseBookmark":
    case "reverseBookmarkInNewTab": {
      const [bookmark] = await browser.bookmarks.get(info.bookmarkId)
      const newUrl = await servicesHelper.reverse(new URL(bookmark.url))
      if (!newUrl) return
      if (info.menuItemId == "reverseBookmark") await openInTab((await currentTab()).id, newUrl, false)
      else await openInNewTab(newUrl, false)
      return
    }
    case "bypassBookmark":
    case "bypassBookmarkInNewTab": {
      const [bookmark] = await browser.bookmarks.get(info.bookmarkId)
      const target = new URL(bookmark.url).href
      if (info.menuItemId == "bypassBookmark") await openInTab((await currentTab()).id, target, false)
      else await openInNewTab(target, false)
      return
    }
  }
}

if (browser.contextMenus) {
  browser.contextMenus.onClicked.addListener(async (info, tab) => {
    try {
      await handleMenuClick(info, tab)
    } catch (error) {
      console.error("LibRedirect: context menu action failed", info.menuItemId, error)
    }
  })
}
