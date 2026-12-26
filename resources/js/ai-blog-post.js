import { marked } from '/resources/vendor/marked@18.4.4/marked.esm.js';
import DOMPurify from '/resources/vendor/dompurify@3.5.2/purify.es.js';
import { formatPostDate } from './utils/date.js';
import { loadPostDetail, setPostTitle } from './utils/postDetailPage.js';

async function renderEntry(entry) {
    setPostTitle(entry.title, ' | AI Dev Blog | AK Portfolio');
    document.getElementById('post-date').textContent = formatPostDate(entry);

    const html = await Promise.resolve(marked.parse(entry.body_markdown || ''));
    document.getElementById('post-markdown').innerHTML = DOMPurify.sanitize(html);
}

// Modules are deferred by default — DOM is ready when this executes.
loadPostDetail({ param: 'slug', apiPath: '/ai-blog/', render: renderEntry });
