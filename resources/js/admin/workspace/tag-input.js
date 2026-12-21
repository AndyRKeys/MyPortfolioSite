// A box for typing tags separated by commas, with a button for each existing tag
import { el } from '../../utils/dom.js';
import { parseTags } from './task-format.js';

export function buildTagInput(names = []) {
    const label = el('label', { textContent: 'Tags' });
    const input = el('input', { type: 'text', autocomplete: 'off', placeholder: 'server, site' });
    input.value = names.join(', ');
    label.append(input);
    const suggestions = el('div', { className: 'tag-suggestions', role: 'group', 'aria-label': 'Existing tags' });
    const root = el('div', { className: 'full' });
    root.append(label, suggestions);

    const without = name => parseTags(input.value).filter(n => n.toLowerCase() !== name.toLowerCase());
    const has = name => without(name).length < parseTags(input.value).length;

    function refresh() {
        suggestions.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(has(b.textContent))));
    }
    input.addEventListener('input', refresh);

    function buildSuggestion({ name }) {
        const button = el('button', { type: 'button', className: 'tag-button', textContent: name });
        button.addEventListener('click', () => {
            input.value = (has(name) ? without(name) : [...without(name), name]).join(', ');
            refresh();
        });
        return button;
    }

    return {
        root,
        read: () => parseTags(input.value),
        setExisting(tags) {
            suggestions.hidden = !tags.length;
            suggestions.replaceChildren(...tags.map(buildSuggestion));
            refresh();
        },
    };
}
