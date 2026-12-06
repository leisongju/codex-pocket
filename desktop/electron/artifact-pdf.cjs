const pdfExtension = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/'

async function readArtifactPdfLocation(webContents, url) {
  if (typeof url !== 'string' || !/^pocket-artifact:\/\/cache\/[a-f\d-]+\/[^/]+$/i.test(url)) return null
  const root = webContents?.mainFrame
  if (!root) return null
  const extensionFrames = root.framesInSubtree.filter(frame => frame !== root &&
    (frame.url.startsWith(pdfExtension) || frame.url === ''))
  if (!extensionFrames.length) return null

  // Query only the bundled Chromium PDF reader. Pair the plugin's original URL with
  // the preview file so two PDF tabs in the same main window stay independent.
  const script = '(() => {' +
    'if (!location.href.startsWith(' + JSON.stringify(pdfExtension) + ')) return null;' +
    "const reader = document.querySelector('pdf-viewer')?.shadowRoot;" +
    "if (reader?.querySelector('embed#plugin')?.getAttribute('original-url')?.split('#')[0] !== " + JSON.stringify(url) + ') return null;' +
    "const toolbar = reader.querySelector('viewer-toolbar#toolbar');" +
    'return {page: toolbar?.pageNo, pages: toolbar?.docLength};' +
  '})()'
  let timer
  try {
    const values = await Promise.race([
      Promise.allSettled(extensionFrames.map(frame => frame.executeJavaScript(script))),
      new Promise(resolve => { timer = setTimeout(() => resolve([]), 650); timer.unref() }),
    ])
    return values.find(({ status, value }) => status === 'fulfilled' &&
      Number.isSafeInteger(value?.page) && Number.isSafeInteger(value?.pages) &&
      value.page > 0 && value.page <= value.pages)?.value || null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

module.exports = { readArtifactPdfLocation }
