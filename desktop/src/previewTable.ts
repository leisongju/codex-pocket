export function parsePreviewTable(text: string, separator: string, rowLimit = 2000) {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let index = text.charCodeAt(0) === 0xfeff ? 1 : 0; index < text.length; index += 1) {
    const character = text[index]
    if (character === '"' && (quoted || !field)) {
      if (quoted && text[index + 1] === '"') {
        field += '"'
        index += 1
      } else {
        quoted = !quoted
      }
    } else if (!quoted && character === separator) {
      row.push(field)
      field = ''
    } else if (!quoted && (character === '\r' || character === '\n')) {
      row.push(field)
      rows.push(row)
      if (rows.length >= rowLimit) return { rows, limited: index < text.length - 1 }
      field = ''
      row = []
      if (character === '\r' && text[index + 1] === '\n') index += 1
    } else {
      field += character
    }
  }
  if (field || row.length || text.endsWith('"')) rows.push([...row, field])
  return { rows, limited: false }
}
