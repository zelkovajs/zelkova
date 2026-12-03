import { Fragment, createElement } from 'react';
import type { ReactNode } from 'react';
import { RuleType, compiler, sanitizer } from 'markdown-to-jsx/react';
import type { MarkdownToJSX } from 'markdown-to-jsx/react';

// This module renders the question of a wait as Markdown. SPECS.md, section "Console",
// part "Security". A model can write part of the question, so the text is not trusted.
// The module is plain TypeScript without JSX, so a unit test can import it.

/** The URL schemes that a link may use. A URL without a scheme is relative, and it may stay. */
const SAFE_SCHEMES = new Set(['http:', 'https:', 'mailto:']);

/** An HTML element whose content is code or markup, not text. The render removes its content too. */
const CODE_ELEMENTS = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'noscript',
  'noembed',
  'noframes',
  'template',
  'textarea',
  'title',
  'xmp',
  'plaintext',
  'svg',
  'math',
]);

/**
 * The URL of a link, or `null` for a URL that the console does not keep. The function
 * keeps `http`, `https`, `mailto` and a relative URL. The sanitizer of the library
 * runs first, and it decodes each entity, for example `java&#x73;cript:`.
 */
export function safeUrl(value: string, tag?: string, attribute?: string): string | null {
  const url = sanitizer(value, tag, attribute);
  if (url === null) return null;
  const scheme = /^\s*([a-z][a-z0-9+.-]*:)/i.exec(url)?.[1];
  return scheme === undefined || SAFE_SCHEMES.has(scheme.toLowerCase()) ? url : null;
}

const OPTIONS: MarkdownToJSX.Options = {
  forceBlock: true,
  // The library still parses raw HTML into its own nodes. The render rule below removes them.
  disableParsingRawHTML: false,
  tagfilter: true,
  sanitizer: safeUrl,
  overrides: {
    a: { props: { rel: 'noopener noreferrer', target: '_blank' } },
  },
  renderRule(next, node, renderChildren, state) {
    switch (node.type) {
      // A raw HTML element loses its tag and its attributes. Its text stays, unless the element holds code.
      case RuleType.htmlBlock:
        if (CODE_ELEMENTS.has(node.tag.toLowerCase())) return null;
        return createElement(Fragment, { key: state.key }, renderChildren(node.children ?? [], state));
      case RuleType.htmlSelfClosing:
      case RuleType.htmlComment:
        return null;
      // An image shows its alt text. The console loads no image from the question.
      case RuleType.image:
        return node.alt ?? '';
      default:
        return next();
    }
  },
};

/**
 * The question of a wait as React elements from Markdown. React creates each element,
 * so no raw HTML from the question reaches the page. A single line break stays a line
 * break when the container uses `white-space: pre-wrap`.
 */
export function renderQuestion(question: string): ReactNode {
  return compiler(question, OPTIONS);
}
