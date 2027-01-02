import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  api,
  type DictCatalogResponse,
  type DictContextReading,
  type DictEntrySection,
  type DictExampleItem,
  type DictLang,
  type DictLanguageMeta,
  type DictLookupEntry,
  type DictLookupResponse,
  type DictReadingItem,
} from '../../api/client';
import {
  deinflectJapanese,
  lemmatizeEnglish,
  type RectBox,
} from '../../utils/cjkSegmenter';
import { useToast } from '../endfield';

export interface EbookDictTheme {
  bg: string;
  fg: string;
  barBg: string;
  border: string;
  isDark: boolean;
}

export interface EbookDictSelection {
  word: string;
  lang: DictLang;
  rect: RectBox;
  context?: string;
  phraseWindow?: string;
  phraseOffset?: number;
  canAdjustRange?: boolean;
  sentence?: string;
  sentenceOffset?: number;
  rubyReading?: string;
}

export interface EbookDictPopoverProps {
  selection: EbookDictSelection | null;
  theme: EbookDictTheme;
  onClose: () => void;
  onNavigateSettings?: () => void;
  onAdjustRange?: (side: 'left' | 'right', delta: -1 | 1) => void;
}

const LOOKUP_CACHE_LIMIT = 64;
const CATALOG_CACHE_TTL_MS = 15_000;
const POPOVER_WIDTH = 380;
const VIEWPORT_MARGIN = 12;
const WORD_GAP = 10;
const INITIAL_READINGS_VISIBLE = 3;

const ECDICT_POS_LABELS: Record<string, string> = {
  n: 'NOUN',
  v: 'VERB',
  j: 'ADJ',
  a: 'ADJ',
  r: 'ADV',
  i: 'PREP',
  c: 'CONJ',
  p: 'PRON',
  u: 'INTJ',
  m: 'NUM',
  d: 'DET',
};

const CONTEXT_SOURCE_LABELS: Record<string, string> = {
  ruby: '原文注音',
  sudachi: '语境判定',
  heuristic: '搭配推断',
};

const UNSAFE_HTML_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'svg',
  'math',
  'applet',
  'base',
  'meta',
  'link',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'noscript',
  'frame',
  'frameset',
]);

const DANGEROUS_CSS_RE =
  /(?:javascript\s*:|vbscript\s*:|expression\s*\(|url\s*\(|@import|behavior\s*:|-moz-binding)/i;

const lookupCache = new Map<string, DictLookupResponse>();
let cachedCatalog: DictCatalogResponse | null = null;
let cachedCatalogAt = 0;
let catalogInFlight: Promise<DictCatalogResponse> | null = null;

function loadDictCatalog(forceRefresh = false): Promise<DictCatalogResponse> {
  const now = Date.now();
  if (!forceRefresh && cachedCatalog && now - cachedCatalogAt < CATALOG_CACHE_TTL_MS) {
    return Promise.resolve(cachedCatalog);
  }
  if (catalogInFlight) return catalogInFlight;
  catalogInFlight = api
    .getDictCatalog()
    .then(res => {
      cachedCatalog = res;
      cachedCatalogAt = Date.now();
      return res;
    })
    .finally(() => {
      catalogInFlight = null;
    });
  return catalogInFlight;
}

function lookupCacheKey(
  lang: DictLang,
  targetLang: string,
  word: string,
  phraseWindow?: string,
  phraseOffset?: number,
  sentence?: string,
  sentenceOffset?: number,
  rubyReading?: string,
): string {
  return [
    lang,
    targetLang,
    word.trim().toLowerCase(),
    phraseWindow ?? '',
    phraseOffset === undefined ? '' : String(phraseOffset),
    sentence ?? '',
    sentenceOffset === undefined ? '' : String(sentenceOffset),
    rubyReading ?? '',
  ].join('\u0000');
}

function readLookupCache(key: string): DictLookupResponse | null {
  const hit = lookupCache.get(key);
  if (!hit) return null;
  lookupCache.delete(key);
  lookupCache.set(key, hit);
  return hit;
}

function writeLookupCache(key: string, response: DictLookupResponse): void {
  if (!response.installed) return;
  if (lookupCache.has(key)) lookupCache.delete(key);
  lookupCache.set(key, response);
  while (lookupCache.size > LOOKUP_CACHE_LIMIT) {
    const oldest = lookupCache.keys().next().value;
    if (oldest === undefined) break;
    lookupCache.delete(oldest);
  }
}

async function copyTextSafely(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // LAN HTTP contexts can expose the API and still reject it; use the textarea fallback.
  }

  const previousFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '-9999px';
  textarea.style.width = '1px';
  textarea.style.height = '1px';
  textarea.style.opacity = '0';
  textarea.style.fontSize = '16px';
  document.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    const ok =
      typeof document.execCommand === 'function' && document.execCommand('copy');
    document.body.removeChild(textarea);
    previousFocus?.focus({ preventScroll: true });
    return Boolean(ok);
  } catch {
    if (textarea.parentNode) textarea.parentNode.removeChild(textarea);
    previousFocus?.focus({ preventScroll: true });
    return false;
  }
}

function normalizeReadingCompare(value?: string): string {
  const raw = (value || '').trim().toLowerCase();
  if (!raw) return '';
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if ((code >= 0x30a1 && code <= 0x30f6) || code === 0x30fd || code === 0x30fe) {
      out += String.fromCharCode(code - 0x60);
    } else {
      out += raw[i];
    }
  }
  return out.replace(/\s+/g, ' ');
}

function normalizeDisplayPos(rawPos: string | undefined, headword: string): string {
  const value = (rawPos || '').trim();
  if (!value) return '';
  const lower = value.toLowerCase();
  if (lower === 'unknown') return '';
  if (headword.trim().length > 1 && (lower === 'character' || lower === 'char')) {
    return '';
  }
  if (/^[a-z]:\d+(?:\/[a-z]:\d+)*$/i.test(value)) {
    const parts = value
      .split('/')
      .map(part => {
        const [codeRaw, ratioRaw] = part.split(':');
        const mapped = ECDICT_POS_LABELS[(codeRaw || '').toLowerCase()];
        const ratio = Number.parseInt(ratioRaw || '0', 10);
        return mapped && Number.isFinite(ratio) ? { label: mapped, ratio } : null;
      })
      .filter((part): part is { label: string; ratio: number } => part !== null)
      .sort((a, b) => b.ratio - a.ratio);
    const labels: string[] = [];
    for (const part of parts) {
      if (!labels.includes(part.label)) labels.push(part.label);
      if (labels.length === 2) break;
    }
    return labels.join(' · ');
  }
  return value.replace(/\s+/g, ' ').toUpperCase();
}

function formatIpa(ipa: string | undefined): string {
  const value = (ipa || '').trim();
  if (!value) return '';
  if (value.startsWith('/') || value.startsWith('[')) return value;
  return `/${value}/`;
}

function formatPitch(pitch: string | string[] | undefined): string {
  const value = Array.isArray(pitch)
    ? pitch.map(p => p.trim()).filter(Boolean).join('/')
    : (pitch || '').trim();
  if (!value) return '';
  return value.startsWith('[') && value.endsWith(']') ? value : `[${value}]`;
}

function normalizeSenseItem(item: DictEntrySection['items'][number]): {
  gloss: string;
  domain: string;
  reading: string;
  examples: DictExampleItem[];
} {
  if (typeof item === 'string') {
    return { gloss: item, domain: '', reading: '', examples: [] };
  }
  const domain = typeof item.domain === 'string' ? item.domain.trim() : '';
  const reading = typeof item.reading === 'string' ? item.reading.trim() : '';
  const examples = (item.examples ?? []).filter(example => {
    const text = (example?.text ?? '').trim();
    return text !== '' && text !== '无' && text !== '暂无';
  });
  return { gloss: item.gloss, domain, reading, examples };
}

function doesSenseMatchReading(
  sense: { gloss: string; reading: string },
  selected: DictReadingItem,
): boolean {
  const targetKeys = [selected.reading, selected.kana]
    .map(v => normalizeReadingCompare(v))
    .filter(Boolean);
  if (targetKeys.length === 0) return false;
  if (sense.reading) {
    const senseKey = normalizeReadingCompare(sense.reading);
    if (senseKey) return targetKeys.includes(senseKey);
  }
  const hints = (selected.senses_hint ?? [])
    .map(h => h.trim().toLowerCase())
    .filter(Boolean);
  if (hints.length > 0) {
    const glossLower = sense.gloss.toLowerCase();
    return hints.some(
      hint =>
        glossLower.includes(hint) ||
        (glossLower.length >= 2 && hint.includes(glossLower)),
    );
  }
  return false;
}

function isSafeMediaOrLinkUrl(raw: string, allowDataImage: boolean): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('data:text/') ||
    lower.startsWith('data:application/')
  ) {
    return false;
  }
  if (allowDataImage && lower.startsWith('data:image/')) {
    return !lower.startsWith('data:image/svg+xml');
  }
  if (lower.startsWith('data:')) return false;
  return (
    lower.startsWith('http://') ||
    lower.startsWith('https://') ||
    trimmed.startsWith('/api/reader/dict/mdd/') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('#')
  );
}

