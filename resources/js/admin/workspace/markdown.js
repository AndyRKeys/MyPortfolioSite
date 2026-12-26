// Markdown to safe HTML, for notes (#550). marked's ESM build (#707); its
// parse() returns a string, since nothing here turns on its async mode.
import { marked } from '/resources/vendor/marked@18.4.4/marked.esm.js';
import DOMPurify from '/resources/vendor/dompurify@3.5.2/purify.es.js';

const OPTIONS = {
    // Controls that could submit or change the page's own forms, styles that could cover it,
    // and inline SVG, which notes don't need and whose own <a> would dodge the link rule below
    FORBID_TAGS: ['style', 'form', 'button', 'select', 'textarea', 'dialog', 'svg'],
    FORBID_ATTR: ['style'],
    // An id in a note can't take the place of one of the page's own elements
    SANITIZE_NAMED_PROPS: true,
};

// Added once, for every sanitize call on this page
DOMPurify.addHook('afterSanitizeAttributes', node => {
    // Links open in a new tab that gets no hold on this one
    if (node.nodeName.toLowerCase() === 'a') {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer');
    }
    // Inputs survive only as the ticked or empty boxes of a "- [x]" task list
    if (node.tagName === 'INPUT') {
        [...node.attributes].forEach(attr => { if (attr.name !== 'checked') node.removeAttribute(attr.name); });
        node.setAttribute('type', 'checkbox');
        node.setAttribute('disabled', '');
    }
});

export function renderMarkdown(md) {
    return DOMPurify.sanitize(marked.parse(md || ''), OPTIONS);
}
