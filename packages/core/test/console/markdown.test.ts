import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { renderQuestion, safeUrl } from '../../console/src/app/markdown.js';

// SPECS.md, section "Console", part "Security": the console renders the question of a
// wait as Markdown, without raw HTML, script or an unsafe link.

function html(question: string): string {
  return renderToStaticMarkup(createElement('div', null, renderQuestion(question)));
}

describe('renderQuestion', () => {
  it('renders headings, bold text, lists and a table', () => {
    const out = html('# Sales\n\n**Total**: 42\n\n- a\n- b\n\n| Customer | Total |\n| --- | --- |\n| Acme | 42 |');
    expect(out).toContain('<h1');
    expect(out).toContain('<strong>Total</strong>');
    expect(out).toContain('<li>a</li>');
    expect(out).toContain('<table>');
    expect(out).toContain('<td>Acme</td>');
    expect(out).not.toContain('**');
    expect(out).not.toContain('|');
  });

  it('keeps a plain question as text, with its line breaks', () => {
    expect(html('Publish the report?\nThe total is 42.')).toBe('<div><p>Publish the report?\nThe total is 42.</p></div>');
    expect(html('Approve the order?')).toBe('<div><p>Approve the order?</p></div>');
  });

  it('removes raw HTML and script, and keeps the text of a harmless element', () => {
    const out = html(
      'Approve the <b onclick="steal()">sales report</b>? <img src=x onerror="alert(1)">\n\n' +
        '<script>alert(1)</script>\n\n<style>body { display: none }</style>\n\n' +
        '<iframe src="https://example.com"></iframe>\n\n<!-- hidden -->\n\nThe end.',
    );
    expect(out).toContain('Approve the sales report?');
    expect(out).toContain('The end.');
    for (const part of ['<b', '<img', '<script', 'alert', '<style', 'display', '<iframe', 'hidden', 'onclick', 'onerror']) {
      expect(out).not.toContain(part);
    }
  });

  it('keeps only http, https, mailto and relative links', () => {
    const out = html(
      '[a](https://example.com) [b](http://example.com) [c](mailto:a@example.com) [d](/runs/run_1) ' +
        '[e](javascript:alert(1)) [f](JavaScript:alert(1)) [g](java&#x73;cript:alert(1)) ' +
        '[h](data:text/html,x) [i](vbscript:x) [j](ftp://example.com) <javascript:alert(1)>',
    );
    expect(out).toContain('href="https://example.com"');
    expect(out).toContain('href="http://example.com"');
    expect(out).toContain('href="mailto:a@example.com"');
    expect(out).toContain('href="/runs/run_1"');
    expect(out).toContain('rel="noopener noreferrer"');
    expect(out.match(/href=/g)).toHaveLength(4);
    expect(out).not.toMatch(/href="[^"]*(javascript|data|vbscript|ftp)/i);
  });

  it('shows the alt text of an image and loads no image', () => {
    const out = html('![the chart](https://example.com/chart.png)');
    expect(out).toContain('the chart');
    expect(out).not.toContain('<img');
    expect(out).not.toContain('example.com');
  });
});

describe('safeUrl', () => {
  it('keeps a safe URL and refuses each other scheme', () => {
    expect(safeUrl('https://example.com/a')).toBe('https://example.com/a');
    expect(safeUrl('MAILTO:a@example.com')).toBe('MAILTO:a@example.com');
    expect(safeUrl('../a?b#c')).toBe('../a?b#c');
    expect(safeUrl('javascript:alert(1)')).toBeNull();
    expect(safeUrl(' javascript:alert(1)')).toBeNull();
    expect(safeUrl('file:///etc/passwd')).toBeNull();
  });
});
