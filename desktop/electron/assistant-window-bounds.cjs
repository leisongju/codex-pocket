'use strict'

const minWidth = 360
const minHeight = 340
const clamp = (value, low, high) => Math.max(low, Math.min(value, high))
const rectangle = bounds => bounds && ['x', 'y', 'width', 'height'].every(key => Number.isFinite(bounds[key])) &&
  bounds.width > 0 && bounds.height > 0

function assistantWindowBounds({ saved, previousPanel, parent, screen }) {
  const previous = rectangle(previousPanel) && previousPanel.x >= 0 && previousPanel.y >= 0 &&
    previousPanel.x + previousPanel.width <= parent.width && previousPanel.y + previousPanel.height <= parent.height
    ? { ...previousPanel, x: parent.x + previousPanel.x, y: parent.y + previousPanel.y } : null
  const preferred = rectangle(saved) ? saved : previous
  const area = screen.getDisplayMatching(preferred || parent).workArea
  if (preferred && preferred.width >= minWidth && preferred.height >= minHeight) {
    const areas = screen.getAllDisplays().map(display => display.workArea)
    const right = preferred.x + preferred.width - 1
    const bottom = preferred.y + preferred.height - 1
    const corners = [[preferred.x, preferred.y], [right, preferred.y], [preferred.x, bottom], [right, bottom]]
    if (corners.every(([x, y]) => areas.some(bounds => x >= bounds.x && x < bounds.x + bounds.width &&
      y >= bounds.y && y < bounds.y + bounds.height))) return preferred
  }
  const width = clamp(Math.round(preferred?.width ?? 560), Math.min(minWidth, area.width), area.width)
  const height = clamp(Math.round(preferred?.height ?? 760), Math.min(minHeight, area.height), area.height)
  return {
    x: clamp(Math.round(preferred?.x ?? parent.x + parent.width - width - 32), area.x, area.x + area.width - width),
    y: clamp(Math.round(preferred?.y ?? parent.y + 64), area.y, area.y + area.height - height),
    width, height,
  }
}

module.exports = { assistantWindowBounds, minWidth, minHeight }
