// Offscreen document (Chromium only). A Manifest V3 service worker has no DOM and
// therefore cannot access the clipboard, so background.js asks this page to do it.

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== "offscreen" || message.type !== "copy") return

  const textarea = document.createElement("textarea")
  textarea.value = message.text
  document.body.appendChild(textarea)
  textarea.select()

  let ok = false
  try {
    ok = document.execCommand("copy")
  } catch {}

  textarea.remove()
  sendResponse({ ok })
})
