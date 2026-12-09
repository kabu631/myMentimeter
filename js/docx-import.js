/**
 * ==============================================================================
 * js/docx-import.js - Read quiz questions from a Word (.docx) file
 * ==============================================================================
 * Runs entirely in the browser: the file is unzipped with DecompressionStream,
 * read with DOMParser, and never uploaded anywhere.
 *
 * Understands the usual ways teachers write a paper:
 *   Set A                                   <- optional; each set is one paper
 *   1. Which of these is an input device?   <- "1." "1)" "Q1." or Word numbering
 *   (a) Monitor · (b) Printer · (c) Keyboard · (d) Speaker   <- one line, or
 *   a) Monitor                                                  one per line
 *   Answer: c                               <- optional, after the options
 * and the correct answer from any of:
 *   - "Answer: c" under the question,
 *   - a "*" or "✓" after the right option, or the only bold/underlined/highlighted option,
 *   - an "Answer key" section at the end: a table (Q | Set A | Set B ...) or
 *     lines such as "1. c", "1-c, 2-b" or "Set A: c b d a".
 * Question marks default to 1; write "(2 marks)" after a question to change it.
 */

const OPTION_IDS = ['A', 'B', 'C', 'D', 'E', 'F'];
const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

// ------------------------------------------------------------------------------
// 1. Unzip (just enough of the ZIP format for .docx files)
// ------------------------------------------------------------------------------

