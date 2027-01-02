export type DictLang = 'zh' | 'en' | 'ja';

export interface RectBox {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

export interface SegmentedHit {
  word: string;
  lang: DictLang;
  range: Range;
  rect: RectBox;
  rects: RectBox[];
  context: string;
  windowText: string;
  windowOffset: number;
  sentence: string;
  sentenceOffset: number;
  rubyReading?: string;
}

const HIRAGANA_KATAKANA_RE = /[\u3040-\u309F\u30A0-\u30FF]/;
const CJK_IDEOGRAPH_RE = /[\u4E00-\u9FFF]/;
const CJK_OR_KANA_RE = /[\u3040-\u30FF\u4E00-\u9FFF]/;
const ASCII_WORD_CHAR_RE = /[A-Za-z0-9'-]/;
const ASCII_LETTER_RE = /[A-Za-z]/;
const CONTEXT_RADIUS = 30;
const PHRASE_WINDOW_RADIUS = 80;
const SENTENCE_BOUNDARY_RADIUS = 80;
const SENTENCE_TERMINATOR_RE = /[。！？!?\n]/;
const BLOCK_SELECTOR =
  'p, div, li, blockquote, h1, h2, h3, h4, h5, h6, td, dd, dt';
const RUBY_ANNOTATION_SELECTOR = 'rt, rp';

function trimPunctuation(text: string): string {
  return (text || '').replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, '');
}

function hasJapaneseBookLang(bookLang?: string): boolean {
  const normalized = (bookLang || '').trim().toLowerCase();
  return normalized.startsWith('ja') || normalized.startsWith('jp');
}

function hasNearbyKana(context: string | undefined, text: string): boolean {
  if (!context) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  const idx = context.indexOf(trimmed);
  if (idx < 0) return HIRAGANA_KATAKANA_RE.test(context);
  const local = context.slice(
    Math.max(0, idx - 40),
    Math.min(context.length, idx + trimmed.length + 40),
  );
  return HIRAGANA_KATAKANA_RE.test(local);
}

export function detectTextLang(text: string, bookLang?: string, context?: string): DictLang {
  const trimmed = trimPunctuation(text);
  if (!trimmed) return 'zh';
  if (HIRAGANA_KATAKANA_RE.test(trimmed)) return 'ja';

  const hasCjk = CJK_IDEOGRAPH_RE.test(trimmed);
  if (!hasCjk && ASCII_LETTER_RE.test(trimmed)) return 'en';

  if (hasCjk) {
    if (hasJapaneseBookLang(bookLang) || hasNearbyKana(context, trimmed)) return 'ja';
    return 'zh';
  }
  return 'zh';
}

interface CaretPositionLike {
  offsetNode: Node;
  offset: number;
}

interface CaretDocument {
  caretPositionFromPoint?: (x: number, y: number) => CaretPositionLike | null;
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
}

interface WordLikeSegment {
  segment: string;
  index: number;
  isWordLike?: boolean;
}

interface WordSegmenter {
  segment(input: string): Iterable<WordLikeSegment>;
}

type WordSegmenterCtor = new (
  locale: string,
  options: { granularity: 'word' },
) => WordSegmenter;

function getWordSegmenter(locale: 'zh' | 'ja'): WordSegmenter | null {
  const ctor = (Intl as unknown as { Segmenter?: WordSegmenterCtor }).Segmenter;
  if (!ctor) return null;
  try {
    return new ctor(locale, { granularity: 'word' });
  } catch {
    return null;
  }
}

function isAsciiWordChar(char: string | undefined): boolean {
  return Boolean(char && ASCII_WORD_CHAR_RE.test(char));
}

function isCjkOrKanaChar(char: string | undefined): boolean {
  return Boolean(char && CJK_OR_KANA_RE.test(char));
}

function trimAsciiWord(str: string, start: number, end: number): { start: number; end: number } {
  while (start < end && /['-]/.test(str[start])) start += 1;
  while (end > start && /['-]/.test(str[end - 1])) end -= 1;
  return { start, end };
}

function expandAsciiAt(str: string, offset: number): { start: number; end: number } | null {
  let anchor = -1;
  if (isAsciiWordChar(str[offset])) anchor = offset;
  else if (offset > 0 && isAsciiWordChar(str[offset - 1])) anchor = offset - 1;
  if (anchor < 0) return null;

  let start = anchor;
  let end = anchor + 1;
  while (start > 0 && isAsciiWordChar(str[start - 1])) start -= 1;
  while (end < str.length && isAsciiWordChar(str[end])) end += 1;
  ({ start, end } = trimAsciiWord(str, start, end));
  if (start >= end || !ASCII_LETTER_RE.test(str.slice(start, end))) return null;
  return { start, end };
}

function isMeaningfulSegment(segment: WordLikeSegment): boolean {
  if (segment.isWordLike === false) return false;
  if (segment.isWordLike === true) return true;
  return [...segment.segment].some(char => isCjkOrKanaChar(char));
}

function trimCjkRange(
  str: string,
  start: number,
  end: number,
): { start: number; end: number } {
  while (start < end && !isCjkOrKanaChar(str[start])) start += 1;
  while (end > start && !isCjkOrKanaChar(str[end - 1])) end -= 1;
  return { start, end };
}

function segmentCjkAt(
  str: string,
  offset: number,
  locale: 'zh' | 'ja',
): { start: number; end: number } | null {
  const segmenter = getWordSegmenter(locale);
  if (segmenter) {
    const segments = Array.from(segmenter.segment(str));
    const findCovering = (index: number): WordLikeSegment | undefined =>
      segments.find(seg => seg.index <= index && index < seg.index + seg.segment.length);

    const atOffset = findCovering(offset);
    let chosen = atOffset && isMeaningfulSegment(atOffset) ? atOffset : undefined;
    if (!chosen && offset > 0) {
      const previous = findCovering(offset - 1);
      if (previous && isMeaningfulSegment(previous)) chosen = previous;
    }
    if (!chosen) return null;

    const start = Math.max(0, chosen.index);
    const end = Math.min(str.length, chosen.index + chosen.segment.length);
    return trimCjkRange(str, start, end);
  }

  let anchor = -1;
  if (isCjkOrKanaChar(str[offset])) anchor = offset;
  else if (offset > 0 && isCjkOrKanaChar(str[offset - 1])) anchor = offset - 1;
  if (anchor < 0) return null;

  let start = anchor;
  let end = anchor + 1;
  while (end - start < 4 && start > 0 && isCjkOrKanaChar(str[start - 1])) start -= 1;
  while (end - start < 4 && end < str.length && isCjkOrKanaChar(str[end])) end += 1;
  return start < end ? { start, end } : null;
}

function locateCaret(clientX: number, clientY: number): CaretPositionLike | null {
  const doc = document as unknown as CaretDocument;
  try {
    const position = doc.caretPositionFromPoint?.(clientX, clientY);
    if (position?.offsetNode) {
      return { offsetNode: position.offsetNode, offset: position.offset };
    }
  } catch {
    // Fall through to the WebKit-style range API.
  }
  try {
    const range = doc.caretRangeFromPoint?.(clientX, clientY);
    if (range) {
      return { offsetNode: range.startContainer, offset: range.startOffset };
    }
  } catch {
    // No caret API is available for this browser.
  }
  return null;
}

export function isInsideRubyAnnotation(node: Node | null): boolean {
  let current: Node | null = node;
  while (current) {
    if (current.nodeType === Node.ELEMENT_NODE) {
      const tag = (current as Element).tagName.toLowerCase();
      if (tag === 'rt' || tag === 'rp') return true;
    }
    current = current.parentNode;
  }
  return false;
}

export function extractRangeTextExcludingRuby(range: Range): string {
  try {
    if (isInsideRubyAnnotation(range.commonAncestorContainer)) return '';
    const fragment = range.cloneContents();
    fragment.querySelectorAll(RUBY_ANNOTATION_SELECTOR).forEach(el => el.remove());
    return (fragment.textContent || '').replace(/\s+/g, ' ').trim();
  } catch {
    return '';
  }
}

export interface BlockTextSegment {
  node: Text;
  start: number;
  end: number;
}

export interface BlockTextMap {
  block: HTMLElement;
  fullText: string;
  segments: BlockTextSegment[];
  domPointToTextIndex: (node: Node, offset: number) => number | null;
  textSpanToRange: (start: number, end: number) => Range | null;
}

function findBlockWithinRoot(anchorNode: Node, rootEl: HTMLElement): HTMLElement {
  let current: Element | null =
    anchorNode.nodeType === Node.ELEMENT_NODE
      ? (anchorNode as Element)
      : anchorNode.parentElement;
  while (current && current !== rootEl) {
    if (current.matches(BLOCK_SELECTOR)) return current as HTMLElement;
    current = current.parentElement;
  }
  return rootEl;
}

export function buildBlockTextMap(
  anchorNode: Node,
  rootEl: HTMLElement,
): BlockTextMap {
  const block = findBlockWithinRoot(anchorNode, rootEl);
  const segments: BlockTextSegment[] = [];
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  let fullText = '';
  let node = walker.nextNode();
  while (node) {
    if (
      node.nodeType === Node.TEXT_NODE &&
      !isInsideRubyAnnotation(node)
    ) {
      const textNode = node as Text;
      const value = textNode.data || '';
      if (value.length > 0) {
        const start = fullText.length;
        fullText += value;
        segments.push({ node: textNode, start, end: fullText.length });
      }
    }
    node = walker.nextNode();
  }

  const domPointToTextIndex = (pointNode: Node, offset: number): number | null => {
    if (isInsideRubyAnnotation(pointNode)) return null;
    if (pointNode !== block && !block.contains(pointNode)) return null;

    const direct = segments.find(segment => segment.node === pointNode);
    if (direct) {
      const clamped = Math.max(0, Math.min(offset, direct.node.length));
      return direct.start + clamped;
    }

    const pointRange = document.createRange();
    try {
      pointRange.setStart(pointNode, offset);
      pointRange.collapse(true);
    } catch {
      return null;
    }

    let index = 0;
    for (const segment of segments) {
      try {
        const startRelation = pointRange.comparePoint(segment.node, 0);
        const endRelation = pointRange.comparePoint(
          segment.node,
          segment.node.length,
        );
        if (endRelation === -1 || (endRelation === 0 && startRelation === -1)) {
          index += segment.end - segment.start;
        }
      } catch {
        return null;
      }
    }
    return index;
  };

  const textSpanToRange = (rawStart: number, rawEnd: number): Range | null => {
    const start = Math.max(0, Math.min(rawStart, fullText.length));
    const end = Math.max(0, Math.min(rawEnd, fullText.length));
    if (end <= start) return null;

    let startSegment: BlockTextSegment | undefined;
    let endSegment: BlockTextSegment | undefined;
    for (const segment of segments) {
      if (!startSegment && segment.end > start) startSegment = segment;
      if (segment.start < end) endSegment = segment;
    }
    if (!startSegment || !endSegment) return null;

    const startOffset = Math.max(
      0,
      Math.min(start - startSegment.start, startSegment.node.length),
    );
    const endOffset = Math.max(
      0,
      Math.min(end - endSegment.start, endSegment.node.length),
    );
    if (
      startSegment === endSegment
        ? startOffset >= endOffset
        : startOffset >= startSegment.node.length || endOffset <= 0
    ) {
      return null;
    }

    const range = document.createRange();
    try {
      range.setStart(startSegment.node, startOffset);
      range.setEnd(endSegment.node, endOffset);
      return range;
    } catch {
      return null;
    }
  };

  return { block, fullText, segments, domPointToTextIndex, textSpanToRange };
}

function toRectBox(rect: DOMRect | DOMRectReadOnly): RectBox {
  return {
    top: rect.top,
    bottom: rect.bottom,
    left: rect.left,
    right: rect.right,
    width: rect.width,
    height: rect.height,
  };
}

function measureRange(range: Range): { rect: RectBox; rects: RectBox[] } {
  return {
    rect: toRectBox(range.getBoundingClientRect()),
    rects: Array.from(range.getClientRects())
      .filter(rect => rect.width > 0 && rect.height > 0)
      .map(toRectBox),
  };
}

function buildContext(fullText: string, start: number, end: number): string {
  return fullText
    .slice(
      Math.max(0, start - CONTEXT_RADIUS),
      Math.min(fullText.length, end + CONTEXT_RADIUS),
    )
    .replace(/\s+/g, ' ')
    .trim();
}

function buildPhraseWindow(
  fullText: string,
  start: number,
  end: number,
): { windowText: string; windowOffset: number } {
  const windowStart = Math.max(0, start - PHRASE_WINDOW_RADIUS);
  const windowEnd = Math.min(fullText.length, end + PHRASE_WINDOW_RADIUS);
  return {
    windowText: fullText.slice(windowStart, windowEnd),
    windowOffset: start - windowStart,
  };
}

function buildSentenceWindow(
  fullText: string,
  start: number,
  end: number,
): { sentence: string; sentenceOffset: number } {
  const minStart = Math.max(0, start - SENTENCE_BOUNDARY_RADIUS);
  const maxEnd = Math.min(fullText.length, end + SENTENCE_BOUNDARY_RADIUS);

  let sentenceStart = minStart;
  for (let i = start - 1; i >= minStart; i -= 1) {
    if (SENTENCE_TERMINATOR_RE.test(fullText[i])) {
      sentenceStart = i + 1;
      break;
    }
  }
  while (sentenceStart < start && /\s/.test(fullText[sentenceStart])) {
    sentenceStart += 1;
  }

  let sentenceEnd = maxEnd;
  for (let i = end; i < maxEnd; i += 1) {
    if (SENTENCE_TERMINATOR_RE.test(fullText[i])) {
      sentenceEnd = fullText[i] === '\n' ? i : i + 1;
      break;
    }
  }

  return {
    sentence: fullText.slice(sentenceStart, sentenceEnd),
    sentenceOffset: start - sentenceStart,
  };
}

function cleanRubyReadingText(raw: string): string {
  return raw.replace(/[\s()（）[\]【】〔〕]+/g, '').trim();
}

function findAncestorRuby(node: Node | null): Element | null {
  let current: Node | null = node;
  while (current) {
    if (
      current.nodeType === Node.ELEMENT_NODE &&
      (current as Element).tagName.toLowerCase() === 'ruby'
    ) {
      return current as Element;
    }
    current = current.parentNode;
  }
  return null;
}

function collectRubyElementReading(rubyEl: Element): string {
  return Array.from(rubyEl.querySelectorAll('rt'))
    .map(rt => cleanRubyReadingText(rt.textContent || ''))
    .filter(Boolean)
    .join('');
}

export function extractRubyReadingFromRange(range: Range): string | undefined {
  try {
    const commonRuby = findAncestorRuby(range.commonAncestorContainer);
    if (commonRuby) {
      const reading = collectRubyElementReading(commonRuby);
      return reading || undefined;
    }

    const fragment = range.cloneContents();
    const parts = Array.from(fragment.querySelectorAll('rt'))
      .map(rt => cleanRubyReadingText(rt.textContent || ''))
      .filter(Boolean);

    const startRuby = findAncestorRuby(range.startContainer);
    const endRuby = findAncestorRuby(range.endContainer);
    if (endRuby && endRuby !== startRuby && range.endOffset > 0) {
      const endReading = collectRubyElementReading(endRuby);
      if (endReading) parts.push(endReading);
    }

    if (parts.length === 0 && startRuby) {
      const startReading = collectRubyElementReading(startRuby);
      if (startReading) parts.push(startReading);
    }

    const combined = parts.join('');
    return combined || undefined;
  } catch {
    return undefined;
  }
}

function previousEnglishWordStart(str: string, from: number): number | null {
  let end = Math.max(0, Math.min(from, str.length));
  while (end > 0 && !isAsciiWordChar(str[end - 1])) end -= 1;
  if (end === 0) return null;
  let start = end;
  while (start > 0 && isAsciiWordChar(str[start - 1])) start -= 1;
  ({ start, end } = trimAsciiWord(str, start, end));
  if (start >= end || !ASCII_LETTER_RE.test(str.slice(start, end))) return null;
  return start;
}

function nextEnglishWordEnd(str: string, from: number): number | null {
  let start = Math.max(0, Math.min(from, str.length));
  while (start < str.length && !isAsciiWordChar(str[start])) start += 1;
  if (start >= str.length) return null;
  let end = start;
  while (end < str.length && isAsciiWordChar(str[end])) end += 1;
  ({ start, end } = trimAsciiWord(str, start, end));
  if (start >= end || !ASCII_LETTER_RE.test(str.slice(start, end))) return null;
  return end;
}

function previousCjkCharacter(str: string, from: number): number | null {
  for (let index = Math.min(from, str.length) - 1; index >= 0; index -= 1) {
    if (isCjkOrKanaChar(str[index])) return index;
  }
  return null;
}

function nextCjkCharacterEnd(str: string, from: number): number | null {
  for (let index = Math.max(0, from); index < str.length; index += 1) {
    if (isCjkOrKanaChar(str[index])) return index + 1;
  }
  return null;
}

function isWordEdgeCharacter(char: string | undefined): boolean {
  return Boolean(char && /[\p{L}\p{N}]/u.test(char));
}

export function segmentWordAtPoint(
  clientX: number,
  clientY: number,
  rootEl: HTMLElement,
  bookLang?: string,
  options?: { applyNativeSelection?: boolean },
): SegmentedHit | null {
  const caret = locateCaret(clientX, clientY);
  if (!caret) return null;

  const node = caret.offsetNode;
  if (!rootEl.contains(node) || isInsideRubyAnnotation(node)) return null;

  const map = buildBlockTextMap(node, rootEl);
  const str = map.fullText;
  if (!str) return null;

  const mappedIndex = map.domPointToTextIndex(node, caret.offset);
  if (mappedIndex === null) return null;
  const offset = Math.max(0, Math.min(mappedIndex, str.length - 1));
  const caretContext = buildContext(str, offset, offset + 1);

  const asciiRange = expandAsciiAt(str, offset);
  let selectedRange: { start: number; end: number } | null = null;
  let lang: DictLang = 'zh';

  if (asciiRange) {
    selectedRange = asciiRange;
    lang = 'en';
  } else {
    const localChar = isCjkOrKanaChar(str[offset])
      ? str[offset]
      : offset > 0 && isCjkOrKanaChar(str[offset - 1])
        ? str[offset - 1]
        : '';
    if (!localChar) return null;
    const cjkLang = detectTextLang(localChar, bookLang, caretContext);
    selectedRange = segmentCjkAt(str, offset, cjkLang === 'ja' ? 'ja' : 'zh');
    if (!selectedRange) return null;
    lang = detectTextLang(
      str.slice(selectedRange.start, selectedRange.end),
      bookLang,
      caretContext,
    );
  }

  const word = str.slice(selectedRange.start, selectedRange.end);
  if (!word.trim() || !/[\p{L}\p{N}]/u.test(word)) return null;

  const range = map.textSpanToRange(selectedRange.start, selectedRange.end);
  if (!range) return null;

  if (options?.applyNativeSelection !== false) {
    const selection = window.getSelection();
    if (selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
  }

  const { rect, rects } = measureRange(range);
  const context = buildContext(str, selectedRange.start, selectedRange.end);
  const { windowText, windowOffset } = buildPhraseWindow(
    str,
    selectedRange.start,
    selectedRange.end,
  );
  const { sentence, sentenceOffset } = buildSentenceWindow(
    str,
    selectedRange.start,
    selectedRange.end,
  );
  const rubyReading = extractRubyReadingFromRange(range);
  return {
    word,
    lang,
    range,
    rect,
    rects,
    context,
    windowText,
    windowOffset,
    sentence,
    sentenceOffset,
    rubyReading,
  };
}

export function extractWindowExcludingRuby(
  range: Range,
  rootEl: HTMLElement,
): {
  word: string;
  context: string;
  windowText: string;
  windowOffset: number;
  sentence: string;
  sentenceOffset: number;
  rubyReading?: string;
  rect: RectBox;
  rects: RectBox[];
} | null {
  if (
    range.collapsed ||
    !rootEl.contains(range.startContainer) ||
    !rootEl.contains(range.endContainer)
  ) {
    return null;
  }

  const word = extractRangeTextExcludingRuby(range);
  if (!word || !/[\p{L}\p{N}]/u.test(word)) return null;

  const { rect, rects } = measureRange(range);
  if (rect.width === 0 && rect.height === 0) return null;

  let context = word;
  let windowText = word;
  let windowOffset = 0;
  let sentence = word;
  let sentenceOffset = 0;
  const map = buildBlockTextMap(range.startContainer, rootEl);
  if (
    map.block.contains(range.endContainer) &&
    !isInsideRubyAnnotation(range.startContainer) &&
    !isInsideRubyAnnotation(range.endContainer)
  ) {
    const startIndex = map.domPointToTextIndex(
      range.startContainer,
      range.startOffset,
    );
    const endIndex = map.domPointToTextIndex(range.endContainer, range.endOffset);
    if (startIndex !== null && endIndex !== null && endIndex > startIndex) {
      context = buildContext(map.fullText, startIndex, endIndex);
      const phraseWindow = buildPhraseWindow(map.fullText, startIndex, endIndex);
      if (phraseWindow.windowText) {
        windowText = phraseWindow.windowText;
        windowOffset = phraseWindow.windowOffset;
      }
      const sentenceWindow = buildSentenceWindow(map.fullText, startIndex, endIndex);
      if (sentenceWindow.sentence) {
        sentence = sentenceWindow.sentence;
        sentenceOffset = sentenceWindow.sentenceOffset;
      }
    }
  }

  const rubyReading = extractRubyReadingFromRange(range);
  return {
    word,
    context,
    windowText,
    windowOffset,
    sentence,
    sentenceOffset,
    rubyReading,
    rect,
    rects,
  };
}

export function adjustSelectionRange(
  currentRange: Range,
  rootEl: HTMLElement,
  side: 'left' | 'right',
  delta: -1 | 1,
  bookLang?: string,
): SegmentedHit | null {
  if (
    currentRange.collapsed ||
    !rootEl.contains(currentRange.startContainer) ||
    !rootEl.contains(currentRange.endContainer)
  ) {
    return null;
  }

  const map = buildBlockTextMap(currentRange.startContainer, rootEl);
  if (!map.block.contains(currentRange.endContainer)) return null;
  const startIndex = map.domPointToTextIndex(
    currentRange.startContainer,
    currentRange.startOffset,
  );
  const endIndex = map.domPointToTextIndex(
    currentRange.endContainer,
    currentRange.endOffset,
  );
  if (startIndex === null || endIndex === null || endIndex <= startIndex) {
    return null;
  }

  const initialWord = map.fullText
    .slice(startIndex, endIndex)
    .replace(/\s+/g, ' ')
    .trim();
  if (!initialWord || !/[\p{L}\p{N}]/u.test(initialWord)) return null;
  const initialContext = buildContext(map.fullText, startIndex, endIndex);
  const lang = detectTextLang(initialWord, bookLang, initialContext);
  const usesEnglishWords = lang === 'en';
  const moveLeft = side === 'left' ? delta === 1 : delta === -1;
  let newStart = startIndex;
  let newEnd = endIndex;

  if (side === 'left') {
    const movedStart = usesEnglishWords
      ? (moveLeft
          ? previousEnglishWordStart(map.fullText, startIndex)
          : nextEnglishWordEnd(map.fullText, startIndex))
      : (moveLeft
          ? previousCjkCharacter(map.fullText, startIndex)
          : nextCjkCharacterEnd(map.fullText, startIndex));
    newStart = movedStart ?? -1;
  } else {
    const movedEnd = usesEnglishWords
      ? (moveLeft
          ? previousEnglishWordStart(map.fullText, endIndex)
          : nextEnglishWordEnd(map.fullText, endIndex))
      : (moveLeft
          ? previousCjkCharacter(map.fullText, endIndex)
          : nextCjkCharacterEnd(map.fullText, endIndex));
    newEnd = movedEnd ?? -1;
  }
  if (newStart < 0 || newEnd < 0) return null;

  while (
    newStart < newEnd &&
    !isWordEdgeCharacter(map.fullText[newStart])
  ) {
    newStart += 1;
  }
  while (
    newEnd > newStart &&
    !isWordEdgeCharacter(map.fullText[newEnd - 1])
  ) {
    newEnd -= 1;
  }
  if (newEnd <= newStart) return null;

  const word = map.fullText
    .slice(newStart, newEnd)
    .replace(/\s+/g, ' ')
    .trim();
  if (!word || !/[\p{L}\p{N}]/u.test(word)) return null;
  const range = map.textSpanToRange(newStart, newEnd);
  if (!range) return null;

  const { rect, rects } = measureRange(range);
  const context = buildContext(map.fullText, newStart, newEnd);
  const adjustedLang = detectTextLang(word, bookLang, context);
  const { windowText, windowOffset } = buildPhraseWindow(
    map.fullText,
    newStart,
    newEnd,
  );
  const { sentence, sentenceOffset } = buildSentenceWindow(
    map.fullText,
    newStart,
    newEnd,
  );
  const rubyReading = extractRubyReadingFromRange(range);
  return {
    word,
    lang: adjustedLang,
    range,
    rect,
    rects,
    context,
    windowText,
    windowOffset,
    sentence,
    sentenceOffset,
    rubyReading,
  };
}

const GODAN_MASU_MAP: Record<string, string> = {
  い: 'う', き: 'く', ぎ: 'ぐ', し: 'す', ち: 'つ',
  に: 'ぬ', び: 'ぶ', み: 'む', り: 'る',
};

const GODAN_NEGATIVE_MAP: Record<string, string> = {
  わ: 'う', か: 'く', が: 'ぐ', さ: 'す', た: 'つ',
  な: 'ぬ', ば: 'ぶ', ま: 'む', ら: 'る', い: 'う',
};

const GODAN_E_MAP: Record<string, string> = {
  え: 'う', け: 'く', げ: 'ぐ', せ: 'す', て: 'つ',
  ね: 'ぬ', べ: 'ぶ', め: 'む', れ: 'る',
};

const GODAN_O_MAP: Record<string, string> = {
  お: 'う', こ: 'く', ご: 'ぐ', そ: 'す', と: 'つ',
  の: 'ぬ', ぼ: 'ぶ', も: 'む', ろ: 'る',
};

function pushJapaneseCandidate(out: string[], raw: string): void {
  const value = raw.trim();
  if (!value) return;
  const variants = [value];
  if (value === 'よい') variants.push('いい');
  else if (value === 'いい') variants.push('よい');
  if (value === 'くる') variants.push('来る');
  else if (value === '来る') variants.push('くる');
  if (value === 'いく') variants.push('行く');
  else if (value === '行く') variants.push('いく');
  for (const candidate of variants) {
    if (!out.includes(candidate)) out.push(candidate);
  }
}

function deriveMasuStem(stem: string, out: string[]): void {
  if (!stem) return;
  const last = stem.slice(-1);
  if (stem === 'し') {
    pushJapaneseCandidate(out, 'する');
    return;
  }
  if (last === 'し') {
    pushJapaneseCandidate(out, `${stem.slice(0, -1)}す`);
    pushJapaneseCandidate(out, `${stem.slice(0, -1)}する`);
    return;
  }
  const mapped = GODAN_MASU_MAP[last];
  if (mapped) pushJapaneseCandidate(out, `${stem.slice(0, -1)}${mapped}`);
  pushJapaneseCandidate(out, `${stem}る`);
}

function deriveNegativeStem(stem: string, out: string[]): void {
  if (!stem) return;
  const last = stem.slice(-1);
  if (stem === 'し') {
    pushJapaneseCandidate(out, 'する');
    return;
  }
  if (last === 'し') {
    pushJapaneseCandidate(out, `${stem.slice(0, -1)}する`);
    pushJapaneseCandidate(out, `${stem.slice(0, -1)}す`);
    return;
  }
  const mapped = GODAN_NEGATIVE_MAP[last];
  if (mapped) pushJapaneseCandidate(out, `${stem.slice(0, -1)}${mapped}`);
  else pushJapaneseCandidate(out, `${stem}る`);
}

function deriveVolitionalPrefix(prefix: string, out: string[]): void {
  if (!prefix) return;
  const last = prefix.slice(-1);
  const mapped = GODAN_O_MAP[last];
  if (mapped) pushJapaneseCandidate(out, `${prefix.slice(0, -1)}${mapped}`);
}

function deriveConditionalPrefix(prefix: string, out: string[]): void {
  if (!prefix) return;
  const last = prefix.slice(-1);
  const mapped = GODAN_E_MAP[last];
  if (mapped) pushJapaneseCandidate(out, `${prefix.slice(0, -1)}${mapped}`);
}

const SURU_EXACT_FORMS = new Set([
  'した', 'して', 'したら', 'したり', 'してる', 'している', 'していた', 'してた',
  'してしまう', 'しておく', 'しとく', 'しちゃう', 'しちゃった', 'しよう',
  'しない', 'しなかった', 'しなく', 'しなくて', 'せず',
]);

const KURU_KANA_FORMS = new Set([
  'きた', 'きて', 'きちゃう', 'きちゃった', 'きている', 'きていた', 'きてる',
  'きてた', 'きてしまう', 'きておく', 'きとく', 'こない', 'こなかった',
  'こなく', 'こなくて', 'こず', 'こよう', 'きます', 'きました', 'きません',
  'きましょう', 'くれば', 'これる', 'こられる', 'きられる',
]);

function collectJapaneseSpecial(word: string, out: string[]): void {
  const push = (candidate: string) => pushJapaneseCandidate(out, candidate);
  const ends = (suffix: string) => word.endsWith(suffix);
  const strip = (suffix: string) => word.slice(0, -suffix.length);

  if (word === 'ない') push('ある');

  if (/^行(?:って|った|っている|っていた|ってる|ってた|ってしまう|っておく|っちゃう|っとく|ったら|ったり)/.test(word)) {
    push('行く');
  }
  if (/^い(?:って|った|っている|っていた|ってる|ってた|ってしまう|っておく|っちゃう|っとく|ったら|ったり)/.test(word)) {
    push('いく');
  }
  if (/^あ(?:った|って|っている|っていた|ってる|ってた|ってしまう|っておく|っちゃう|っとく|ったら|ったり)/.test(word)) {
    push('ある');
  }
  if (SURU_EXACT_FORMS.has(word)) push('する');
  if (ends('しよう')) push(`${strip('しよう')}する`);
  if (ends('せず')) push(`${strip('せず')}する`);
  if (KURU_KANA_FORMS.has(word)) push('くる');

  if (ends('ています')) push(`${strip('ています')}て`);
  if (ends('ていました')) push(`${strip('ていました')}て`);
  if (ends('ている')) push(`${strip('ている')}て`);
  if (ends('ていた')) push(`${strip('ていた')}て`);
  if (ends('てる')) push(strip('る'));
  if (ends('てた')) push(strip('た'));
  if (ends('てしまう')) push(strip('しまう'));
  if (ends('でしまう')) push(strip('しまう'));
  if (ends('ちゃう')) push(`${strip('ちゃう')}て`);
  if (ends('ちゃった')) push(`${strip('ちゃった')}て`);
  if (ends('じゃう')) push(`${strip('じゃう')}で`);
  if (ends('じゃった')) push(`${strip('じゃった')}で`);
  if (ends('ておく')) push(strip('おく'));
  if (ends('でおく')) push(strip('おく'));
  if (ends('とく')) push(`${strip('とく')}て`);
  if (ends('どく')) push(`${strip('どく')}で`);

  if (!ends('ています') && !ends('ていました')) {
    const politeSuffixes: Array<[string, boolean]> = [
      ['ませんでした', true],
      ['ました', true],
      ['ません', true],
      ['ましょう', true],
      ['ます', true],
      ['ませ', true],
      ['でした', false],
      ['です', false],
    ];
    for (const [suffix, isVerbStem] of politeSuffixes) {
      if (!ends(suffix)) continue;
      const stem = strip(suffix);
      if (isVerbStem) deriveMasuStem(stem, out);
      else if (stem) push(stem);
      break;
    }
  }
}

function collectJapaneseRules(word: string, out: string[]): void {
  const push = (candidate: string) => pushJapaneseCandidate(out, candidate);
  const ends = (suffix: string) => word.endsWith(suffix);
  const strip = (suffix: string) => word.slice(0, -suffix.length);

  if (ends('なかった')) deriveNegativeStem(strip('なかった'), out);
  if (ends('なくて')) deriveNegativeStem(strip('なくて'), out);
  if (ends('なく')) deriveNegativeStem(strip('なく'), out);
  if (ends('ない')) deriveNegativeStem(strip('ない'), out);
  if (ends('ず') && !ends('せず')) deriveNegativeStem(strip('ず'), out);
  if (ends('ぬ')) deriveNegativeStem(strip('ぬ'), out);

  if (ends('たかった')) deriveMasuStem(strip('たかった'), out);
  if (ends('たくて')) deriveMasuStem(strip('たくて'), out);
  if (ends('たく')) deriveMasuStem(strip('たく'), out);
  if (ends('たさ')) deriveMasuStem(strip('たさ'), out);
  if (ends('たい')) deriveMasuStem(strip('たい'), out);

  for (const suffix of ['させられる', 'させられ', 'られる', 'れる', 'させる', 'せる']) {
    if (!ends(suffix)) continue;
    deriveNegativeStem(strip(suffix), out);
    break;
  }

  if (ends('なければ')) deriveNegativeStem(strip('なければ'), out);
  if (ends('ければ')) push(`${strip('ければ')}い`);
  if (ends('よう') && strip('よう')) push(`${strip('よう')}る`);
  if (ends('う')) deriveVolitionalPrefix(strip('う'), out);
  if (ends('ば') && !ends('ければ')) deriveConditionalPrefix(strip('ば'), out);

  if (ends('かった') && strip('かった')) push(`${strip('かった')}い`);
  if (ends('くて') && strip('くて')) push(`${strip('くて')}い`);
  if (ends('く') && strip('く')) push(`${strip('く')}い`);
  if (ends('さ') && strip('さ')) push(`${strip('さ')}い`);
  if (ends('そう') && strip('そう')) {
    const stem = strip('そう');
    const last = stem.slice(-1);
    if ('えけげせてねべめれ'.includes(last)) {
      deriveMasuStem(stem, out);
      push(`${stem}い`);
    } else {
      push(`${stem}い`);
      deriveMasuStem(stem, out);
    }
  }

  if (ends('たら')) push(`${strip('たら')}た`);
  if (ends('だら')) push(`${strip('だら')}だ`);
  if (ends('たり')) push(`${strip('たり')}た`);
  if (ends('だり')) push(`${strip('だり')}だ`);

  if (ends('って')) {
    const stem = strip('って');
    if (stem !== '行' && stem !== 'い') {
      push(`${stem}う`);
      push(`${stem}つ`);
      push(`${stem}る`);
    }
  }
  if (ends('った') && !ends('かった')) {
    const stem = strip('った');
    if (stem !== '行' && stem !== 'い') {
      push(`${stem}う`);
      push(`${stem}つ`);
      push(`${stem}る`);
    }
  }
  if (ends('んで')) {
    const stem = strip('んで');
    push(`${stem}ぬ`);
    push(`${stem}ぶ`);
    push(`${stem}む`);
  }
  if (ends('んだ')) {
    const stem = strip('んだ');
    push(`${stem}ぬ`);
    push(`${stem}ぶ`);
    push(`${stem}む`);
  }
  if (ends('いて')) {
    const stem = strip('いて');
    push(`${stem}く`);
    push(`${stem}す`);
  }
  if (ends('いた') && !ends('ていた')) {
    const stem = strip('いた');
    push(`${stem}く`);
    push(`${stem}す`);
  }
  if (ends('いで') || ends('いだ')) {
    const stem = ends('いで') ? strip('いで') : strip('いだ');
    push(`${stem}ぐ`);
  }
  if ((ends('して') || ends('した')) && !ends('ました') && !ends('でした')) {
    const stem = ends('して') ? strip('して') : strip('した');
    push(`${stem}す`);
    if (stem) push(`${stem}する`);
  }
  if (ends('て') && strip('て') && !/(?:って|いて|いで|して|んで)$/.test(word)) {
    push(`${strip('て')}る`);
  }
  if (ends('で') && strip('で') && !/(?:いで|んで)$/.test(word)) push(`${strip('で')}る`);
  if (ends('た') && strip('た') && !/(?:った|いた|いだ|した|んだ)$/.test(word)) {
    push(`${strip('た')}る`);
  }
  if (ends('だ') && strip('だ') && !/(?:いだ|んだ)$/.test(word)) push(`${strip('だ')}る`);
}

const TERMINAL_JAPANESE_FORMS = new Set([
  'する', 'くる', '来る', 'いく', '行く', 'ある', 'いい', 'よい',
]);

export function deinflectJapanese(word: string): string[] {
  const input = word.trim();
  if (!input) return [];

  const results: string[] = [];
  const seen = new Set<string>([input]);
  results.push(input);

  let frontier: string[] = [input];
  for (let depth = 0; depth < 3 && frontier.length > 0 && results.length < 16; depth += 1) {
    const next: string[] = [];
    const nextSeen = new Set<string>();
    for (const form of frontier) {
      if (TERMINAL_JAPANESE_FORMS.has(form)) continue;
      const expanded: string[] = [];
      collectJapaneseSpecial(form, expanded);
      collectJapaneseRules(form, expanded);
      for (const candidate of expanded) {
        if (!candidate || seen.has(candidate) || nextSeen.has(candidate)) continue;
        seen.add(candidate);
        nextSeen.add(candidate);
        results.push(candidate);
        next.push(candidate);
        if (results.length >= 16) break;
      }
      if (results.length >= 16) break;
    }
    if (results.length >= 16) break;
    frontier = next;
  }

  return results;
}

const ENGLISH_IRREGULAR_VERBS: Record<string, string> = {
  am: 'be', is: 'be', are: 'be', was: 'be', were: 'be', been: 'be', being: 'be',
  has: 'have', had: 'have', having: 'have', does: 'do', did: 'do', done: 'do', doing: 'do',
  goes: 'go', went: 'go', gone: 'go', going: 'go', says: 'say', said: 'say', saying: 'say',
  makes: 'make', made: 'make', making: 'make', takes: 'take', took: 'take', taken: 'take', taking: 'take',
  comes: 'come', came: 'come', coming: 'come', sees: 'see', saw: 'see', seen: 'see', seeing: 'see',
  knows: 'know', knew: 'know', known: 'know', knowing: 'know', gets: 'get', got: 'get', gotten: 'get', getting: 'get',
  gives: 'give', gave: 'give', given: 'give', giving: 'give', finds: 'find', found: 'find', finding: 'find',
  thinks: 'think', thought: 'think', thinking: 'think', tells: 'tell', told: 'tell', telling: 'tell',
  becomes: 'become', became: 'become', becoming: 'become', shows: 'show', showed: 'show', shown: 'show', showing: 'show',
  leaves: 'leave', left: 'leave', leaving: 'leave', feels: 'feel', felt: 'feel', feeling: 'feel',
  puts: 'put', putting: 'put', brings: 'bring', brought: 'bring', bringing: 'bring',
  begins: 'begin', began: 'begin', begun: 'begin', beginning: 'begin', keeps: 'keep', kept: 'keep', keeping: 'keep',
  holds: 'hold', held: 'hold', holding: 'hold', writes: 'write', wrote: 'write', written: 'write', writing: 'write',
  stands: 'stand', stood: 'stand', standing: 'stand', hears: 'hear', heard: 'hear', hearing: 'hear',
  lets: 'let', letting: 'let', means: 'mean', meant: 'mean', meaning: 'mean', sets: 'set', setting: 'set',
  meets: 'meet', met: 'meet', meeting: 'meet', runs: 'run', ran: 'run', running: 'run',
  pays: 'pay', paid: 'pay', paying: 'pay', sits: 'sit', sat: 'sit', sitting: 'sit',
  speaks: 'speak', spoke: 'speak', spoken: 'speak', speaking: 'speak',
  lies: 'lie', lied: 'lie', lain: 'lie', lying: 'lie', leads: 'lead', led: 'lead', leading: 'lead',
  grows: 'grow', grew: 'grow', grown: 'grow', growing: 'grow', loses: 'lose', lost: 'lose', losing: 'lose',
  falls: 'fall', fell: 'fall', fallen: 'fall', falling: 'fall', sends: 'send', sent: 'send', sending: 'send',
  builds: 'build', built: 'build', building: 'build', understands: 'understand', understood: 'understand', understanding: 'understand',
  draws: 'draw', drew: 'draw', drawn: 'draw', drawing: 'draw', breaks: 'break', broke: 'break', broken: 'break', breaking: 'break',
  spends: 'spend', spent: 'spend', spending: 'spend', cuts: 'cut', cutting: 'cut',
  rises: 'rise', rose: 'rise', risen: 'rise', rising: 'rise', drives: 'drive', drove: 'drive', driven: 'drive', driving: 'drive',
  buys: 'buy', bought: 'buy', buying: 'buy', wears: 'wear', wore: 'wear', worn: 'wear', wearing: 'wear',
  chooses: 'choose', chose: 'choose', chosen: 'choose', choosing: 'choose',
  seeks: 'seek', sought: 'seek', seeking: 'seek', throws: 'throw', threw: 'throw', thrown: 'throw', throwing: 'throw',
  catches: 'catch', caught: 'catch', catching: 'catch', deals: 'deal', dealt: 'deal', dealing: 'deal',
  wins: 'win', won: 'win', winning: 'win', forgets: 'forget', forgot: 'forget', forgotten: 'forget', forgetting: 'forget',
  teaches: 'teach', taught: 'teach', teaching: 'teach', eats: 'eat', ate: 'eat', eaten: 'eat', eating: 'eat',
  drinks: 'drink', drank: 'drink', drunk: 'drink', drinking: 'drink', sings: 'sing', sang: 'sing', sung: 'sing', singing: 'sing',
  swims: 'swim', swam: 'swim', swum: 'swim', swimming: 'swim', flies: 'fly', flew: 'fly', flown: 'fly', flying: 'fly',
  sleeps: 'sleep', slept: 'sleep', sleeping: 'sleep', wakes: 'wake', woke: 'wake', woken: 'wake',
  rings: 'ring', rang: 'ring', rung: 'ring', ringing: 'ring', steals: 'steal', stole: 'steal', stolen: 'steal', stealing: 'steal',
  freezes: 'freeze', froze: 'freeze', frozen: 'freeze', freezing: 'freeze',
  hides: 'hide', hid: 'hide', hidden: 'hide', hiding: 'hide', rides: 'ride', rode: 'ride', ridden: 'ride', riding: 'ride',
  shakes: 'shake', shook: 'shake', shaken: 'shake', shaking: 'shake', bites: 'bite', bit: 'bite', bitten: 'bite',
  blows: 'blow', blew: 'blow', blown: 'blow', blowing: 'blow', fights: 'fight', fought: 'fight', fighting: 'fight',
  forgives: 'forgive', forgave: 'forgive', forgiven: 'forgive', forgiving: 'forgive',
  beats: 'beat', beaten: 'beat', beating: 'beat', bends: 'bend', bent: 'bend', bending: 'bend',
  bets: 'bet', betting: 'bet', bursts: 'burst', bursting: 'burst', casts: 'cast', casting: 'cast',
  clings: 'cling', clung: 'cling', clinging: 'cling', creeps: 'creep', crept: 'creep', creeping: 'creep',
  forbids: 'forbid', forbade: 'forbid', forbidden: 'forbid', forbidding: 'forbid',
  kneels: 'kneel', knelt: 'kneel', kneeling: 'kneel', lays: 'lay', laid: 'lay', laying: 'lay',
  lends: 'lend', lent: 'lend', lending: 'lend', proves: 'prove', proved: 'prove', proven: 'prove',
  quits: 'quit', quitting: 'quit', sews: 'sew', sewed: 'sew', sewn: 'sew', sheds: 'shed', shedding: 'shed',
  shrinks: 'shrink', shrank: 'shrink', shrunk: 'shrink', sinking: 'sink', sinks: 'sink', sank: 'sink', sunk: 'sink',
  slides: 'slide', slid: 'slide', sliding: 'slide', smells: 'smell', smelt: 'smell', smelling: 'smell',
  sows: 'sow', sowed: 'sow', sown: 'sow', speeds: 'speed', sped: 'speed', speeding: 'speed',
  spells: 'spell', spelt: 'spell', spelling: 'spell', splits: 'split', splitting: 'split',
  spoils: 'spoil', spoilt: 'spoil', springing: 'spring', springs: 'spring', sprang: 'spring', sprung: 'spring',
  stings: 'sting', stung: 'sting', stinging: 'sting', stinks: 'stink', stank: 'stink', stunk: 'stink',
  strives: 'strive', strove: 'strive', striven: 'strive', swears: 'swear', swore: 'swear', sworn: 'swear',
  swells: 'swell', swelled: 'swell', swollen: 'swell', swings: 'swing', swung: 'swing', swinging: 'swing',
  tears: 'tear', tore: 'tear', torn: 'tear', tearing: 'tear', treads: 'tread', trod: 'tread', trodden: 'tread',
  undergoes: 'undergo', underwent: 'undergo', undergone: 'undergo', undertakes: 'undertake', undertook: 'undertake', undertaken: 'undertake',
  weaves: 'weave', wove: 'weave', woven: 'weave', withdraws: 'withdraw', withdrew: 'withdraw', withdrawn: 'withdraw',
  withholds: 'withhold', withheld: 'withhold', withstands: 'withstand', withstood: 'withstand', wrings: 'wring', wrung: 'wring',
};

const ENGLISH_IRREGULAR_NOUNS: Record<string, string> = {
  children: 'child', childs: 'child', men: 'man', women: 'woman', people: 'person',
  persons: 'person', mice: 'mouse', geese: 'goose', teeth: 'tooth', feet: 'foot',
  oxen: 'ox', lice: 'louse', cacti: 'cactus', fungi: 'fungus', analyses: 'analysis',
  bases: 'basis', crises: 'crisis', diagnoses: 'diagnosis', oases: 'oasis', theses: 'thesis',
  hypotheses: 'hypothesis', parentheses: 'parenthesis', phenomena: 'phenomenon', criteria: 'criterion',
  indices: 'index', matrices: 'matrix', vertices: 'vertex', appendices: 'appendix',
  alumni: 'alumnus', stimuli: 'stimulus', radii: 'radius', curricula: 'curriculum',
  media: 'medium', memoranda: 'memorandum', bacteria: 'bacterium', data: 'datum',
  syllabi: 'syllabus', foci: 'focus', loci: 'locus', nuclei: 'nucleus', genera: 'genus',
  schemata: 'schema', automata: 'automaton', drosophila: 'drosophila',
};

const ENGLISH_IRREGULAR_ADJECTIVES: Record<string, string> = {
  better: 'good', best: 'good', worse: 'bad', worst: 'bad', farther: 'far',
  farthest: 'far', further: 'far', furthest: 'far', elder: 'old', eldest: 'old',
  less: 'little', least: 'little', more: 'much', most: 'much',
};

const ENGLISH_DOUBLED_CONSONANTS = new Set(['b', 'c', 'f', 'g', 'k', 'm', 'n', 'p', 'r', 't', 'v']);

function hasRemovableDoubleConsonant(stem: string): boolean {
  if (stem.length < 3) return false;
  const last = stem[stem.length - 1];
  return stem[stem.length - 2] === last && ENGLISH_DOUBLED_CONSONANTS.has(last);
}

function pushEnglishCandidate(out: string[], raw: string): void {
  const value = raw.trim().toLowerCase();
  if (!value || out.includes(value)) return;
  out.push(value);
}

export function lemmatizeEnglish(word: string): string[] {
  const input = word.trim().toLowerCase();
  if (!input) return [];

  const out: string[] = [input];
  const irregular =
    ENGLISH_IRREGULAR_VERBS[input] ??
    ENGLISH_IRREGULAR_NOUNS[input] ??
    ENGLISH_IRREGULAR_ADJECTIVES[input];
  if (irregular) pushEnglishCandidate(out, irregular);

  if (input.endsWith('ies') && input.length > 3) {
    pushEnglishCandidate(out, `${input.slice(0, -3)}y`);
  }
  if (input.endsWith('ves') && input.length > 3) {
    const stem = input.slice(0, -3);
    pushEnglishCandidate(out, `${stem}f`);
    pushEnglishCandidate(out, `${stem}fe`);
  }
  if (input.endsWith('ied') && input.length > 3) {
    pushEnglishCandidate(out, `${input.slice(0, -3)}y`);
  } else if (input.endsWith('ed') && input.length > 2) {
    const stem = input.slice(0, -2);
    pushEnglishCandidate(out, `${stem}e`);
    if (hasRemovableDoubleConsonant(stem)) pushEnglishCandidate(out, stem.slice(0, -1));
    pushEnglishCandidate(out, stem);
  }
  if (input.endsWith('ing') && input.length > 3) {
    const stem = input.slice(0, -3);
    pushEnglishCandidate(out, `${stem}e`);
    if (hasRemovableDoubleConsonant(stem)) pushEnglishCandidate(out, stem.slice(0, -1));
    pushEnglishCandidate(out, stem);
  }
  if (input.endsWith('ier') && input.length > 3) {
    pushEnglishCandidate(out, `${input.slice(0, -3)}y`);
  }
  if (input.endsWith('iest') && input.length > 4) {
    pushEnglishCandidate(out, `${input.slice(0, -4)}y`);
  }
  if (input.endsWith('er') && input.length > 2) {
    const stem = input.slice(0, -2);
    if (hasRemovableDoubleConsonant(stem)) pushEnglishCandidate(out, stem.slice(0, -1));
    pushEnglishCandidate(out, stem);
    pushEnglishCandidate(out, `${stem}e`);
  }
  if (input.endsWith('est') && input.length > 3) {
    const stem = input.slice(0, -3);
    if (hasRemovableDoubleConsonant(stem)) pushEnglishCandidate(out, stem.slice(0, -1));
    pushEnglishCandidate(out, stem);
    pushEnglishCandidate(out, `${stem}e`);
  }
  if (input.endsWith('es') && input.length > 2) {
    pushEnglishCandidate(out, input.slice(0, -2));
  }
  if (input.endsWith('s') && input.length > 1) {
    pushEnglishCandidate(out, input.slice(0, -1));
  }
  if (input.endsWith('ily') && input.length > 3) {
    pushEnglishCandidate(out, `${input.slice(0, -3)}y`);
  }
  if (input.endsWith('ly') && input.length > 2) {
    pushEnglishCandidate(out, input.slice(0, -2));
  }

  return out.slice(0, 16);
}
