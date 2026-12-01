export type ThemeId =
  | 'studio-cyan'
  | 'hifi-gold'
  | 'oled-emerald'
  | 'vinyl-rose'
  | 'midnight-violet'
  | 'studio-light';

export interface ThemePreset {
  id: ThemeId;
  name: string;
  subtitle: string;
  isLight: boolean;
  previewBg: string;
  previewSurface: string;
  previewBorder: string;
  accentHex: string;
}

export interface ThemePreference {
  themeId: ThemeId;
  customAccent: string | null;
}

export const THEME_STORAGE_KEY = 'lydra:theme:v1';

export const THEME_PRESETS: readonly ThemePreset[] = [
  {
    id: 'studio-cyan',
    name: 'Studio Cyan',
    subtitle: 'Standard · Klar & neutral',
    isLight: false,
    previewBg: '#0B0E14',
    previewSurface: '#131822',
    previewBorder: '#1F2737',
    accentHex: '#38BDF8',
  },
  {
    id: 'hifi-gold',
    name: 'Hi-Fi Gold',
    subtitle: 'Obsidian · Warmes Gold',
    isLight: false,
    previewBg: '#070708',
    previewSurface: '#12100C',
    previewBorder: '#332815',
    accentHex: '#EAB338',
  },
  {
    id: 'oled-emerald',
    name: 'OLED Mastering',
    subtitle: 'Tiefschwarz · Smaragd',
    isLight: false,
    previewBg: '#040507',
    previewSurface: '#0D1114',
    previewBorder: '#1C262B',
    accentHex: '#34D399',
  },
  {
    id: 'vinyl-rose',
    name: 'Vinyl Rose',
    subtitle: 'Warm-Dunkel · Studio-Rot',
    isLight: false,
    previewBg: '#0E0A0D',
    previewSurface: '#181116',
    previewBorder: '#31212B',
    accentHex: '#FB7185',
  },
  {
    id: 'midnight-violet',
    name: 'Analog Violet',
    subtitle: 'Nachtblau · Violett',
    isLight: false,
    previewBg: '#090913',
    previewSurface: '#131224',
    previewBorder: '#272445',
    accentHex: '#A78BFA',
  },
  {
    id: 'studio-light',
    name: 'Studio Hell',
    subtitle: 'Tageslicht · Hoher Kontrast',
    isLight: true,
    previewBg: '#F3F5F9',
    previewSurface: '#FFFFFF',
    previewBorder: '#D8E0EC',
    accentHex: '#0284C7',
  },
] as const;

export const QUICK_ACCENT_SWATCHES: readonly { label: string; hex: string }[] = [
  { label: 'Hi-Fi Gold', hex: '#EAB338' },
  { label: 'Studio Cyan', hex: '#38BDF8' },
  { label: 'Smaragd', hex: '#34D399' },
  { label: 'Vinyl Rose', hex: '#FB7185' },
  { label: 'Analog Violett', hex: '#A78BFA' },
  { label: 'Bernstein', hex: '#F97316' },
  { label: 'Kupfer', hex: '#E07A5F' },
  { label: 'Platin', hex: '#E2E8F0' },
] as const;

const VALID_THEME_IDS = new Set<string>(THEME_PRESETS.map((t) => t.id));
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function isValidHexColor(hex: string | null | undefined): hex is string {
  return typeof hex === 'string' && HEX_COLOR_RE.test(hex.trim());
}

export function getThemePreset(id: ThemeId): ThemePreset {
  return THEME_PRESETS.find((t) => t.id === id) ?? THEME_PRESETS[0];
}

export function loadThemePreference(): ThemePreference {
  if (typeof window === 'undefined') {
    return { themeId: 'studio-cyan', customAccent: null };
  }
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { themeId?: unknown; customAccent?: unknown };
      const themeId: ThemeId =
        typeof parsed.themeId === 'string' && VALID_THEME_IDS.has(parsed.themeId)
          ? (parsed.themeId as ThemeId)
          : 'studio-cyan';
      const customAccent =
        typeof parsed.customAccent === 'string' && isValidHexColor(parsed.customAccent)
          ? parsed.customAccent.toUpperCase()
          : null;
      return { themeId, customAccent };
    }
  } catch {
    // Ignore storage read errors
  }
  return { themeId: 'studio-cyan', customAccent: null };
}

export function saveThemePreference(pref: ThemePreference): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify(pref));
  } catch {
    // Ignore storage quota errors
  }
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  return (
    '#' +
    [clamp(r), clamp(g), clamp(b)]
      .map((v) => v.toString(16).padStart(2, '0'))
      .join('')
  );
}

function mixHex(hexA: string, hexB: string, ratioB: number): string {
  const [r1, g1, b1] = hexToRgb(hexA);
  const [r2, g2, b2] = hexToRgb(hexB);
  const t = Math.max(0, Math.min(1, ratioB));
  return rgbToHex(r1 + (r2 - r1) * t, g1 + (g2 - g1) * t, b1 + (b2 - b1) * t);
}

/**
 * Computes WCAG relative luminance (0 = black, 1 = white) to choose crisp contrasting text on custom accents.
 */
export function getContrastForeground(hex: string): '#090B10' | '#FFFFFF' {
  const [r, g, b] = hexToRgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return lum > 0.34 ? '#090B10' : '#FFFFFF';
}

export function deriveAccentScale(accentHex: string, isLightTheme: boolean): {
  sky200: string;
  sky300: string;
  sky400: string;
  sky500: string;
  onAccent: '#090B10' | '#FFFFFF';
} {
  if (isLightTheme) {
    return {
      sky200: mixHex(accentHex, '#0F172A', 0.32),
      sky300: mixHex(accentHex, '#0F172A', 0.16),
      sky400: accentHex,
      sky500: mixHex(accentHex, '#000000', 0.18),
      onAccent: getContrastForeground(accentHex),
    };
  }
  return {
    sky200: mixHex(accentHex, '#FFFFFF', 0.42),
    sky300: mixHex(accentHex, '#FFFFFF', 0.22),
    sky400: accentHex,
    sky500: mixHex(accentHex, '#000000', 0.14),
    onAccent: getContrastForeground(accentHex),
  };
}

export function applyThemeToDocument(pref: ThemePreference): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const preset = getThemePreset(pref.themeId);
  root.setAttribute('data-theme', preset.id);

  if (pref.customAccent && isValidHexColor(pref.customAccent)) {
    const scale = deriveAccentScale(pref.customAccent, preset.isLight);
    root.style.setProperty('--color-sky-200', scale.sky200);
    root.style.setProperty('--color-sky-300', scale.sky300);
    root.style.setProperty('--color-sky-400', scale.sky400);
    root.style.setProperty('--color-sky-500', scale.sky500);
    root.style.setProperty('--color-studio-accent', scale.sky400);
    root.style.setProperty('--primary', scale.sky400);
    root.style.setProperty('--on-accent', scale.onAccent);
    root.setAttribute('data-custom-accent', 'true');
  } else {
    root.style.removeProperty('--color-sky-200');
    root.style.removeProperty('--color-sky-300');
    root.style.removeProperty('--color-sky-400');
    root.style.removeProperty('--color-sky-500');
    root.style.removeProperty('--color-studio-accent');
    root.style.removeProperty('--primary');
    root.style.removeProperty('--on-accent');
    root.removeAttribute('data-custom-accent');
  }
}