async function inflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Returns a function that reads one file out of the zip as text (or null if absent). */
function openZip(buffer) {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  let eocd = -1;
  for (let i = buffer.byteLength - 22; i >= Math.max(0, buffer.byteLength - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('This is not a .docx file. Save it from Word as "Word Document (.docx)" and try again.');

  const entries = new Map();
  let p = view.getUint32(eocd + 16, true);
  const count = view.getUint16(eocd + 10, true);
  const decoder = new TextDecoder();
  for (let n = 0; n < count && view.getUint32(p, true) === 0x02014b50; n++) {
    const method = view.getUint16(p + 10, true);
    const size = view.getUint32(p + 20, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const local = view.getUint32(p + 42, true);
    const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    entries.set(name, { method, size, local });
    p += 46 + nameLen + extraLen + commentLen;
  }

  return async (name) => {
    const e = entries.get(name);
    if (!e) return null;
    const start = e.local + 30 + view.getUint16(e.local + 26, true) + view.getUint16(e.local + 28, true);
    const raw = bytes.subarray(start, start + e.size);
    if (e.method === 0) return decoder.decode(raw);
    if (e.method === 8) return decoder.decode(await inflateRaw(raw));
    throw new Error('This Word file uses an unsupported compression method.');
  };
}

// ------------------------------------------------------------------------------
// 2. Word XML -> paragraphs (text + which characters are emphasised) and tables
// ------------------------------------------------------------------------------

const kids = (el, name) => [...el.children].filter(c => c.namespaceURI === W_NS && c.localName === name);
const kid = (el, name) => kids(el, name)[0] || null;
const wval = (el) => el?.getAttributeNS(W_NS, 'val') ?? el?.getAttribute('w:val') ?? null;
const isOn = (el) => !!el && !['false', '0', 'none'].includes(String(wval(el)).toLowerCase());

/** Word's automatic list numbering: numId -> level -> { fmt, start }. */
function readNumbering(xml) {
  const map = new Map();
  if (!xml) return map;
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const abstract = new Map();
  for (const a of doc.getElementsByTagNameNS(W_NS, 'abstractNum')) {
    const levels = new Map();
    for (const lvl of kids(a, 'lvl')) {
      levels.set(Number(lvl.getAttributeNS(W_NS, 'ilvl')), {
        fmt: wval(kid(lvl, 'numFmt')) || 'decimal',
        start: Number(wval(kid(lvl, 'start')) || 1)
      });
    }
    abstract.set(a.getAttributeNS(W_NS, 'abstractNumId'), levels);
  }
  for (const num of doc.getElementsByTagNameNS(W_NS, 'num')) {
    const levels = abstract.get(wval(kid(num, 'abstractNumId')));
    if (levels) map.set(num.getAttributeNS(W_NS, 'numId'), levels);
  }
  return map;
}

function makeParagraphReader(numbering) {
  const counters = new Map();   // numId -> [count per level]

  function listPrefix(p) {
    const numPr = kid(kid(p, 'pPr') || p, 'numPr');
    if (!numPr) return '';
    const numId = wval(kid(numPr, 'numId'));
    const ilvl = Number(wval(kid(numPr, 'ilvl')) || 0);
    const levels = numbering.get(numId);
    if (!numId || numId === '0' || !levels) return '';
    const lvl = levels.get(ilvl) || { fmt: 'decimal', start: 1 };
    const c = counters.get(numId) || [];
    c[ilvl] = c[ilvl] === undefined ? lvl.start : c[ilvl] + 1;
    c.length = ilvl + 1;   // a new item restarts the levels below it
    counters.set(numId, c);
    const n = c[ilvl];
    if (lvl.fmt === 'lowerLetter') return `(${String.fromCharCode(96 + n)}) `;
    if (lvl.fmt === 'upperLetter') return `(${String.fromCharCode(64 + n)}) `;
    if (lvl.fmt === 'bullet' || lvl.fmt === 'none') return '';
    return `${n}. `;
  }

  /** { text, marks } where marks[i] is 1 when character i is bold/underlined/highlighted. */
  return function readParagraph(p) {
    let text = listPrefix(p);
    const marks = Array(text.length).fill(0);
    const push = (s, m) => { text += s; for (let i = 0; i < s.length; i++) marks.push(m); };
    const visit = (node, m) => {
      for (const el of node.children) {
        if (el.namespaceURI !== W_NS) continue;
        switch (el.localName) {
          case 'r': {
            const rPr = kid(el, 'rPr');
            const em = rPr && (isOn(kid(rPr, 'b')) || isOn(kid(rPr, 'u')) || isOn(kid(rPr, 'highlight'))) ? 1 : 0;
            visit(el, em);
            break;
          }
          case 't': push(el.textContent, m); break;
          case 'tab': push(' ', m); break;
          case 'br': case 'cr': push('\n', 0); break;
          case 'noBreakHyphen': case 'softHyphen': push('-', m); break;
          case 'pPr': case 'rPr': case 'del': case 'instrText': case 'delText':
          case 'drawing': case 'pict': case 'object': case 'fldChar': break;
          default: visit(el, m);
        }
      }
    };
    visit(p, 0);
    return { text: text.replace(/ /g, ' '), marks };
  };
}

/** Reads a .docx into a flat list of blocks: { kind: 'p', text, marks } or { kind: 'table', rows, paras }. */
export async function readDocx(file) {
  const read = openZip(await file.arrayBuffer());
  const xml = await read('word/document.xml');
  if (!xml) throw new Error('This file has no Word document inside. Save it from Word as .docx and try again.');
  const readParagraph = makeParagraphReader(readNumbering(await read('word/numbering.xml')));
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const body = doc.getElementsByTagNameNS(W_NS, 'body')[0];
  const blocks = [];

  const walk = (node, into) => {
    for (const el of node.children) {
      if (el.namespaceURI !== W_NS) continue;
      if (el.localName === 'p') {
        into.push({ kind: 'p', ...readParagraph(el) });
      } else if (el.localName === 'tbl') {
        const rows = [];
        const paras = [];
        for (const tr of kids(el, 'tr')) {
          rows.push(kids(tr, 'tc').map(tc => {
            const cellParas = [];
            walk(tc, cellParas);
            paras.push(...cellParas);
            return cellParas.map(b => b.text ?? '').join(' ').trim();
          }));
        }
        into.push({ kind: 'table', rows, paras });
      } else if (['sdt', 'sdtContent', 'customXml', 'smartTag'].includes(el.localName)) {
        walk(el, into);
      }
    }
  };
  walk(body, blocks);
  return blocks;
}

// ------------------------------------------------------------------------------
// 3. Paragraphs -> questions
// ------------------------------------------------------------------------------

const RE_SET = /^(?:question\s+)?(?:set|paper|version)\s*[-:]?\s*([A-F])\s*(?:[-–—:(].*)?$/i;
const RE_KEY_HEADING = /^(?:answer\s*keys?|answers?|answer\s*sheet|key\s*to\s*answers?|solutions?|marking\s*scheme)\s*[:.]?\s*$/i;
const RE_QUESTION = /^(?:Q(?:uestion)?\s*\.?\s*)?(\d{1,3})\s*[.):]\s+(\S.*)$/i;
const RE_INLINE_ANSWER = /^(?:correct\s+)?(?:answer|ans)\s*[:.\-–]\s*\(?([a-f])\)?(?:[\s.)]|$)/i;
const RE_LINE_OPTION = /^\(?([a-f])[.)]\s+/i;
const RE_KEY_PAIRS = /^(?:\s*Q?\s*\d{1,3}\s*[.):\-–]?\s*\(?[a-f]\)?\s*[,;]?)+\s*$/i;
const RE_KEY_SEQUENCE = /^(?:set\s*([A-F])\s*[:\-–]\s*)?((?:\(?[a-f]\)?(?:[\s,;]+|$)){2,})$/i;
const RE_MARKS = /\s*[[(]\s*(\d+(?:\.5)?)\s*marks?\s*[\])]\s*$/i;
const RE_CORRECT_TAG = /\s*(?:\*|✓|✔|\(correct\))\s*$/i;

/** Finds options in one line. Returns { before, options: [{ letter, text, emphasised }] }. */
function splitOptions(line, expected) {
  const { text, marks } = line;
  const found = [];
  let next = expected;
  const markerRe = /\(([a-f])\)\s*/gi;
  let m;
  // Inline "(a) ... (b) ..." markers, in order from the next expected letter
  while ((m = markerRe.exec(text))) {
    if (m[1].toUpperCase() !== OPTION_IDS[next]) continue;
    found.push({ start: m.index, textStart: m.index + m[0].length });
    next++;
  }
  // A single "a) text" / "a. text" at the start of the line
  if (found.length === 0) {
    const lm = text.match(RE_LINE_OPTION);
    if (lm && lm[1].toUpperCase() === OPTION_IDS[expected]) found.push({ start: 0, textStart: lm[0].length });
  }
  const options = found.map((f, i) => {
    const end = i + 1 < found.length ? found[i + 1].start : text.length;
    let raw = text.slice(f.textStart, end);
    const trimmed = raw.replace(/[\s·•|;,]+$/, '');
    const span = marks.slice(f.textStart, f.textStart + trimmed.length);
    const visible = [...trimmed].map((ch, k) => (/\s/.test(ch) ? null : span[k])).filter(v => v !== null);
    raw = trimmed.trim();
    const tagged = RE_CORRECT_TAG.test(raw);
    return {
      text: raw.replace(RE_CORRECT_TAG, '').trim(),
      tagged,
      emphasised: visible.length > 0 && visible.every(Boolean)
    };
  });
  return { before: found.length ? text.slice(0, found[0].start).trim() : text.trim(), options };
}

function isKeyTable(rows) {
  if (rows.length < 2) return false;
  const head = rows[0].map(c => c.trim());
  const hasAnswerCol = head.some(h => /^set\s*[A-F]$/i.test(h) || /^(ans|answer|key|correct)/i.test(h));
  const numbered = rows.slice(1).filter(r => /^\s*Q?\s*\d{1,3}\s*\.?\s*$/i.test(r[0] || '')).length;
  return hasAnswerCol && numbered >= 2;
}

/**
 * Turns the blocks from readDocx() into quiz questions.
 * Returns { title, questions: [{ type, text, marks, correct, set, options }], warnings, missingAnswers }.
 */
export function parseQuiz(blocks) {
  const parsed = [];
  const warnings = [];
  const key = new Map();   // "set|number" -> letter
  let title = '';
  let set = '';
  let keySet = '';
  let mode = 'questions';
  let cur = null;
  let sawContent = false;

  const setKey = (s, n, letter) => key.set(`${(s || '').toUpperCase()}|${n}`, letter.toUpperCase());

  const finish = () => {
    if (!cur) return;
    const q = cur;
    cur = null;
    let text = q.parts.join(' ').replace(/\s+/g, ' ').trim();
    let marks = 1;
    const mm = text.match(RE_MARKS);
    if (mm) { marks = Number(mm[1]); text = text.replace(RE_MARKS, '').trim(); }
    const where = `${q.set ? `Set ${q.set}, ` : ''}question ${q.num}`;
    if (q.options.length < 2) {
      warnings.push(`${where} was skipped: it has fewer than two options.`);
      return;
    }
    if (q.options.length > OPTION_IDS.length) {
      warnings.push(`${where} has more than ${OPTION_IDS.length} options; only the first ${OPTION_IDS.length} were kept.`);
      q.options.length = OPTION_IDS.length;
    }
    let correct = q.inlineAnswer;
    const tagged = q.options.map((o, i) => (o.tagged ? OPTION_IDS[i] : null)).filter(Boolean);
    if (!correct && tagged.length === 1) correct = tagged[0];
    const emphasised = q.options.map((o, i) => (o.emphasised ? OPTION_IDS[i] : null)).filter(Boolean);
    const byFormatting = emphasised.length === 1 ? emphasised[0] : null;

    const isTF = q.options.length === 2 && /^true$/i.test(q.options[0].text) && /^false$/i.test(q.options[1].text);
    parsed.push({
      type: isTF ? 'true_false' : 'single_choice',
      text,
      marks,
      set: q.set,
      num: q.num,
      correct,
      byFormatting,
      options: isTF
        ? [{ id: 'A', text: 'True' }, { id: 'B', text: 'False' }]
        : q.options.map((o, i) => ({ id: OPTION_IDS[i], text: o.text }))
    });
  };

  const readKeyTable = (rows) => {
    const head = rows[0].map(c => c.trim());
    const cols = head.map(h => {
      const s = h.match(/^set\s*([A-F])$/i);
      if (s) return s[1].toUpperCase();
      if (/^(ans|answer|key|correct)/i.test(h)) return keySet || set || '';
      return null;
    });
    for (const row of rows.slice(1)) {
      const n = parseInt((row[0] || '').replace(/\D/g, ''), 10);
      if (!n) continue;
      cols.forEach((s, i) => {
        if (s === null || i === 0) return;
        const v = (row[i] || '').trim().match(/^\(?([a-f])\)?(?:[\s.)]|$)/i);
        if (v) setKey(s, n, v[1]);
      });
    }
  };

  const readKeyLine = (text) => {
    const seq = text.match(RE_KEY_SEQUENCE);
    if (seq && !RE_KEY_PAIRS.test(text)) {
      const s = seq[1] ? seq[1].toUpperCase() : keySet;
      [...seq[2].matchAll(/\(?([a-f])\)?/gi)].forEach((m, i) => setKey(s, i + 1, m[1]));
      return true;
    }
    if (RE_KEY_PAIRS.test(text)) {
      for (const m of text.matchAll(/Q?\s*(\d{1,3})\s*[.):\-–]?\s*\(?([a-f])\)?(?![a-z])/gi)) setKey(keySet, Number(m[1]), m[2]);
      return true;
    }
    return false;
  };

  const handleLine = (line) => {
    const text = line.text.trim();
    if (!text) return;

    if (mode === 'key') {
      if (readKeyLine(text)) return;
      const s = text.match(RE_SET);
      if (s) keySet = s[1].toUpperCase();
      return;
    }

    const s = text.match(RE_SET);
    if (s && !RE_QUESTION.test(text)) {
      finish();
      set = s[1].toUpperCase();
      sawContent = true;
      return;
    }
    if (RE_KEY_HEADING.test(text)) {
      finish();
      mode = 'key';
      keySet = '';
      return;
    }
    const ans = text.match(RE_INLINE_ANSWER);
    if (ans && cur) {
      cur.inlineAnswer = ans[1].toUpperCase();
      return;
    }
    const qm = text.match(RE_QUESTION);
    if (qm) {
      finish();
      sawContent = true;
      cur = { set, num: Number(qm[1]), parts: [], options: [], inlineAnswer: null };
      const offset = line.text.indexOf(qm[2]);
      const rest = { text: line.text.slice(offset), marks: line.marks.slice(offset) };
      const { before, options } = splitOptions(rest, 0);
      cur.parts.push(before);
      cur.options.push(...options);
      return;
    }
    if (!cur) {
      if (!sawContent && !title) title = text;
      return;
    }
    const { before, options } = splitOptions(line, cur.options.length);
    if (options.length) {
      if (before && cur.options.length === 0) cur.parts.push(before);
      cur.options.push(...options);
    } else if (cur.options.length === 0) {
      cur.parts.push(text);   // the question continues on the next line
    }
    // Anything else after the options (a heading such as "Medium") is ignored.
  };

  const handleParagraph = (b) => {
    let start = 0;
    for (const piece of b.text.split('\n')) {
      handleLine({ text: piece, marks: b.marks.slice(start, start + piece.length) });
      start += piece.length + 1;
    }
  };

  for (const b of blocks) {
    if (b.kind === 'table') {
      if (isKeyTable(b.rows)) { finish(); readKeyTable(b.rows); continue; }
      b.paras.forEach(handleParagraph);
    } else {
      handleParagraph(b);
    }
  }
  finish();

  // Fill answers from the key, then from formatting; report conflicts and gaps.
  const keySets = new Set([...key.keys()].map(k => k.split('|')[0]));
  let missingAnswers = 0;
  for (const q of parsed) {
    const where = `${q.set ? `Set ${q.set}, ` : ''}question ${q.num}`;
    let fromKey = key.get(`${q.set}|${q.num}`);
    // A key without set labels, for a paper without sets (or the other way round)
    if (!fromKey && keySets.size === 1) fromKey = key.get(`${[...keySets][0]}|${q.num}`);
    if (q.correct && fromKey && q.correct !== fromKey) {
      warnings.push(`${where}: the answer under the question (${q.correct.toLowerCase()}) differs from the answer key (${fromKey.toLowerCase()}). Used ${q.correct.toLowerCase()}.`);
    }
    q.correct = q.correct || fromKey || q.byFormatting || null;
    if (q.correct && !q.options.some(o => o.id === q.correct)) {
      warnings.push(`${where}: the answer "${q.correct.toLowerCase()}" is not one of its options.`);
      q.correct = null;
    }
    if (!q.correct) missingAnswers++;
    delete q.byFormatting;
  }

  return {
    title,
    questions: parsed.map(({ num, ...q }) => q),
    warnings,
    missingAnswers
  };
}