function sanitizeDictHtml(rawHtml: string): string {
  const source = (rawHtml || '').trim();
  if (!source) return '';
  if (typeof document === 'undefined') return '';
  const tpl = document.createElement('template');
  tpl.innerHTML = source;

  const walk = (root: ParentNode) => {
    const children = Array.from(root.childNodes);
    for (const child of children) {
      if (child.nodeType === Node.COMMENT_NODE) {
        child.parentNode?.removeChild(child);
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const el = child as HTMLElement;
      const tag = el.tagName.toLowerCase();
      if (UNSAFE_HTML_TAGS.has(tag)) {
        el.parentNode?.removeChild(el);
        continue;
      }

      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        const val = attr.value;
        if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction') {
          el.removeAttribute(attr.name);
          continue;
        }
        if (name === 'style') {
          if (DANGEROUS_CSS_RE.test(val)) {
            el.removeAttribute('style');
          }
          continue;
        }
        if (name === 'href') {
          const lowerVal = val.trim().toLowerCase();
          if (lowerVal.startsWith('entry://') || lowerVal.startsWith('bword://')) {
            el.setAttribute('href', '#');
            el.setAttribute('data-dict-jump', val.trim());
          } else if (!isSafeMediaOrLinkUrl(val, false)) {
            el.removeAttribute('href');
          } else if (lowerVal.startsWith('http://') || lowerVal.startsWith('https://')) {
            el.setAttribute('target', '_blank');
            el.setAttribute('rel', 'noopener noreferrer');
          }
          continue;
        }
        if (name === 'src') {
          if (!isSafeMediaOrLinkUrl(val, true)) {
            el.removeAttribute('src');
          }
        }
      }
      walk(el);
    }
  };

  walk(tpl.content);
  return tpl.innerHTML.trim();
}

function htmlToPlainText(html: string): string {
  if (!html || typeof document === 'undefined') return '';
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  return (tpl.content.textContent || '').replace(/\s+/g, ' ').trim();
}

function isEnglishEntry(entry: DictLookupEntry | undefined, activeLang: DictLang): boolean {
  if (!entry) return activeLang === 'en';
  if ((entry.source_lang || activeLang).toLowerCase() === 'en') return true;
  return Boolean(entry.ipa_uk || entry.ipa_us || entry.ipa_generic);
}

function findStrictVoice(
  voices: SpeechSynthesisVoice[],
  targetLocale: 'en-GB' | 'en-US',
): SpeechSynthesisVoice | null {
  const target = targetLocale.toLowerCase();
  const matches = voices.filter(voice => {
    const lang = (voice.lang || '').trim().replace(/_/g, '-').toLowerCase();
    return lang === target || lang.startsWith(`${target}-`);
  });
  if (matches.length === 0) return null;
  return matches.find(voice => voice.localService) ?? matches[0];
}

function useEnglishSpeechVoices() {
  const supported =
    typeof window !== 'undefined' &&
    'speechSynthesis' in window &&
    typeof SpeechSynthesisUtterance !== 'undefined';

  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>(() => {
    if (!supported) return [];
    try {
      return window.speechSynthesis.getVoices();
    } catch {
      return [];
    }
  });
  const [speakingLocale, setSpeakingLocale] = useState<'en-GB' | 'en-US' | null>(null);

  useEffect(() => {
    if (!supported) return;
    const synth = window.speechSynthesis;
    const refresh = () => {
      try {
        setVoices(synth.getVoices());
      } catch {
        // Ignore unavailable voices in restricted environments.
      }
    };
    refresh();
    if (typeof synth.addEventListener === 'function') {
      synth.addEventListener('voiceschanged', refresh);
      return () => synth.removeEventListener('voiceschanged', refresh);
    }
    const prev = synth.onvoiceschanged;
    synth.onvoiceschanged = refresh;
    return () => {
      if (synth.onvoiceschanged === refresh) synth.onvoiceschanged = prev;
    };
  }, [supported]);

  useEffect(() => {
    return () => {
      if (supported) {
        try {
          window.speechSynthesis.cancel();
        } catch {
          // Ignore cleanup errors.
        }
      }
    };
  }, [supported]);

  const ukVoice = useMemo(() => findStrictVoice(voices, 'en-GB'), [voices]);
  const usVoice = useMemo(() => findStrictVoice(voices, 'en-US'), [voices]);

  const speak = useCallback(
    (text: string, locale: 'en-GB' | 'en-US') => {
      if (!supported) return;
      const clean = text.trim();
      if (!clean) return;
      const voice = locale === 'en-GB' ? ukVoice : usVoice;
      if (!voice) return;
      try {
        const synth = window.speechSynthesis;
        synth.cancel();
        const utter = new SpeechSynthesisUtterance(clean);
        utter.voice = voice;
        utter.lang = locale;
        utter.onstart = () => setSpeakingLocale(locale);
        utter.onend = () => setSpeakingLocale(prev => (prev === locale ? null : prev));
        utter.onerror = () => setSpeakingLocale(prev => (prev === locale ? null : prev));
        setSpeakingLocale(locale);
        synth.speak(utter);
      } catch {
        setSpeakingLocale(null);
      }
    },
    [supported, ukVoice, usVoice],
  );

  const cancelSpeech = useCallback(() => {
    if (!supported) return;
    try {
      window.speechSynthesis.cancel();
    } catch {
      // Ignore.
    }
    setSpeakingLocale(null);
  }, [supported]);

  return { supported, ukVoice, usVoice, speakingLocale, speak, cancelSpeech };
}

interface SenseExampleListProps {
  examples: DictExampleItem[];
  toggleKey: string;
  expanded: boolean;
  mutedColor: string;
  onToggle: (key: string) => void;
}

function SenseExampleList({
  examples,
  toggleKey,
  expanded,
  mutedColor,
  onToggle,
}: SenseExampleListProps) {
  const renderExample = (example: DictExampleItem, index: number) => (
    <div key={index} className="flex flex-col gap-0.5 min-w-0">
      <div className="text-[11.5px] leading-[1.5] break-words">{example.text}</div>
      {example.reading && (
        <div className="ef-mono text-[10px] leading-[1.35] opacity-70 break-all">
          {example.reading}
        </div>
      )}
      {example.translation && (
        <div
          className="text-[11px] leading-[1.45] break-words"
          style={{ color: mutedColor }}
        >
          {example.translation}
        </div>
      )}
    </div>
  );

  return (
    <div className="border-l-2 border-[#f3c704] pl-2 mt-1 flex flex-col gap-1">
      {renderExample(examples[0], 0)}
      {expanded && examples.slice(1).map(renderExample)}
      {examples.length > 1 && (
        <button
          type="button"
          onClick={() => onToggle(toggleKey)}
          className="ef-pressable self-start p-0 border-0 bg-transparent text-[10.5px] leading-[1.4] font-bold text-[#f3c704] cursor-pointer hover:opacity-80"
        >
          {expanded
            ? `收起其余 ${examples.length - 1} 条例句 ▴`
            : `展开其余 ${examples.length - 1} 条例句 ▾`}
        </button>
      )}
    </div>
  );
}

interface EnglishPronunciationBarProps {
  entry: DictLookupEntry;
  headword: string;
  theme: EbookDictTheme;
  mutedColor: string;
  speech: ReturnType<typeof useEnglishSpeechVoices>;
}

