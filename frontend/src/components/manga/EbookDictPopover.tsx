import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import {
  api,
  type DictExampleItem,
  type DictEntrySection,
  type DictLookupEntry,
  type DictLookupResponse,
} from '../../api/client';
import {
  deinflectJapanese,
  lemmatizeEnglish,
  type DictLang,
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
}

export interface EbookDictPopoverProps {
  selection: EbookDictSelection | null;
  theme: EbookDictTheme;
  onClose: () => void;
  onNavigateSettings?: () => void;
  onAdjustRange?: (side: 'left' | 'right', delta: -1 | 1) => void;
}

const LOOKUP_CACHE_LIMIT = 64;
const POPOVER_WIDTH = 360;
const VIEWPORT_MARGIN = 12;
const WORD_GAP = 10;
const LANG_ORDER: DictLang[] = ['zh', 'en', 'ja'];
const LANG_LABEL: Record<DictLang, string> = { zh: '中文', en: '英文', ja: '日文' };
const LANG_SHORT: Record<DictLang, string> = { zh: '中', en: 'EN', ja: '日' };
const KNOWN_SECTION_LABELS = new Set([
  '现代释义',
  '成语释义',
  '古义考据',
  '中文释义',
  '中日释义',
  '日日释义',
  '日英释义',
  '英中释义',
  '英英释义',
]);
const SECTION_ORDER: Record<DictLang, string[]> = {
  ja: ['中日释义', '日日释义', '日英释义'],
  en: ['英中释义', '英英释义'],
  zh: ['现代释义', '成语释义', '中文释义', '古义考据'],
};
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

const lookupCache = new Map<string, DictLookupResponse>();

function lookupCacheKey(
  lang: DictLang,
  word: string,
  phraseWindow?: string,
  phraseOffset?: number,
): string {
  return [
    lang,
    word.trim().toLowerCase(),
    phraseWindow ?? '',
    phraseOffset === undefined ? '' : String(phraseOffset),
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

  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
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
    const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
    document.body.removeChild(textarea);
    previousFocus?.focus({ preventScroll: true });
    return Boolean(ok);
  } catch {
    if (textarea.parentNode) textarea.parentNode.removeChild(textarea);
    previousFocus?.focus({ preventScroll: true });
    return false;
  }
}

function resolveSectionLabel(rawLabel: string, lang: DictLang): string {
  const label = (rawLabel || '').trim();
  if (KNOWN_SECTION_LABELS.has(label)) {
    if (lang === 'ja' && label === '英英释义') return '日英释义';
    return label;
  }
  const lower = label.toLowerCase();
  if (/日英|ja\s*[-_/]?\s*en|jp\s*[-_/]?\s*en|japanese\s*[-_/]?\s*english/.test(lower)) {
    return '日英释义';
  }
  if (/古义|说文/.test(lower)) return '古义考据';
  if (/现代/.test(lower)) return '现代释义';
  if (/成语/.test(lower)) return '成语释义';
  if (/英英|en\s*[-_/]?\s*en|english\s*[-_/]?\s*english/.test(lower)) {
    return lang === 'ja' ? '日英释义' : '英英释义';
  }
  if (/中日|ja\s*[-_/]?\s*zh|jp\s*[-_/]?\s*zh|japanese\s*[-_/]?\s*chinese/.test(lower)) return '中日释义';
  if (/日日|ja\s*[-_/]?\s*ja|jp\s*[-_/]?\s*jp|japanese/.test(lower)) return '日日释义';
  if (/英中|en\s*[-_/]?\s*zh|en\s*[-_/]?\s*cn|english\s*[-_/]?\s*chinese/.test(lower)) return '英中释义';
  if (/中文|zh|cn|chinese/.test(lower)) {
    if (lang === 'ja') return '中日释义';
    if (lang === 'en') return '英中释义';
    return '中文释义';
  }
  if (lang === 'ja') return /英|en/.test(lower) ? '日英释义' : '日日释义';
  if (lang === 'en') return '英中释义';
  return '中文释义';
}

function sectionOrderRank(resolvedLabel: string, lang: DictLang): number {
  const index = SECTION_ORDER[lang].indexOf(resolvedLabel);
  return index === -1 ? SECTION_ORDER[lang].length : index;
}

