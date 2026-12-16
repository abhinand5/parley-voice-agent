import { Marked, type Tokens } from 'marked';
import hljs from 'highlight.js/lib/common';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const marked = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    // never render raw HTML coming from the model
    html(token: Tokens.HTML | Tokens.Tag) {
      return esc(token.text);
    },
    code(token: Tokens.Code) {
      const lang = (token.lang ?? '').split(/\s/)[0];
      let body: string;
      try {
        body = lang && hljs.getLanguage(lang) ? hljs.highlight(token.text, { language: lang }).value : hljs.highlightAuto(token.text).value;
      } catch {
        body = esc(token.text);
      }
      return `<div class="codeblock"><div class="codeblock-head"><span>${esc(lang || 'code')}</span><button class="copy-code" type="button">Copy</button></div><pre><code class="hljs">${body}</code></pre></div>`;
    },
    link(token: Tokens.Link) {
      const href = /^(https?:|mailto:)/i.test(token.href) ? token.href : '#';
      return `<a href="${esc(href)}" target="_blank" rel="noreferrer noopener">${this.parser.parseInline(token.tokens)}</a>`;
    },
  },
});

/** Close an unterminated code fence so partial streams render nicely. */
function closeFences(src: string) {
  const n = (src.match(/^\s*```/gm) ?? []).length;
  return n % 2 ? src + '\n```' : src;
}

// Invisible sentinels that survive markdown parsing; swapped for a span afterwards.
const NT_OPEN = '⁣⁤';
const NT_CLOSE = '⁤⁣';

/** `<no_tts>` text is displayed (muted) but skipped by speech. Handles unclosed tags mid-stream. */
function markNoTts(src: string): string {
  return src
    .replace(/<no_tts>([\s\S]*?)(?:<\/no_tts>|$)/gi, (_, t: string) => NT_OPEN + t + NT_CLOSE)
    .replace(/<\/?no_tts>/gi, '')
    .replace(/<\/?n?o?_?t?t?s?$/i, '');
}

export function renderMarkdown(src: string): string {
  const html = marked.parse(closeFences(markNoTts(src)), { async: false }) as string;
  return html.replaceAll(NT_OPEN, '<span class="no-tts" title="Shown only — not spoken">').replaceAll(NT_CLOSE, '</span>');
}

/** Plain text without speech markup (for copying, titles). */
export function stripSpeechMarkup(s: string): string {
  return s.replace(/<\/?no_tts>/gi, '');
}