function EnglishPronunciationBar({
  entry,
  headword,
  theme,
  mutedColor,
  speech,
}: EnglishPronunciationBarProps) {
  const ipaUk = formatIpa(entry.ipa_uk);
  const ipaUs = formatIpa(entry.ipa_us);
  const ipaSame = Boolean(entry.ipa_same || (ipaUk && ipaUs && ipaUk === ipaUs));
  const ipaGeneric = formatIpa(entry.ipa_generic || (!ipaUk && !ipaUs ? entry.reading : ''));
  const speakWord = (entry.headword || headword).trim();

  const ukDisabled = !speech.supported || !speech.ukVoice || !speakWord;
  const usDisabled = !speech.supported || !speech.usVoice || !speakWord;
  const ukTooltip = !speech.supported
    ? '当前浏览器不支持语音朗读'
    : !speech.ukVoice
      ? '当前设备未安装英式语音包'
      : '朗读英式发音 (en-GB)';
  const usTooltip = !speech.supported
    ? '当前浏览器不支持语音朗读'
    : !speech.usVoice
      ? '当前设备未安装美式语音包'
      : '朗读美式发音 (en-US)';

  const hasAnyIpa = Boolean(ipaUk || ipaUs || ipaGeneric);
  if (!hasAnyIpa && !speakWord) return null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
      <div className="flex flex-wrap items-center gap-1.5 min-w-0">
        {ipaUk && ipaUs && ipaSame ? (
          <span
            className="ef-mono inline-flex items-center gap-1 px-1.5 py-[2px] border text-[10.5px] leading-[1.3] font-bold"
            style={{
              borderColor: '#f3c704',
              background: theme.isDark ? 'rgba(243,199,4,0.12)' : 'rgba(243,199,4,0.16)',
            }}
          >
            <span className="text-[#f3c704] font-extrabold">英/美</span>
            <span>{ipaUk}</span>
          </span>
        ) : ipaUk && ipaUs ? (
          <>
            <span
              className="ef-mono inline-flex items-center gap-1 px-1.5 py-[2px] border text-[10.5px] leading-[1.3] font-bold"
              style={{
                borderColor: '#f3c704',
                background: theme.isDark ? 'rgba(243,199,4,0.14)' : 'rgba(243,199,4,0.18)',
              }}
            >
              <span className="text-[#f3c704] font-extrabold">英</span>
              <span>{ipaUk}</span>
            </span>
            <span
              className="ef-mono inline-flex items-center gap-1 px-1.5 py-[2px] border text-[10.5px] leading-[1.3] font-bold"
              style={{ borderColor: theme.border, background: theme.barBg }}
            >
              <span style={{ color: mutedColor }}>美</span>
              <span>{ipaUs}</span>
            </span>
          </>
        ) : ipaUk ? (
          <span
            className="ef-mono inline-flex items-center gap-1 px-1.5 py-[2px] border text-[10.5px] leading-[1.3] font-bold"
            style={{
              borderColor: '#f3c704',
              background: theme.isDark ? 'rgba(243,199,4,0.14)' : 'rgba(243,199,4,0.18)',
            }}
          >
            <span className="text-[#f3c704] font-extrabold">英</span>
            <span>{ipaUk}</span>
          </span>
        ) : ipaUs ? (
          <>
            <span
              className="ef-mono inline-flex items-center gap-1 px-1.5 py-[2px] border text-[10.5px] leading-[1.3] font-bold"
              style={{ borderColor: theme.border, background: theme.barBg }}
            >
              <span style={{ color: mutedColor }}>美</span>
              <span>{ipaUs}</span>
            </span>
            <span
              className="ef-mono inline-flex items-center px-1 py-[1px] border text-[9.5px] leading-[1.25] font-bold"
              style={{ borderColor: theme.border, color: mutedColor }}
            >
              英音暂无
            </span>
          </>
        ) : ipaGeneric ? (
          <span
            className="ef-mono inline-flex items-center gap-1 px-1.5 py-[2px] border text-[10.5px] leading-[1.3] font-bold"
            style={{ borderColor: theme.border, background: theme.barBg }}
          >
            <span style={{ color: mutedColor }}>通用</span>
            <span>{ipaGeneric}</span>
          </span>
        ) : null}
      </div>

      {speakWord && (
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            disabled={ukDisabled}
            title={ukTooltip}
            aria-label={ukTooltip}
            onClick={() => speech.speak(speakWord, 'en-GB')}
            className={`ef-pressable ef-mono h-[22px] px-1.5 border text-[10px] leading-none font-extrabold inline-flex items-center gap-0.5 ${
              ukDisabled
                ? 'opacity-40 cursor-not-allowed bg-transparent'
                : speech.speakingLocale === 'en-GB'
                  ? 'bg-[#f3c704] text-[#181a1f] border-[#f3c704] cursor-pointer'
                  : 'bg-transparent cursor-pointer hover:border-[#f3c704]'
            }`}
            style={{
              borderRadius: 0,
              ...(speech.speakingLocale === 'en-GB'
                ? undefined
                : { borderColor: theme.border, color: theme.fg }),
            }}
          >
            <span>英</span>
            <span aria-hidden="true">🔊</span>
          </button>
          <button
            type="button"
            disabled={usDisabled}
            title={usTooltip}
            aria-label={usTooltip}
            onClick={() => speech.speak(speakWord, 'en-US')}
            className={`ef-pressable ef-mono h-[22px] px-1.5 border text-[10px] leading-none font-extrabold inline-flex items-center gap-0.5 ${
              usDisabled
                ? 'opacity-40 cursor-not-allowed bg-transparent'
                : speech.speakingLocale === 'en-US'
                  ? 'bg-[#f3c704] text-[#181a1f] border-[#f3c704] cursor-pointer'
                  : 'bg-transparent cursor-pointer hover:border-[#f3c704]'
            }`}
            style={{
              borderRadius: 0,
              ...(speech.speakingLocale === 'en-US'
                ? undefined
                : { borderColor: theme.border, color: theme.fg }),
            }}
          >
            <span>美</span>
            <span aria-hidden="true">🔊</span>
          </button>
        </div>
      )}
    </div>
  );
}

interface DictReadingsBarProps {
  readings: DictReadingItem[];
  contextReading: DictContextReading | null;
  entryKey: string;
  expanded: boolean;
  selectedReadingKey: string | null;
  theme: EbookDictTheme;
  mutedColor: string;
  onToggleExpand: (entryKey: string) => void;
  onSelectReading: (entryKey: string, readingKey: string) => void;
}

