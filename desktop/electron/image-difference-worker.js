let pixels
let size
let canvas

self.onmessage = ({ data }) => {
  if (data.type === 'compare') {
    const { first, second, width, height } = data
    try {
      const tileHeight = Math.min(192, height)
      const buffer = new OffscreenCanvas(width, tileHeight)
      const context = buffer.getContext('2d', { willReadFrequently: true })
      pixels = new Uint8Array(width * height)
      size = { width, height, tileHeight }
      canvas = new OffscreenCanvas(width, height)
      for (let row = 0; row < height; row += tileHeight) {
        const count = Math.min(tileHeight, height - row)
        context.clearRect(0, 0, width, tileHeight)
        context.drawImage(first, 0, row, width, count, 0, 0, width, count)
        const a = context.getImageData(0, 0, width, count).data
        context.clearRect(0, 0, width, tileHeight)
        context.drawImage(second, 0, row, width, count, 0, 0, width, count)
        const b = context.getImageData(0, 0, width, count).data
        const start = row * width
        for (let i = 0; i < a.length; i += 4) {
          pixels[start + (i >> 2)] = Math.max(
            Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]),
            Math.abs(a[i + 2] - b[i + 2]), Math.abs(a[i + 3] - b[i + 3]),
          )
        }
      }
      self.postMessage({ type: 'ready' })
    } catch {
      self.postMessage({ type: 'error' })
    } finally {
      first.close()
      second.close()
    }
    return
  }
  if (data.type !== 'threshold' || !pixels || !size) return
  const { threshold, revision } = data
  const { width, height, tileHeight } = size
  const context = canvas.getContext('2d')
  let changed = 0
  const tile = context.createImageData(width, tileHeight)
  for (let row = 0; row < height; row += tileHeight) {
    const count = Math.min(tileHeight, height - row)
    const start = row * width
    for (let i = 0; i < width * count; i++) {
      const difference = pixels[start + i]
      const highlight = difference > threshold
      changed += Number(highlight)
      const at = i * 4
      tile.data[at] = highlight ? 255 : 28
      tile.data[at + 1] = highlight ? 148 - Math.round(difference * .45) : 31
      tile.data[at + 2] = highlight ? 62 : 37
      tile.data[at + 3] = 255
    }
    context.putImageData(tile, 0, row, 0, 0, width, count)
  }
  const bitmap = canvas.transferToImageBitmap()
  self.postMessage({ type: 'result', bitmap, changed, revision }, [bitmap])
}
