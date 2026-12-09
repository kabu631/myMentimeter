/**
 * ==============================================================================
 * js/exam-guard.js - Make copying quiz questions hard while a quiz is running
 * ==============================================================================
 * What it does while the quiz is open:
 * - Text cannot be selected, copied, cut, dragged or opened in the right-click /
 *   long-press menu, so questions can't be pasted into ChatGPT, Gemini or Claude.
 * - Copy, select-all, save, print and view-source shortcuts and the developer
 *   tools keys are blocked; printing shows a blank page.
 * - Print Screen blanks the screen and empties the clipboard (Windows).
 * - The moment the student leaves the page (switches app or tab, opens the
 *   Snipping Tool, etc.) the questions are covered until they tap to continue.
 * - A faint watermark with the student's name and roll number sits over the
 *   questions, so any photo or screenshot that is shared shows who took it.
 *
 * Honest limits: no website can fully block a phone's own screenshot buttons or
 * a photo taken with a second phone. The watermark is the answer to those.
 */

const BLOCKED_CTRL_KEYS = new Set(['c', 'x', 'a', 's', 'p', 'u']);
const BLOCKED_DEVTOOLS_KEYS = new Set(['i', 'j', 'c', 'k']);

let active = false;
let leaveCount = 0;
let overlay = null;
let watermark = null;
const listeners = [];

function on(target, type, handler, options) {
  target.addEventListener(type, handler, options);
  listeners.push(() => target.removeEventListener(type, handler, options));
}

function block(e) {
  if (!active) return;
  e.preventDefault();
  e.stopPropagation();
  return false;
}

function emptyClipboard() {
  try { navigator.clipboard?.writeText(' ').catch(() => {}); } catch { /* not allowed */ }
}

function onKey(e) {
  if (!active) return;
  const key = (e.key || '').toLowerCase();
  const ctrl = e.ctrlKey || e.metaKey;

  if (key === 'printscreen' || e.keyCode === 44) {
    e.preventDefault();
    emptyClipboard();
    hideQuiz('Screenshots are not allowed during the quiz.');
    return;
  }
  if (key === 'f12'
      || (ctrl && e.shiftKey && BLOCKED_DEVTOOLS_KEYS.has(key))
      || (ctrl && !e.shiftKey && BLOCKED_CTRL_KEYS.has(key))) {
    e.preventDefault();
    e.stopPropagation();
  }
  // Windows + Shift + S (Snipping Tool): the window loses focus, which hides the quiz below
}

function buildOverlay() {
  overlay = document.createElement('div');
  overlay.className = 'exam-cover';
  overlay.setAttribute('role', 'alertdialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.innerHTML = `
    <div class="exam-cover-box">
      <div class="exam-cover-title">Quiz hidden</div>
      <p class="exam-cover-text"></p>
      <p class="exam-cover-count"></p>
      <button type="button" class="btn btn-primary">Continue the quiz</button>
    </div>`;
  overlay.querySelector('button').addEventListener('click', showQuiz);
  document.body.appendChild(overlay);
}

function hideQuiz(reason) {
  if (!active || !overlay) return;
  if (!document.body.classList.contains('exam-covered')) leaveCount += 1;
  overlay.querySelector('.exam-cover-text').textContent =
    reason || 'The questions are hidden while you are away from the quiz. Stay on this screen until you submit.';
  overlay.querySelector('.exam-cover-count').textContent =
    `You have left the quiz screen ${leaveCount} time${leaveCount === 1 ? '' : 's'}. Your timer keeps running.`;
  document.body.classList.add('exam-covered');
}

function showQuiz() {
  document.body.classList.remove('exam-covered');
}

function buildWatermark(text) {
  const safe = String(text).replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="200">
    <text x="20" y="120" transform="rotate(-24 180 100)" font-family="sans-serif" font-size="15"
          font-weight="700" fill="rgba(15,118,110,0.13)">${safe}</text></svg>`;
  watermark = document.createElement('div');
  watermark.className = 'exam-watermark';
  watermark.setAttribute('aria-hidden', 'true');
  watermark.style.backgroundImage = `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}")`;
  document.body.appendChild(watermark);
}

/**
 * Turn the protection on. `watermarkText` is usually "Name · Roll no".
 */
export function startExamGuard({ watermarkText = '' } = {}) {
  if (active) return;
  active = true;
  document.body.classList.add('exam-locked');
  buildOverlay();
  if (watermarkText) buildWatermark(watermarkText);

  ['copy', 'cut', 'contextmenu', 'selectstart', 'dragstart', 'drop'].forEach(type => on(document, type, block, true));
  on(document, 'keydown', onKey, true);
  on(document, 'keyup', (e) => {
    if (active && ((e.key || '').toLowerCase() === 'printscreen' || e.keyCode === 44)) {
      emptyClipboard();
      hideQuiz('Screenshots are not allowed during the quiz.');
    }
  }, true);
  on(document, 'visibilitychange', () => { if (document.hidden) hideQuiz(); });
  on(window, 'blur', () => hideQuiz());
  on(window, 'beforeprint', () => hideQuiz('Printing is not allowed during the quiz.'));
}

/** Turn the protection off (after the quiz is submitted). */
export function stopExamGuard() {
  if (!active) return;
  active = false;
  listeners.splice(0).forEach(off => off());
  document.body.classList.remove('exam-locked', 'exam-covered');
  overlay?.remove();
  watermark?.remove();
  overlay = watermark = null;
}