function DictReadingsBar({
  readings,
  contextReading,
  entryKey,
  expanded,
  selectedReadingKey,
  theme,
  mutedColor,
  onToggleExpand,
  onSelectReading,
}: DictReadingsBarProps) {
  if (readings.length === 0) return null;
  const visible = expanded ? readings : readings.slice(0, INITIAL_READINGS_VISIBLE);
  const contextKey =
    contextReading && contextReading.source !== 'none'
      ? normalizeReadingCompare(contextReading.reading)
      : '';

  return (
    <div className="flex flex-col gap-1 min-w-0">
      <div className="flex flex-wrap items-center gap-1 min-w-0">
        {visible.map((item, idx) => {
          const itemKey = normalizeReadingCompare(item.kana || item.reading) || `r-${idx}`;
          const isSelected = selectedReadingKey === itemKey;
          const isContext = Boolean(contextKey && itemKey === contextKey);
          const pitchText = formatPitch(item.pitch);
          const hintText = (item.senses_hint ?? [])
            .map(s => s.trim())
            .filter(Boolean)
            .slice(0, 2)
            .join('；');
          const tags: string[] = [];
          if (item.common) tags.push('常用');
          for (const tag of item.tags ?? []) {
            const t = tag.trim();
            if (t && !tags.includes(t)) tags.push(t);
            if (tags.length >= 2) break;
          }

          return (
            <button
              key={`${itemKey}-${idx}`}
              type="button"
              aria-pressed={isSelected}
              title={hintText ? `${item.reading}：${hintText}` : `按读音「${item.reading}」筛选释义`}
              onClick={() => onSelectReading(entryKey, itemKey)}
              className={`ef-pressable inline-flex items-center gap-1 px-1.5 py-[3px] border text-left max-w-full cursor-pointer ${
                isSelected
                  ? 'bg-[#f3c704] text-[#181a1f] border-[#f3c704]'
                  : 'bg-transparent hover:border-[#f3c704]'
              }`}
              style={{
                borderRadius: 0,
                ...(isSelected
                  ? undefined
                  : {
                      borderColor: isContext ? '#f3c704' : theme.border,
                      background: isContext
                        ? theme.isDark
                          ? 'rgba(243,199,4,0.10)'
                          : 'rgba(243,199,4,0.14)'
                        : theme.barBg,
                      color: theme.fg,
                    }),
              }}
            >
              <span className="ef-mono text-[11px] leading-[1.25] font-extrabold shrink-0">
                {item.reading}
              </span>
              {pitchText && (
                <span
                  className="ef-mono text-[9.5px] leading-[1.2] font-extrabold shrink-0"
                  style={isSelected ? undefined : { color: '#f3c704' }}
                >
                  {pitchText}
                </span>
              )}
              {isContext && (
                <span
                  className="ef-mono px-1 text-[9px] leading-[1.25] font-extrabold shrink-0"
                  style={
                    isSelected
                      ? { background: '#181a1f', color: '#f3c704' }
                      : { background: '#f3c704', color: '#181a1f' }
                  }
                >
                  语境
                </span>
              )}
              {tags.map(tag => (
                <span
                  key={tag}
                  className="ef-mono px-1 border text-[9px] leading-[1.25] font-bold shrink-0"
                  style={
                    isSelected
                      ? { borderColor: 'rgba(24,26,31,0.35)', color: '#181a1f' }
                      : { borderColor: theme.border, color: mutedColor }
                  }
                >
                  {tag}
                </span>
              ))}
              {hintText && (
                <span
                  className="text-[10px] leading-[1.25] truncate max-w-[140px]"
                  style={isSelected ? { opacity: 0.85 } : { color: mutedColor }}
                >
                  {hintText}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {readings.length > INITIAL_READINGS_VISIBLE && (
        <button
          type="button"
          onClick={() => onToggleExpand(entryKey)}
          className="ef-pressable self-start p-0 border-0 bg-transparent ef-mono text-[10.5px] leading-[1.35] font-bold text-[#f3c704] cursor-pointer hover:opacity-80"
        >
          {expanded
            ? '收起多余读音 ▴'
            : `展开全部 ${readings.length} 个读音 ▾`}
        </button>
      )}
    </div>
  );
}

interface DictSectionBlockProps {
  entry: DictLookupEntry;
  section: DictEntrySection;
  sectionIndex: number;
  entryIndex: number;
  selectedReading: DictReadingItem | null;
  filterByReading: boolean;
  targetLabelMap: Map<string, DictLanguageMeta>;
  theme: EbookDictTheme;
  mutedColor: string;
  keyPrefix: string;
  expandedExampleKeys: Set<string>;
  onToggleExamples: (key: string) => void;
}

function DictSectionBlock({
  entry,
  section,
  sectionIndex,
  entryIndex,
  selectedReading,
  filterByReading,
  targetLabelMap,
  theme,
  mutedColor,
  keyPrefix,
  expandedExampleKeys,
  onToggleExamples,
}: DictSectionBlockProps) {
  const displayPos =
    normalizeDisplayPos(section.pos, entry.headword) ||
    normalizeDisplayPos(entry.pos, entry.headword);
  const targetMeta = section.target_lang
    ? targetLabelMap.get(section.target_lang.toLowerCase())
    : undefined;
  const sectionLabel =
    section.label.trim() ||
    (targetMeta ? `${targetMeta.label}释义` : '词条释义');

  const normalizedSenses = section.items.map((item, idx) => ({
    idx,
    sense: normalizeSenseItem(item),
  }));
  const visibleSenses =
    selectedReading && filterByReading
      ? normalizedSenses.filter(item => doesSenseMatchReading(item.sense, selectedReading))
      : normalizedSenses;

  if (visibleSenses.length === 0) return null;

  return (
    <section
      key={`${sectionLabel}-${section.pos || ''}-${sectionIndex}`}
      className="flex flex-col gap-1.5 min-w-0"
    >
      <div className="flex flex-wrap items-center gap-1.5 min-w-0">
        <span
          className="ef-mono inline-flex items-center px-1.5 py-[2px] border text-[10px] leading-[1.3] font-extrabold"
          style={{ background: theme.barBg, borderColor: theme.border }}
        >
          {sectionLabel}
        </span>
        {displayPos && (
          <span
            className="ef-mono inline-flex items-center px-1 py-[1px] border text-[9.5px] leading-[1.3] font-bold uppercase"
            style={{ borderColor: theme.border, color: mutedColor }}
          >
            {displayPos}
          </span>
        )}
      </div>

      <ol className="m-0 p-0 list-none flex flex-col gap-1.5">
        {visibleSenses.map(({ idx, sense }) => {
          const toggleKey = `${keyPrefix}|${entryIndex}|${sectionIndex}|${idx}`;
          const expanded = expandedExampleKeys.has(toggleKey);
          const highlighted =
            Boolean(selectedReading) &&
            doesSenseMatchReading(sense, selectedReading as DictReadingItem);

          return (
            <li
              key={`${idx}-${sense.gloss.slice(0, 24)}`}
              className={`flex items-start gap-1.5 text-[12.5px] leading-[1.55] min-w-0 ${
                highlighted ? 'border-l-2 border-[#f3c704] pl-1.5' : ''
              }`}
            >
              <span
                className="ef-mono shrink-0 mt-[2px] text-[10.5px] font-bold"
                style={{ color: mutedColor }}
              >
                {idx + 1}.
              </span>
              <div className="min-w-0 flex-1">
                <div className="break-words">
                  {sense.reading && (
                    <span
                      className="ef-mono inline-flex items-center px-1 py-[0.5px] mr-1.5 border text-[9.5px] leading-[1.25] font-bold align-baseline"
                      style={{ borderColor: '#f3c704', color: '#f3c704' }}
                    >
                      {sense.reading}
                    </span>
                  )}
                  {sense.domain && (
                    <span
                      className="ef-mono inline-flex items-center px-1 py-[0.5px] mr-1.5 border text-[9.5px] leading-[1.25] font-bold align-baseline"
                      style={{ borderColor: theme.border, color: mutedColor }}
                    >
                      {sense.domain}
                    </span>
                  )}
                  {sense.gloss}
                </div>
                {sense.examples.length > 0 && (
                  <SenseExampleList
                    examples={sense.examples}
                    toggleKey={toggleKey}
                    expanded={expanded}
                    mutedColor={mutedColor}
                    onToggle={onToggleExamples}
                  />
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

interface DictEntryListProps {
  entryList: DictLookupEntry[];
  primaryHeadword: string;
  activeLang: DictLang;
  activeLangLabel: string;
  responseContextReading: DictContextReading | null;
  targetLabelMap: Map<string, DictLanguageMeta>;
  theme: EbookDictTheme;
  mutedColor: string;
  keyPrefix: string;
  speech: ReturnType<typeof useEnglishSpeechVoices>;
  expandedExampleKeys: Set<string>;
  onToggleExamples: (key: string) => void;
  expandedClassicalKeys: Set<string>;
  onToggleClassical: (key: string) => void;
  expandedReadingsKeys: Set<string>;
  onToggleReadingsExpand: (entryKey: string) => void;
  selectedReadingByEntry: Record<string, string>;
  onSelectReading: (entryKey: string, readingKey: string) => void;
}

function DictEntryList({
  entryList,
  primaryHeadword,
  activeLang,
  activeLangLabel,
  responseContextReading,
  targetLabelMap,
  theme,
  mutedColor,
  keyPrefix,
  speech,
  expandedExampleKeys,
  onToggleExamples,
  expandedClassicalKeys,
  onToggleClassical,
  expandedReadingsKeys,
  onToggleReadingsExpand,
  selectedReadingByEntry,
  onSelectReading,
}: DictEntryListProps) {
  const handleImportedHtmlClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target instanceof Element ? event.target.closest('a') : null;
    if (!target) return;
    const href = target.getAttribute('href') || '';
    if (!href || href === '#' || target.hasAttribute('data-dict-jump')) {
      event.preventDefault();
    }
  };

  return (
    <>
      {entryList.map((entry, entryIndex) => {
        const entryKey = `${keyPrefix}|${entryIndex}`;
        const english = isEnglishEntry(entry, activeLang);
        const readings = entry.readings ?? [];
        const entryContextReading =
          entry.context_reading ??
          (entryIndex === 0 && keyPrefix === 'main' ? responseContextReading : null);
        const selectedKey = selectedReadingByEntry[entryKey] ?? null;
        const selectedReading = selectedKey
          ? readings.find(
              (r, idx) =>
                (normalizeReadingCompare(r.kana || r.reading) || `r-${idx}`) ===
                selectedKey,
            ) ?? null
          : null;

        const filterByReading = Boolean(
          selectedReading &&
            entry.sections.some(sec =>
              sec.items.some(item =>
                doesSenseMatchReading(normalizeSenseItem(item), selectedReading),
              ),
            ),
        );

        const isImported = entry.origin === 'imported';
        const sourceBadgeText = isImported
          ? `本地导入 · ${entry.dict_name || entry.source_name || '导入词典'}`
          : entry.dict_name || entry.source_name || activeLangLabel;

        const showEntryMeta =
          entryList.length > 1 ||
          (Boolean(entry.headword) && entry.headword !== primaryHeadword);
        const entryPitch = !english ? formatPitch(entry.pitch) : '';
        const sanitizedHtml = entry.html_content
          ? sanitizeDictHtml(entry.html_content)
          : '';

        const indexedSections = entry.sections.map((section, index) => ({
          section,
          index,
        }));
        const isClassicalSection = (sec: DictEntrySection) =>
          sec.label.includes('古义');
        const primarySections = indexedSections.filter(
          item => !isClassicalSection(item.section),
        );
        const classicalSections = indexedSections.filter(item =>
          isClassicalSection(item.section),
        );
        const collapseClassical =
          (entry.source_lang || activeLang) === 'zh' &&
          primarySections.length > 0 &&
          classicalSections.length > 0;
        const classicalKey = `${entryKey}|classical`;
        const classicalExpanded = expandedClassicalKeys.has(classicalKey);

        const renderSection = (item: { section: DictEntrySection; index: number }) => (
          <DictSectionBlock
            key={`${item.section.label}-${item.section.pos || ''}-${item.index}`}
            entry={entry}
            section={item.section}
            sectionIndex={item.index}
            entryIndex={entryIndex}
            selectedReading={selectedReading}
            filterByReading={filterByReading}
            targetLabelMap={targetLabelMap}
            theme={theme}
            mutedColor={mutedColor}
            keyPrefix={keyPrefix}
            expandedExampleKeys={expandedExampleKeys}
            onToggleExamples={onToggleExamples}
          />
        );

        return (
          <article
            key={`${entryKey}-${entry.dict_id || ''}-${entry.headword}`}
            className={`flex flex-col gap-2 min-w-0 ${
              entryIndex > 0 ? 'pt-3 border-t' : ''
            }`}
            style={entryIndex > 0 ? { borderTopColor: theme.border } : undefined}
          >
            <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
              <span
                className="ef-mono inline-flex items-center px-1.5 py-[2px] border text-[9.5px] leading-[1.25] font-extrabold max-w-full truncate"
                style={
                  isImported
                    ? {
                        borderColor: '#f3c704',
                        background: theme.isDark
                          ? 'rgba(243,199,4,0.12)'
                          : 'rgba(243,199,4,0.16)',
                        color: theme.fg,
                      }
                    : {
                        borderColor: theme.border,
                        background: theme.barBg,
                        color: mutedColor,
                      }
                }
              >
                {sourceBadgeText}
              </span>
            </div>

            {showEntryMeta && (
              <div
                className="flex items-start justify-between gap-2 pb-1 border-b"
                style={{ borderBottomColor: theme.border }}
              >
                <div className="min-w-0 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                  {entry.headword && (
                    <span className="text-[13px] font-extrabold break-words">
                      {entry.headword}
                    </span>
                  )}
                  {!english && entry.reading && (
                    <span className="ef-mono text-[10.5px] font-bold opacity-70 break-all">
                      {entry.reading}
                    </span>
                  )}
                  {entryPitch && (
                    <span className="ef-mono inline-flex items-center px-1 py-[1px] text-[10px] leading-[1.25] font-extrabold bg-[#f3c704] text-[#181a1f] shrink-0">
                      {entryPitch}
                    </span>
                  )}
                </div>
              </div>
            )}

            {english && (
              <EnglishPronunciationBar
                entry={entry}
                headword={primaryHeadword}
                theme={theme}
                mutedColor={mutedColor}
                speech={speech}
              />
            )}

            {!english && readings.length > 0 && (
              <DictReadingsBar
                readings={readings}
                contextReading={entryContextReading}
                entryKey={entryKey}
                expanded={expandedReadingsKeys.has(entryKey)}
                selectedReadingKey={selectedKey}
                theme={theme}
                mutedColor={mutedColor}
                onToggleExpand={onToggleReadingsExpand}
                onSelectReading={onSelectReading}
              />
            )}

            {selectedReading && (
              <div className="flex items-center justify-between gap-2 min-w-0">
                <span
                  className="ef-mono text-[10px] leading-[1.3] font-bold"
                  style={{ color: mutedColor }}
                >
                  {filterByReading
                    ? `已按读音「${selectedReading.reading}」筛选释义`
                    : `已选中读音「${selectedReading.reading}」（当前释义未分读音）`}
                </span>
                <button
                  type="button"
                  onClick={() => onSelectReading(entryKey, selectedKey as string)}
                  className="ef-pressable p-0 border-0 bg-transparent ef-mono text-[10px] font-bold text-[#f3c704] cursor-pointer hover:opacity-80 shrink-0"
                >
                  恢复全部
                </button>
              </div>
            )}

            {sanitizedHtml ? (
              <div
                onClick={handleImportedHtmlClick}
                className="ef-dict-imported-html text-[12.5px] leading-[1.58] break-words min-w-0 [&_img]:max-w-full [&_img]:h-auto [&_table]:w-full [&_table]:border-collapse [&_a]:text-[#f3c704] [&_a]:underline [&_ul]:pl-4 [&_ul]:my-1 [&_ol]:pl-4 [&_ol]:my-1 [&_p]:my-1"
                style={{ contain: 'layout style', overflowWrap: 'anywhere' }}
                dangerouslySetInnerHTML={{ __html: sanitizedHtml }}
              />
            ) : (
              <>
                {!collapseClassical && indexedSections.map(renderSection)}
                {collapseClassical && (
                  <>
                    {primarySections.map(renderSection)}
                    <div className="flex flex-col gap-1.5 min-w-0">
                      <button
                        type="button"
                        aria-expanded={classicalExpanded}
                        onClick={() => onToggleClassical(classicalKey)}
                        className="ef-pressable self-start p-0 border-0 bg-transparent ef-mono text-[11px] leading-[1.45] font-bold text-[#f3c704] cursor-pointer hover:opacity-80"
                      >
                        {classicalExpanded ? '收起古义考据 ▴' : '展开古义考据 ▾'}
                      </button>
                      {classicalExpanded && classicalSections.map(renderSection)}
                    </div>
                  </>
                )}
              </>
            )}
          </article>
        );
      })}
    </>
  );
}

interface PopoverViewport {
  width: number;
  height: number;
}

interface PopoverGeometry {
  width: number;
  left: number;
  top?: number;
  bottom?: number;
  maxHeight: string;
  above: boolean;
  tickLeft: number;
}

function computePopoverGeometry(
  selection: EbookDictSelection,
  viewportWidth: number,
  viewportHeight: number,
): PopoverGeometry {
  const width = Math.min(POPOVER_WIDTH, Math.max(0, viewportWidth - 24));
  const wordCenter = selection.rect.left + selection.rect.width / 2;
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewportWidth - width - VIEWPORT_MARGIN);
  const left = Math.min(
    Math.max(VIEWPORT_MARGIN, wordCenter - width / 2),
    maxLeft,
  );

  const spaceAbove = selection.rect.top - WORD_GAP;
  const spaceBelow = viewportHeight - selection.rect.bottom - WORD_GAP;
  const above = spaceAbove >= 220 || spaceAbove > spaceBelow;
  const available = Math.max(
    0,
    Math.floor((above ? spaceAbove : spaceBelow) - VIEWPORT_MARGIN),
  );
  const maxHeight =
    available > 0 && available < 390
      ? `min(390px, 50dvh, ${available}px)`
      : 'min(390px, 50dvh)';

  const tickLeft = Math.min(
    Math.max(VIEWPORT_MARGIN, wordCenter - left),
    Math.max(VIEWPORT_MARGIN, width - VIEWPORT_MARGIN),
  );

  return {
    width,
    left,
    ...(above
      ? { bottom: viewportHeight - selection.rect.top + WORD_GAP }
      : { top: selection.rect.bottom + WORD_GAP }),
    maxHeight,
    above,
    tickLeft,
  };
}

interface QueryState {
  key: string;
  response: DictLookupResponse | null;
  loading: boolean;
  error: string | null;
}

const EMPTY_QUERY_STATE: QueryState = {
  key: '',
  response: null,
  loading: false,
  error: null,
};

export function EbookDictPopover({
  selection,
  theme,
  onClose,
  onNavigateSettings,
  onAdjustRange,
}: EbookDictPopoverProps) {
  const { toast } = useToast();
  const rootRef = useRef<HTMLDivElement>(null);
  const openedAtRef = useRef(0);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const speech = useEnglishSpeechVoices();

  const [viewport, setViewport] = useState<PopoverViewport>(() =>
    typeof window === 'undefined'
      ? { width: 1024, height: 768 }
      : { width: window.innerWidth, height: window.innerHeight },
  );
  const [catalog, setCatalog] = useState<DictCatalogResponse | null>(() => cachedCatalog);
  const [langOverride, setLangOverride] = useState<{ key: string; lang: DictLang } | null>(null);
  const [targetLangBySource, setTargetLangBySource] = useState<Record<string, string>>({});
  const [queryState, setQueryState] = useState<QueryState>(EMPTY_QUERY_STATE);
  const [expandedExampleKeys, setExpandedExampleKeys] = useState<Set<string>>(() => new Set());
  const [expandedClassicalKeys, setExpandedClassicalKeys] = useState<Set<string>>(() => new Set());
  const [expandedReadingsKeys, setExpandedReadingsKeys] = useState<Set<string>>(() => new Set());
  const [selectedReadingByEntry, setSelectedReadingByEntry] = useState<Record<string, string>>({});
  const [fallbackExpanded, setFallbackExpanded] = useState(false);

  const hasSelection = Boolean(selection);
  const lookupWord = selection?.word ?? '';
  const normalizedWord = lookupWord.trim();
  const phraseWindow = selection?.phraseWindow;
  const phraseOffset = selection?.phraseOffset;
  const sentenceText = selection?.sentence ?? selection?.context;
  const sentenceOffset = selection?.sentenceOffset;
  const rubyReading = selection?.rubyReading;

  const selectionKey = selection
    ? [
        lookupWord,
        selection.lang,
        phraseWindow ?? '',
        phraseOffset ?? '',
        sentenceText ?? '',
        sentenceOffset ?? '',
        rubyReading ?? '',
      ].join('\u0000')
    : '';

  const activeLang: DictLang = selection
    ? langOverride?.key === selectionKey
      ? langOverride.lang
      : selection.lang
    : 'zh';

  // Fetch and cache dynamic dictionary catalog on mount & refresh when stale on open.
  useEffect(() => {
    let alive = true;
    void loadDictCatalog()
      .then(res => {
        if (alive) setCatalog(res);
      })
      .catch(() => {
        // Keep fallback metadata derived from activeLang/lookup response.
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!hasSelection) return;
    if (cachedCatalog && Date.now() - cachedCatalogAt < CATALOG_CACHE_TTL_MS) return;
    let alive = true;
    void loadDictCatalog(true)
      .then(res => {
        if (alive) setCatalog(res);
      })
      .catch(() => {
        // Non-fatal if offline/reloading.
      });
    return () => {
      alive = false;
    };
  }, [hasSelection]);

  const sourceLanguageOptions = useMemo<DictLanguageMeta[]>(() => {
    const list = catalog?.languages ? [...catalog.languages] : [];
    const normActive = activeLang.toLowerCase();
    if (!list.some(item => item.code.toLowerCase() === normActive)) {
      list.push({
        code: activeLang,
        label: activeLang.toUpperCase(),
        short_label: activeLang.toUpperCase(),
      });
    }
    return list;
  }, [catalog, activeLang]);

  const targetMetaByCode = useMemo(() => {
    const map = new Map<string, DictLanguageMeta>();
    for (const item of catalog?.languages ?? []) {
      map.set(item.code.toLowerCase(), item);
    }
    for (const item of catalog?.target_languages ?? []) {
      map.set(item.code.toLowerCase(), item);
    }
    return map;
  }, [catalog]);

  const targetLanguageOptions = useMemo<DictLanguageMeta[]>(() => {
    const normActive = activeLang.toLowerCase();
    const activeDictTargets: string[] = [];
    for (const dict of catalog?.dicts ?? []) {
      if (dict.source_lang.toLowerCase() === normActive) {
        for (const t of dict.target_langs ?? []) {
          const code = t.toLowerCase();
          if (code && !activeDictTargets.includes(code)) activeDictTargets.push(code);
        }
      }
    }
    if (activeDictTargets.length > 0) {
      return activeDictTargets.map(
        code =>
          targetMetaByCode.get(code) ?? {
            code,
            label: code.toUpperCase(),
            short_label: code.toUpperCase(),
          },
      );
    }
    const langMetaTargets =
      catalog?.languages.find(l => l.code.toLowerCase() === normActive)?.target_langs ?? [];
    if (langMetaTargets.length > 0) {
      return langMetaTargets.map(
        code =>
          targetMetaByCode.get(code.toLowerCase()) ?? {
            code,
            label: code.toUpperCase(),
            short_label: code.toUpperCase(),
          },
      );
    }
    return catalog?.target_languages ?? [];
  }, [catalog, activeLang, targetMetaByCode]);

  const activeTargetLang = useMemo(() => {
    const saved = targetLangBySource[activeLang];
    if (!saved || saved === 'all') return 'all';
    const valid = targetLanguageOptions.some(
      opt => opt.code.toLowerCase() === saved.toLowerCase(),
    );
    return valid ? saved : 'all';
  }, [targetLangBySource, activeLang, targetLanguageOptions]);

  const currentLookupKey =
    selection && normalizedWord
      ? lookupCacheKey(
          activeLang,
          activeTargetLang,
          lookupWord,
          phraseWindow,
          phraseOffset,
          sentenceText,
          sentenceOffset,
          rubyReading,
        )
      : '';

  useEffect(() => {
    const syncViewport = () => {
      const width = window.innerWidth;
      const height = window.innerHeight;
      setViewport(prev =>
        prev.width === width && prev.height === height ? prev : { width, height },
      );
    };
    syncViewport();
    window.addEventListener('resize', syncViewport);
    window.visualViewport?.addEventListener('resize', syncViewport);
    return () => {
      window.removeEventListener('resize', syncViewport);
      window.visualViewport?.removeEventListener('resize', syncViewport);
    };
  }, []);

  useEffect(() => {
    if (!hasSelection) {
      setLangOverride(null);
      speech.cancelSpeech();
    }
  }, [hasSelection, speech.cancelSpeech]);

  useEffect(() => {
    if (hasSelection) openedAtRef.current = performance.now();
  }, [hasSelection, selectionKey]);

  useEffect(() => {
    setExpandedExampleKeys(prev => (prev.size === 0 ? prev : new Set()));
    setExpandedClassicalKeys(prev => (prev.size === 0 ? prev : new Set()));
    setExpandedReadingsKeys(prev => (prev.size === 0 ? prev : new Set()));
    setSelectedReadingByEntry({});
    setFallbackExpanded(false);
  }, [currentLookupKey]);

  useEffect(() => {
    if (!hasSelection || !normalizedWord) {
      setQueryState(prev =>
        prev.key === '' &&
        !prev.loading &&
        prev.response === null &&
        prev.error === null
          ? prev
          : EMPTY_QUERY_STATE,
      );
      return;
    }

    const word = lookupWord;
    const key = lookupCacheKey(
      activeLang,
      activeTargetLang,
      word,
      phraseWindow,
      phraseOffset,
      sentenceText,
      sentenceOffset,
      rubyReading,
    );
    const cached = readLookupCache(key);
    if (cached) {
      setQueryState({ key, response: cached, loading: false, error: null });
      return;
    }

    const controller = new AbortController();
    const candidates =
      activeLang === 'ja'
        ? deinflectJapanese(word)
        : activeLang === 'en'
          ? lemmatizeEnglish(word)
          : [word];
    let alive = true;
    setQueryState({ key, response: null, loading: true, error: null });

    void api
      .lookupDict(
        {
          word,
          lang: activeLang,
          candidates,
          ...(phraseWindow !== undefined ? { phrase_window: phraseWindow } : {}),
          ...(phraseOffset !== undefined ? { phrase_offset: phraseOffset } : {}),
          ...(sentenceText ? { sentence: sentenceText } : {}),
          ...(sentenceOffset !== undefined ? { sentenceOffset } : {}),
          ...(rubyReading ? { ruby: rubyReading } : {}),
          ...(activeTargetLang !== 'all' ? { targetLangs: [activeTargetLang] } : {}),
        },
        controller.signal,
      )
      .then(response => {
        if (!alive || controller.signal.aborted) return;
        writeLookupCache(key, response);
        setQueryState({ key, response, loading: false, error: null });
      })
      .catch((err: unknown) => {
        if (!alive || controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setQueryState({
          key,
          response: null,
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        });
      });

    return () => {
      alive = false;
      controller.abort();
    };
  }, [
    hasSelection,
    lookupWord,
    normalizedWord,
    activeLang,
    activeTargetLang,
    phraseWindow,
    phraseOffset,
    sentenceText,
    sentenceOffset,
    rubyReading,
  ]);

  useEffect(() => {
    if (!hasSelection) return;
    const handlePointerDown = (event: PointerEvent) => {
      const root = rootRef.current;
      const target = event.target;
      if (root && target instanceof Node && root.contains(target)) return;
      if (!(event.timeStamp > openedAtRef.current + 60)) return;
      if (
        target instanceof Element &&
        target.closest('.ef-ebook-article, .ef-ebook-vertical, [data-ebook-reader-stage]')
      ) {
        return;
      }
      onCloseRef.current();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [hasSelection]);

  const stateMatches = currentLookupKey !== '' && queryState.key === currentLookupKey;
  const response = stateMatches ? queryState.response : null;
  const loading =
    hasSelection && Boolean(normalizedWord) && (!stateMatches || queryState.loading);
  const error = stateMatches ? queryState.error : null;
  const entries = response?.entries ?? [];
  const primaryEntry = entries[0];
  const matchedPhrase = response?.matched_phrase?.trim() ?? '';
  const fallbackEntries = response?.fallback_entries ?? [];
  const headword =
    matchedPhrase ||
    response?.matched_word?.trim() ||
    primaryEntry?.headword?.trim() ||
    lookupWord;

  const activeContextReading =
    primaryEntry?.context_reading ?? response?.context_reading ?? null;
  const hasContextReading = Boolean(
    activeContextReading?.reading && activeContextReading.source !== 'none',
  );
  const contextPitch = useMemo(() => {
    if (!hasContextReading || !activeContextReading) return '';
    const norm = normalizeReadingCompare(activeContextReading.reading);
    const matched = primaryEntry?.readings?.find(
      r => normalizeReadingCompare(r.kana || r.reading) === norm,
    );
    if (matched?.pitch?.length) return formatPitch(matched.pitch);
    if ((primaryEntry?.readings?.length ?? 0) <= 1 && primaryEntry?.pitch) {
      return formatPitch(primaryEntry.pitch);
    }
    return '';
  }, [hasContextReading, activeContextReading, primaryEntry]);

  const primaryIsEnglish = isEnglishEntry(primaryEntry, activeLang);
  const headerReading = !primaryIsEnglish ? (primaryEntry?.reading ?? '').trim() : '';
  const headerPitch = !primaryIsEnglish ? formatPitch(primaryEntry?.pitch) : '';
  const showLemma = Boolean(response?.lemma && response.lemma !== response.query);

  const activeLangMeta = useMemo(
    () =>
      sourceLanguageOptions.find(
        l => l.code.toLowerCase() === activeLang.toLowerCase(),
      ),
    [sourceLanguageOptions, activeLang],
  );
  const activeLangLabel = activeLangMeta?.label || activeLang.toUpperCase();

  const geometry = useMemo(
    () =>
      selection
        ? computePopoverGeometry(selection, viewport.width, viewport.height)
        : null,
    [selection, viewport.width, viewport.height],
  );

  const copyPayload = useMemo(() => {
    if (!selection) return '';
    if (!response || response.entries.length === 0) return selection.word;
    const lines: string[] = [];
    const primary =
      response.matched_phrase?.trim() ||
      response.matched_word.trim() ||
      response.entries[0]?.headword?.trim() ||
      selection.word;
    const ctxReading =
      response.entries[0]?.context_reading?.reading ||
      response.context_reading?.reading;
    const headerNote = ctxReading || response.entries[0]?.reading?.trim();
    lines.push(headerNote ? `${primary} ${headerNote}` : primary);
    if (response.lemma && response.lemma !== response.query) {
      lines.push(`原形：${response.lemma}`);
    }
    for (const entry of response.entries) {
      if (entry.headword && entry.headword !== primary) lines.push(entry.headword);
      if (entry.dict_name) lines.push(`[${entry.dict_name}]`);
      if (entry.ipa_uk || entry.ipa_us || entry.ipa_generic) {
        if (entry.ipa_uk && entry.ipa_us && (entry.ipa_same || entry.ipa_uk === entry.ipa_us)) {
          lines.push(`英/美 ${formatIpa(entry.ipa_uk)}`);
        } else {
          const parts: string[] = [];
          if (entry.ipa_uk) parts.push(`英 ${formatIpa(entry.ipa_uk)}`);
          if (entry.ipa_us) parts.push(`美 ${formatIpa(entry.ipa_us)}`);
          if (!parts.length && entry.ipa_generic) parts.push(`通用 ${formatIpa(entry.ipa_generic)}`);
          if (parts.length) lines.push(parts.join('  '));
        }
      }
      if (entry.html_content) {
        const plain = htmlToPlainText(sanitizeDictHtml(entry.html_content));
        if (plain) lines.push(plain);
        continue;
      }
      for (const section of entry.sections) {
        const displayPos =
          normalizeDisplayPos(section.pos, entry.headword) ||
          normalizeDisplayPos(entry.pos, entry.headword);
        const pos = displayPos ? ` ${displayPos}` : '';
        lines.push(`【${section.label || '词条释义'}】${pos}`);
        section.items.forEach((item, index) => {
          const sense = normalizeSenseItem(item);
          const domainPrefix = sense.domain ? `[${sense.domain}] ` : '';
          lines.push(`${index + 1}. ${domainPrefix}${sense.gloss}`);
          const firstExample = sense.examples[0];
          if (firstExample) {
            lines.push(`   例：${firstExample.text}`);
            if (firstExample.reading) lines.push(`   读音：${firstExample.reading}`);
            if (firstExample.translation) lines.push(`   译：${firstExample.translation}`);
          }
        });
      }
    }
    return lines.join('\n').trim();
  }, [selection, response]);

  if (!selection || !geometry) return null;

  const popupStyle: CSSProperties = {
    left: geometry.left,
    ...(geometry.above ? { bottom: geometry.bottom } : { top: geometry.top }),
    width: `min(${POPOVER_WIDTH}px, calc(100vw - 24px))`,
    maxHeight: geometry.maxHeight,
    background: theme.bg,
    color: theme.fg,
    border: `1px solid ${theme.border}`,
  };
  const chipBg = theme.isDark ? 'rgba(255,255,255,0.10)' : 'rgba(0,0,0,0.06)';
  const skeletonBg = theme.isDark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.08)';
  const mutedColor = theme.isDark ? 'rgba(255,255,255,0.66)' : 'rgba(0,0,0,0.56)';

  const handleCopy = async () => {
    const ok = await copyTextSafely(copyPayload || selection.word);
    if (!ok) {
      toast('复制失败，请手动复制');
      return;
    }
    toast(entries.length > 0 ? `已复制「${headword}」释义` : `已复制「${headword}」`);
  };

  const handleSwitchLang = (lang: DictLang) => {
    if (lang === activeLang) return;
    setLangOverride({ key: selectionKey, lang });
  };

  const handleSwitchTargetLang = (targetCode: string) => {
    setTargetLangBySource(prev => ({ ...prev, [activeLang]: targetCode }));
  };

  const handleToggleExamples = (key: string) => {
    setExpandedExampleKeys(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleToggleClassical = (key: string) => {
    setExpandedClassicalKeys(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleToggleReadingsExpand = (entryKey: string) => {
    setExpandedReadingsKeys(prev => {
      const next = new Set(prev);
      if (next.has(entryKey)) next.delete(entryKey);
      else next.add(entryKey);
      return next;
    });
  };

  const handleSelectReading = (entryKey: string, readingKey: string) => {
    setSelectedReadingByEntry(prev => {
      if (prev[entryKey] === readingKey) {
        const next = { ...prev };
        delete next[entryKey];
        return next;
      }
      return { ...prev, [entryKey]: readingKey };
    });
  };

  const handleNavigateSettings = () => {
    onClose();
    onNavigateSettings?.();
  };

  const contextSourceLabel = activeContextReading
    ? CONTEXT_SOURCE_LABELS[activeContextReading.source] ?? '语境读音'
    : '';

  return createPortal(
    <div
      ref={rootRef}
      role="dialog"
      aria-label="词典释义"
      className="ef-anim-pop fixed z-[340] flex flex-col overflow-visible shadow-[0_14px_36px_rgba(0,0,0,0.34)]"
      style={{ ...popupStyle, borderRadius: 0 }}
      onPointerDown={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()}
    >
      <div aria-hidden="true" className="h-[2px] w-full shrink-0 bg-[#f3c704]" />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute z-10 h-[8px] w-[8px] bg-[#f3c704]"
        style={{
          left: geometry.tickLeft,
          transform: 'translateX(-50%) rotate(45deg)',
          ...(geometry.above ? { bottom: -5 } : { top: -5 }),
        }}
      />

      <div
        className="shrink-0 px-3 py-2 border-b"
        style={{ background: theme.barBg, borderBottomColor: theme.border }}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="min-w-0 flex flex-wrap items-center gap-x-1.5 gap-y-1">
              <span className="text-[17px] leading-[1.2] font-extrabold break-words">
                {headword}
              </span>
              {matchedPhrase && (
                <span className="ef-mono inline-flex items-center px-1 py-[1px] text-[10px] leading-[1.25] font-extrabold bg-[#f3c704] text-[#181a1f] shrink-0">
                  短语
                </span>
              )}
              {hasContextReading && activeContextReading ? (
                <span
                  className="ef-mono inline-flex items-center gap-1 px-1.5 py-[1px] border border-[#f3c704] text-[10.5px] leading-[1.3] font-extrabold"
                  style={{
                    background: theme.isDark
                      ? 'rgba(243,199,4,0.16)'
                      : 'rgba(243,199,4,0.22)',
                  }}
                >
                  <span>{activeContextReading.reading}</span>
                  {contextPitch && (
                    <span className="text-[#f3c704] font-extrabold">{contextPitch}</span>
                  )}
                  <span className="px-1 py-[0.5px] text-[9px] leading-[1.2] bg-[#f3c704] text-[#181a1f] font-extrabold">
                    {contextSourceLabel}
                  </span>
                </span>
              ) : (
                <>
                  {headerReading && (
                    <span className="ef-mono text-[11px] leading-[1.3] font-bold opacity-75 break-all">
                      {headerReading}
                    </span>
                  )}
                  {headerPitch && (
                    <span className="ef-mono inline-flex items-center px-1 py-[1px] text-[10px] leading-[1.25] font-extrabold bg-[#f3c704] text-[#181a1f] shrink-0">
                      {headerPitch}
                    </span>
                  )}
                </>
              )}
            </div>
            {showLemma && response?.lemma && (
              <div className="mt-1">
                <span
                  className="ef-mono inline-block px-1.5 py-0.5 text-[10px] leading-[1.3] font-bold border"
                  style={{ background: chipBg, borderColor: theme.border }}
                >
                  原形：{response.lemma}
                </span>
              </div>
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0 flex-wrap justify-end">
            {sourceLanguageOptions.map(langMeta => {
              const active = activeLang.toLowerCase() === langMeta.code.toLowerCase();
              const hasEnabled =
                langMeta.enabled_count === undefined || langMeta.enabled_count > 0;
              return (
                <button
                  key={langMeta.code}
                  type="button"
                  title={
                    hasEnabled
                      ? `切换源语种为${langMeta.label}`
                      : `${langMeta.label}（暂未启用已安装词典）`
                  }
                  aria-label={`切换源语种为${langMeta.label}`}
                  aria-pressed={active}
                  onClick={() => handleSwitchLang(langMeta.code)}
                  className={`ef-pressable ef-mono h-[25px] min-w-[26px] px-1 text-[10.5px] font-extrabold border cursor-pointer ${
                    active
                      ? 'bg-[#f3c704] text-[#181a1f] border-[#f3c704]'
                      : 'bg-transparent hover:border-[#f3c704]'
                  }`}
                  style={
                    active
                      ? undefined
                      : {
                          borderColor: theme.border,
                          color: hasEnabled ? theme.fg : mutedColor,
                        }
                  }
                >
                  {langMeta.short_label || langMeta.code.toUpperCase()}
                </button>
              );
            })}
            <button
              type="button"
              title="复制词条释义"
              aria-label="复制词条释义"
              onClick={() => void handleCopy()}
              className="ef-pressable h-[25px] px-1.5 border text-[10.5px] font-extrabold cursor-pointer opacity-85 hover:opacity-100 bg-transparent"
              style={{ borderColor: theme.border, color: theme.fg }}
            >
              复制
            </button>
            <button
              type="button"
              title="关闭词典"
              aria-label="关闭词典"
              onClick={onClose}
              className="ef-pressable w-[26px] h-[25px] p-0 inline-flex items-center justify-center border text-[12px] font-extrabold cursor-pointer opacity-85 hover:opacity-100 bg-transparent"
              style={{ borderColor: theme.border, color: theme.fg }}
            >
              ✕
            </button>
          </div>
        </div>

        {targetLanguageOptions.length > 0 && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1">
            <span
              className="ef-mono text-[9.5px] leading-none font-bold mr-0.5"
              style={{ color: mutedColor }}
            >
              释义：
            </span>
            <button
              type="button"
              aria-pressed={activeTargetLang === 'all'}
              onClick={() => handleSwitchTargetLang('all')}
              className={`ef-pressable ef-mono h-[21px] px-1.5 border text-[10px] leading-none font-extrabold cursor-pointer ${
                activeTargetLang === 'all'
                  ? 'bg-[#f3c704] text-[#181a1f] border-[#f3c704]'
                  : 'bg-transparent hover:border-[#f3c704]'
              }`}
              style={
                activeTargetLang === 'all'
                  ? undefined
                  : { borderColor: theme.border, color: theme.fg }
              }
            >
              全部
            </button>
            {targetLanguageOptions.map(tgt => {
              const active = activeTargetLang.toLowerCase() === tgt.code.toLowerCase();
              return (
                <button
                  key={tgt.code}
                  type="button"
                  aria-label={`仅看${tgt.label}释义`}
                  aria-pressed={active}
                  onClick={() => handleSwitchTargetLang(tgt.code)}
                  className={`ef-pressable ef-mono h-[21px] px-1.5 border text-[10px] leading-none font-extrabold cursor-pointer ${
                    active
                      ? 'bg-[#f3c704] text-[#181a1f] border-[#f3c704]'
                      : 'bg-transparent hover:border-[#f3c704]'
                  }`}
                  style={
                    active
                      ? undefined
                      : { borderColor: theme.border, color: theme.fg }
                  }
                >
                  {tgt.label || tgt.short_label || tgt.code.toUpperCase()}
                </button>
              );
            })}
          </div>
        )}

        {selection.canAdjustRange && onAdjustRange && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1">
            <span
              className="ef-mono text-[9.5px] leading-none font-bold"
              style={{ color: mutedColor }}
            >
              选区微调：
            </span>
            <span
              className="ef-mono text-[9.5px] leading-none font-bold"
              style={{ color: mutedColor }}
            >
              左
            </span>
            <button
              type="button"
              title="向左扩展选区"
              aria-label="向左扩展选区"
              onClick={() => onAdjustRange('left', 1)}
              className="ef-pressable h-[24px] px-1.5 border text-[10px] leading-none font-extrabold cursor-pointer bg-transparent opacity-85 hover:opacity-100"
              style={{ borderColor: theme.border, color: theme.fg }}
            >
              ← 扩
            </button>
            <button
              type="button"
              title="向右收缩选区左边缘"
              aria-label="向右收缩选区左边缘"
              onClick={() => onAdjustRange('left', -1)}
              className="ef-pressable h-[24px] px-1.5 border text-[10px] leading-none font-extrabold cursor-pointer bg-transparent opacity-85 hover:opacity-100"
              style={{ borderColor: theme.border, color: theme.fg }}
            >
              缩 →
            </button>
            <span
              aria-hidden="true"
              className="mx-0.5 h-[14px] w-px"
              style={{ background: theme.border }}
            />
            <span
              className="ef-mono text-[9.5px] leading-none font-bold"
              style={{ color: mutedColor }}
            >
              右
            </span>
            <button
              type="button"
              title="向左收缩选区右边缘"
              aria-label="向左收缩选区右边缘"
              onClick={() => onAdjustRange('right', -1)}
              className="ef-pressable h-[24px] px-1.5 border text-[10px] leading-none font-extrabold cursor-pointer bg-transparent opacity-85 hover:opacity-100"
              style={{ borderColor: theme.border, color: theme.fg }}
            >
              ← 缩
            </button>
            <button
              type="button"
              title="向右扩展选区"
              aria-label="向右扩展选区"
              onClick={() => onAdjustRange('right', 1)}
              className="ef-pressable h-[24px] px-1.5 border text-[10px] leading-none font-extrabold cursor-pointer bg-transparent opacity-85 hover:opacity-100"
              style={{ borderColor: theme.border, color: theme.fg }}
            >
              扩 →
            </button>
          </div>
        )}
      </div>

      <div className="overflow-y-auto overscroll-contain flex-1 min-h-0 px-3 py-3">
        {loading ? (
          <div role="status" aria-live="polite" className="flex flex-col gap-2">
            <div className="ef-mono text-[11px] font-bold" style={{ color: mutedColor }}>
              正在检索词典...
            </div>
            <div className="animate-pulse flex flex-col gap-2" aria-hidden="true">
              {[100, 84, 68].map((width, index) => (
                <div
                  key={index}
                  className="h-[11px]"
                  style={{ width: `${width}%`, background: skeletonBg }}
                />
              ))}
            </div>
          </div>
        ) : error ? (
          <div className="flex flex-col gap-1.5">
            <div className="text-[13px] font-extrabold">词典检索失败</div>
            <div
              className="ef-mono text-[11px] leading-relaxed break-words"
              style={{ color: mutedColor }}
            >
              {error}
            </div>
          </div>
        ) : !response ? null : !response.installed ? (
          <div className="flex flex-col gap-3">
            <div className="text-[13px] font-extrabold">
              尚未安装{activeLangLabel}离线词典库
            </div>
            <div className="text-[12px] leading-relaxed" style={{ color: mutedColor }}>
              安装官方离线词典包或导入本地词典后，即可在阅读时直接查询释义。
            </div>
            {onNavigateSettings && (
              <button
                type="button"
                onClick={handleNavigateSettings}
                className="ef-pressable self-start h-[30px] px-2.5 border text-[11.5px] font-extrabold cursor-pointer bg-[#f3c704] text-[#181a1f] border-[#f3c704]"
              >
                前往系统设置安装
              </button>
            )}
          </div>
        ) : entries.length === 0 ? (
          <div className="flex flex-col gap-2">
            <div className="text-[13px] font-extrabold break-words">
              词典中未收录「{response.query || selection.word}」
            </div>
            {response.enabled_dict_count === 0 ? (
              <div className="text-[12px] leading-relaxed" style={{ color: mutedColor }}>
                当前源语种与目标释义筛选下没有已启用的词典，请切换「全部」释义或在设置中启用对应词典。
              </div>
            ) : (
              <div className="text-[12px] leading-relaxed" style={{ color: mutedColor }}>
                可切换上方源语种标签或将目标释义切换为「全部」重新查询。
              </div>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-3.5">
            <DictEntryList
              entryList={entries}
              primaryHeadword={headword}
              activeLang={activeLang}
              activeLangLabel={activeLangLabel}
              responseContextReading={response.context_reading ?? null}
              targetLabelMap={targetMetaByCode}
              theme={theme}
              mutedColor={mutedColor}
              keyPrefix="main"
              speech={speech}
              expandedExampleKeys={expandedExampleKeys}
              onToggleExamples={handleToggleExamples}
              expandedClassicalKeys={expandedClassicalKeys}
              onToggleClassical={handleToggleClassical}
              expandedReadingsKeys={expandedReadingsKeys}
              onToggleReadingsExpand={handleToggleReadingsExpand}
              selectedReadingByEntry={selectedReadingByEntry}
              onSelectReading={handleSelectReading}
            />
            {matchedPhrase && fallbackEntries.length > 0 && (
              <div
                className="pt-2 border-t"
                style={{ borderTopColor: theme.border }}
              >
                <button
                  type="button"
                  onClick={() => setFallbackExpanded(prev => !prev)}
                  className="ef-pressable w-full px-0 py-1 border-0 bg-transparent text-left ef-mono text-[11px] leading-[1.45] font-bold text-[#f3c704] cursor-pointer hover:opacity-80"
                >
                  {fallbackExpanded
                    ? `收起单词「${selection.word}」释义 ▴`
                    : `查看单词「${selection.word}」释义 ▾`}
                </button>
                {fallbackExpanded && (
                  <div className="mt-2 flex flex-col gap-3">
                    <DictEntryList
                      entryList={fallbackEntries}
                      primaryHeadword={headword}
                      activeLang={activeLang}
                      activeLangLabel={activeLangLabel}
                      responseContextReading={null}
                      targetLabelMap={targetMetaByCode}
                      theme={theme}
                      mutedColor={mutedColor}
                      keyPrefix="fallback"
                      speech={speech}
                      expandedExampleKeys={expandedExampleKeys}
                      onToggleExamples={handleToggleExamples}
                      expandedClassicalKeys={expandedClassicalKeys}
                      onToggleClassical={handleToggleClassical}
                      expandedReadingsKeys={expandedReadingsKeys}
                      onToggleReadingsExpand={handleToggleReadingsExpand}
                      selectedReadingByEntry={selectedReadingByEntry}
                      onSelectReading={handleSelectReading}
                    />
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
