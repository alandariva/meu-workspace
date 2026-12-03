// Markdown rendering for assistant text, sanitized before it touches the DOM.
import { marked } from 'marked';
import DOMPurify from 'dompurify';

marked.setOptions({ gfm: true, breaks: false });

export function renderMarkdown(text) {
  const html = marked.parse(text || '');
  return DOMPurify.sanitize(html, { USE_PROFILES: { html: true }, FORBID_TAGS: ['style', 'form', 'input'], FORBID_ATTR: ['style'] });
}

// Adds a copy button to each code block and makes links open externally.
export function enhance(el) {
  for (const pre of el.querySelectorAll('pre')) {
    if (pre.querySelector('.copy-code')) continue;
    const btn = document.createElement('button');
    btn.className = 'btn btn-sm copy-code';
    btn.textContent = 'copiar';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      navigator.clipboard.writeText(pre.innerText.replace(/copiar$/, '').trimEnd());
      btn.textContent = 'copiado ✓';
      setTimeout(() => { btn.textContent = 'copiar'; }, 1200);
    });
    pre.appendChild(btn);
  }
  for (const a of el.querySelectorAll('a[href]')) {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      const href = a.getAttribute('href');
      if (/^https?:\/\//.test(href)) window.api.openExternal(href);
    });
  }
}
