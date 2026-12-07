'use strict';

const { randomUUID } = require('node:crypto');
const { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const defaults = { theme: 'dark', fontSize: 14, chatFontSize: 14, chineseFont: 'system', density: 'roomy', palette: null, color: null, name: null, projectName: null, windows: [], assistantBounds: {} };
const themes = new Set(['dark', 'light', 'system']);
const validFontSize = (size) => Number.isInteger(size) && size >= 11 && size <= 24;
const validColor = (color) => color === null || typeof color === 'string' && /^#[a-f0-9]{6}$/i.test(color);
const paletteKeys = new Set(['background', 'sidebar-fill', 'panel', 'surface', 'text', 'body-text', 'muted', 'accent', 'work-lane-fill', 'work-card-fill']);
const chineseFonts = new Set(['system', 'sans', 'serif']);
const densities = new Set(['compact', 'roomy']);
function normalizePalette(value) {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('主题须为颜色键值对象。');
  const entries = Object.entries(value);
  if (!entries.length || entries.some(([key, color]) => !paletteKeys.has(key) || !color || !validColor(color))) {
    throw new Error('主题需使用受支持的颜色名称和六位十六进制色值。');
  }
  return Object.fromEntries(entries);
}
function storedPalette(value) {
  try { return normalizePalette(value); }
  catch { return null; }
}
const maximumNameLength = 80;

function normalizeWindowName(value, truncate = false) {
  if (value === null) return null;
  if (typeof value !== 'string') throw new Error('请输入有效的窗口名称。');
  const cleaned = value.replace(/\s+/g, ' ').trim();
  if (/[\u0000-\u001f\u007f]/.test(cleaned)) throw new Error('窗口名称含有无效字符。');
  const characters = [...cleaned];
  if (!truncate && characters.length > maximumNameLength) throw new Error('窗口名称最多 80 个字符。');
  return characters.slice(0, maximumNameLength).join('') || null;
}

function normalizeWindowPatch(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('窗口设置不正确。');
  const patch = {};
  if (Object.hasOwn(input, 'theme')) {
    if (!themes.has(input.theme)) throw new Error('请选择深色、浅色或跟随系统。');
    patch.theme = input.theme;
  }
  if (Object.hasOwn(input, 'fontSize')) {
    if (!validFontSize(input.fontSize)) throw new Error('字号应在 11 到 24 像素之间。');
    patch.fontSize = input.fontSize;
  }
  if (Object.hasOwn(input, 'chatFontSize')) {
    if (!validFontSize(input.chatFontSize)) throw new Error('聊天字号应在 11 到 24 像素之间。');
    patch.chatFontSize = input.chatFontSize;
  }
  if (Object.hasOwn(input, 'chineseFont')) {
    if (!chineseFonts.has(input.chineseFont)) throw new Error('请选择支持的中文字体。');
    patch.chineseFont = input.chineseFont;
  }
  if (Object.hasOwn(input, 'density')) {
    if (!densities.has(input.density)) throw new Error('请选择支持的界面密度。');
    patch.density = input.density;
  }
  if (Object.hasOwn(input, 'palette')) patch.palette = normalizePalette(input.palette);
  if (Object.hasOwn(input, 'color')) {
    if (!validColor(input.color)) throw new Error('请选择有效的窗口颜色。');
    patch.color = input.color?.toLowerCase() ?? null;
  }
  if (Object.hasOwn(input, 'name')) patch.name = normalizeWindowName(input.name);
  return patch;
}

function storedName(value) {
  try { return normalizeWindowName(value, true); }
  catch { return null; }
}

function readPreferences(filename) {
  try {
    const value = JSON.parse(readFileSync(filename, 'utf8'));
    return {
      theme: themes.has(value?.theme) ? value.theme : defaults.theme,
      fontSize: validFontSize(value?.fontSize) ? value.fontSize : defaults.fontSize,
      chatFontSize: validFontSize(value?.chatFontSize) ? value.chatFontSize : defaults.chatFontSize,
      chineseFont: chineseFonts.has(value?.chineseFont) ? value.chineseFont : defaults.chineseFont,
      density: densities.has(value?.density) ? value.density : defaults.density,
      palette: storedPalette(value?.palette),
      color: validColor(value?.color) ? value.color?.toLowerCase() ?? null : defaults.color,
      name: storedName(value?.name),
      projectName: storedName(value?.projectName),
      windows: Array.isArray(value?.windows) ? value.windows.filter((window) => window && typeof window.key === 'string').slice(0, 16) : [],
      assistantBounds: value?.assistantBounds && typeof value.assistantBounds === 'object' && !Array.isArray(value.assistantBounds)
        ? value.assistantBounds : {},
    };
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    return { ...defaults };
  }
}

function createWindowSettings(filename) {
  let current = readPreferences(filename);
  return {
    read: () => ({ ...current }),
    update(patch) {
      const next = { ...current, ...patch };
      if (Object.keys(next).every((key) => next[key] === current[key])) return;
      mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
      const temporary = filename + '-' + randomUUID() + '.tmp';
      try {
        writeFileSync(temporary, JSON.stringify(next, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
        renameSync(temporary, filename);
      } finally {
        rmSync(temporary, { force: true });
      }
      current = next;
    },
  };
}

module.exports = { createWindowSettings, normalizeWindowName, normalizeWindowPatch };