function sortEntrySections(sections: DictEntrySection[], lang: DictLang): DictEntrySection[] {
  return sections
    .map((section, index) => ({
      section,
      index,
      resolvedLabel: resolveSectionLabel(section.label, lang),
    }))
    .sort((a, b) => {
      const rankDiff =
        sectionOrderRank(a.resolvedLabel, lang) - sectionOrderRank(b.resolvedLabel, lang);
      return rankDiff !== 0 ? rankDiff : a.index - b.index;
    })
    .map(item => item.section);
}

function normalizeDisplayPos(rawPos: string | undefined, headword: string): string {
  const value = (rawPos || '').trim();
  if (!value) return '';
  const lower = value.toLowerCase();
  if (lower === 'unknown') return '';
  if (
    headword.trim().length > 1 &&
    (lower === 'character' || lower === 'char')
  ) {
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

function formatReading(reading: string | undefined, lang: DictLang): string {
  const value = (reading || '').trim();
  if (!value) return '';
  if (lang === 'en' && !value.startsWith('/') && !value.startsWith('[')) return `/${value}/`;
  return value;
}

function formatPitch(pitch: string | undefined): string {
  const value = (pitch || '').trim();
  if (!value) return '';
  return value.startsWith('[') && value.endsWith(']') ? value : `[${value}]`;
}

function normalizeSenseItem(item: DictEntrySection['items'][number]): {
  gloss: string;
  domain: string;
  examples: DictExampleItem[];
} {
  if (typeof item === 'string') {
    return { gloss: item, domain: '', examples: [] };
  }
  const rawDomain = (item as { domain?: unknown }).domain;
  const domain = typeof rawDomain === 'string' ? rawDomain.trim() : '';
  const examples = (item.examples ?? []).filter(example => {
    const text = (example?.text ?? '').trim();
    return text !== '' && text !== '无' && text !== '暂无';
  });
  return { gloss: item.gloss, domain, examples };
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

interface DictSectionBlockProps {
  entry: DictLookupEntry;
  section: DictEntrySection;
  sectionIndex: number;
  entryIndex: number;
  activeLang: DictLang;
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
  activeLang,
  theme,
  mutedColor,
  keyPrefix,
  expandedExampleKeys,
  onToggleExamples,
}: DictSectionBlockProps) {
  const displayPos =
    normalizeDisplayPos(section.pos, entry.headword) ||
    normalizeDisplayPos(entry.pos, entry.headword);
  return (
    <section
      key={`${section.label}-${section.pos || ''}-${sectionIndex}`}
      className="flex flex-col gap-1.5 min-w-0"
    >
      <div className="flex flex-wrap items-center gap-1.5 min-w-0">
        <span
          className="ef-mono inline-flex items-center px-1.5 py-[2px] border text-[10px] leading-[1.3] font-extrabold"
          style={{ background: theme.barBg, borderColor: theme.border }}
        >
          {resolveSectionLabel(section.label, activeLang)}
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
        {section.items.map((item, itemIndex) => {
          const sense = normalizeSenseItem(item);
          const toggleKey = `${keyPrefix}|${entryIndex}|${sectionIndex}|${itemIndex}`;
          const expanded = expandedExampleKeys.has(toggleKey);
          return (
            <li
              key={`${itemIndex}-${sense.gloss.slice(0, 24)}`}
              className="flex items-start gap-1.5 text-[12.5px] leading-[1.55] min-w-0"
            >
              <span
                className="ef-mono shrink-0 mt-[2px] text-[10.5px] font-bold"
                style={{ color: mutedColor }}
              >
                {itemIndex + 1}.
              </span>
              <div className="min-w-0 flex-1">
                <div className="break-words">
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
  theme: EbookDictTheme;
  mutedColor: string;
  keyPrefix: string;
  expandedExampleKeys: Set<string>;
  onToggleExamples: (key: string) => void;
  expandedClassicalKeys: Set<string>;
  onToggleClassical: (key: string) => void;
}

function DictEntryList({
  entryList,
  primaryHeadword,
  activeLang,
  theme,
  mutedColor,
  keyPrefix,
  expandedExampleKeys,
  onToggleExamples,
  expandedClassicalKeys,
  onToggleClassical,
}: DictEntryListProps) {
  return (
    <>
      {entryList.map((entry, entryIndex) => {
        const entryReading = formatReading(entry.reading, activeLang);
        const entryPitch = formatPitch(entry.pitch);
        const showEntryMeta =
          entryList.length > 1 ||
          (Boolean(entry.headword) && entry.headword !== primaryHeadword);
        const orderedSections = sortEntrySections(entry.sections, activeLang).map(
          (section, index) => ({
            section,
            index,
            resolvedLabel: resolveSectionLabel(section.label, activeLang),
          }),
        );
        const primarySections = orderedSections.filter(
          item => item.resolvedLabel !== '古义考据',
        );
        const classicalSections = orderedSections.filter(
          item => item.resolvedLabel === '古义考据',
        );
        const collapseClassical =
          activeLang === 'zh' &&
          primarySections.length > 0 &&
          classicalSections.length > 0;
        const classicalKey = `${keyPrefix}|classical|${entryIndex}`;
        const classicalExpanded = expandedClassicalKeys.has(classicalKey);
        const renderSection = (item: { section: DictEntrySection; index: number }) => (
          <DictSectionBlock
            key={`${item.section.label}-${item.section.pos || ''}-${item.index}`}
            entry={entry}
            section={item.section}
            sectionIndex={item.index}
            entryIndex={entryIndex}
            activeLang={activeLang}
            theme={theme}
            mutedColor={mutedColor}
            keyPrefix={keyPrefix}
            expandedExampleKeys={expandedExampleKeys}
            onToggleExamples={onToggleExamples}
          />
        );
        return (
          <article
            key={`${keyPrefix}-${entry.headword}-${entryIndex}`}
            className="flex flex-col gap-2 min-w-0"
          >
            {showEntryMeta && (
              <div
                className="flex items-start justify-between gap-2 pb-1.5 border-b"
                style={{ borderBottomColor: theme.border }}
              >
                <div className="min-w-0 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                  {entry.headword && (
                    <span className="text-[13px] font-extrabold break-words">
                      {entry.headword}
                    </span>
                  )}
                  {entryReading && (
                    <span className="ef-mono text-[10.5px] font-bold opacity-70 break-all">
                      {entryReading}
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

            {!collapseClassical && orderedSections.map(renderSection)}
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
  const above = spaceAbove >= 200 || spaceAbove > spaceBelow;
  const available = Math.max(
    0,
    Math.floor((above ? spaceAbove : spaceBelow) - VIEWPORT_MARGIN),
  );
  const maxHeight =
    available > 0 && available < 340
      ? `min(340px, 46dvh, ${available}px)`
      : 'min(340px, 46dvh)';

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

  const [viewport, setViewport] = useState<PopoverViewport>(() =>
    typeof window === 'undefined'
      ? { width: 1024, height: 768 }
      : { width: window.innerWidth, height: window.innerHeight },
  );
  const [langOverride, setLangOverride] = useState<{ key: string; lang: DictLang } | null>(null);
  const [queryState, setQueryState] = useState<QueryState>(EMPTY_QUERY_STATE);
  const [expandedExampleKeys, setExpandedExampleKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const [expandedClassicalKeys, setExpandedClassicalKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const [fallbackExpanded, setFallbackExpanded] = useState(false);

  const hasSelection = Boolean(selection);
  const lookupWord = selection?.word ?? '';
  const normalizedWord = lookupWord.trim();
  const phraseWindow = selection?.phraseWindow;
  const phraseOffset = selection?.phraseOffset;
  const selectionKey = selection
    ? [
        lookupWord,
        selection.lang,
        phraseWindow ?? '',
        phraseOffset ?? '',
      ].join('\u0000')
    : '';
  const activeLang: DictLang = selection
    ? langOverride?.key === selectionKey
      ? langOverride.lang
      : selection.lang
    : 'zh';
  const currentLookupKey =
    selection && normalizedWord
      ? lookupCacheKey(activeLang, lookupWord, phraseWindow, phraseOffset)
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
    if (!hasSelection) setLangOverride(null);
  }, [hasSelection]);

  useEffect(() => {
    if (hasSelection) openedAtRef.current = performance.now();
  }, [hasSelection, selectionKey]);

  useEffect(() => {
    setExpandedExampleKeys(prev => (prev.size === 0 ? prev : new Set()));
    setExpandedClassicalKeys(prev => (prev.size === 0 ? prev : new Set()));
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
    const key = lookupCacheKey(activeLang, word, phraseWindow, phraseOffset);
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
          ...(phraseWindow !== undefined
            ? { phrase_window: phraseWindow }
            : {}),
          ...(phraseOffset !== undefined
            ? { phrase_offset: phraseOffset }
            : {}),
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
    phraseWindow,
    phraseOffset,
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
  const readingText = formatReading(primaryEntry?.reading, activeLang);
  const pitchText = formatPitch(primaryEntry?.pitch);
  const showLemma = Boolean(response?.lemma && response.lemma !== response.query);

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
    const reading = response.entries[0]?.reading?.trim();
    lines.push(reading ? `${primary} ${formatReading(reading, activeLang)}` : primary);
    if (response.lemma && response.lemma !== response.query) {
      lines.push(`原形：${response.lemma}`);
    }
    for (const entry of response.entries) {
      if (entry.headword && entry.headword !== primary) lines.push(entry.headword);
      for (const section of sortEntrySections(entry.sections, activeLang)) {
        const displayPos =
          normalizeDisplayPos(section.pos, entry.headword) ||
          normalizeDisplayPos(entry.pos, entry.headword);
        const pos = displayPos ? ` ${displayPos}` : '';
        lines.push(`【${resolveSectionLabel(section.label, activeLang)}】${pos}`);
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
  }, [selection, response, activeLang]);

  if (!selection || !geometry) return null;

  const popupStyle: CSSProperties = {
    left: geometry.left,
    ...(geometry.above ? { bottom: geometry.bottom } : { top: geometry.top }),
    width: 'min(360px, calc(100vw - 24px))',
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

  const handleNavigateSettings = () => {
    onClose();
    onNavigateSettings?.();
  };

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
          <div className="min-w-0 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
            <span className="text-[17px] leading-[1.2] font-extrabold break-words">
              {headword}
            </span>
            {matchedPhrase && (
              <span className="ef-mono inline-flex items-center px-1 py-[1px] text-[10px] leading-[1.25] font-extrabold bg-[#f3c704] text-[#181a1f] shrink-0">
                短语
              </span>
            )}
            {readingText && (
              <span className="ef-mono text-[11px] leading-[1.3] font-bold opacity-70 break-all">
                {readingText}
              </span>
            )}
            {pitchText && (
              <span className="ef-mono inline-flex items-center px-1 py-[1px] text-[10px] leading-[1.25] font-extrabold bg-[#f3c704] text-[#181a1f] shrink-0">
                {pitchText}
              </span>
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

        <div className="flex items-center gap-1 shrink-0">
          {LANG_ORDER.map(lang => {
            const active = activeLang === lang;
            return (
              <button
                key={lang}
                type="button"
                aria-label={`切换为${LANG_LABEL[lang]}词典`}
                aria-pressed={active}
                onClick={() => handleSwitchLang(lang)}
                className={`ef-pressable ef-mono h-[25px] min-w-[26px] px-1 text-[10.5px] font-extrabold border cursor-pointer ${
                  active
                    ? 'bg-[#f3c704] text-[#181a1f] border-[#f3c704]'
                    : 'bg-transparent hover:border-[#f3c704]'
                }`}
                style={active ? undefined : { borderColor: theme.border, color: theme.fg }}
              >
                {LANG_SHORT[lang]}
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
              尚未安装{LANG_LABEL[activeLang]}离线词典库
            </div>
            <div className="text-[12px] leading-relaxed" style={{ color: mutedColor }}>
              安装离线词典库后，即可在阅读时直接查询释义。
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
            <div className="text-[12px] leading-relaxed" style={{ color: mutedColor }}>
              可切换上方 中 / EN / 日 语言标签，按对应文字语种重新查询。
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-3.5">
            <DictEntryList
              entryList={entries}
              primaryHeadword={headword}
              activeLang={activeLang}
              theme={theme}
              mutedColor={mutedColor}
              keyPrefix="main"
              expandedExampleKeys={expandedExampleKeys}
              onToggleExamples={handleToggleExamples}
              expandedClassicalKeys={expandedClassicalKeys}
              onToggleClassical={handleToggleClassical}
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
                      theme={theme}
                      mutedColor={mutedColor}
                      keyPrefix="fallback"
                      expandedExampleKeys={expandedExampleKeys}
                      onToggleExamples={handleToggleExamples}
                      expandedClassicalKeys={expandedClassicalKeys}
                      onToggleClassical={handleToggleClassical}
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
