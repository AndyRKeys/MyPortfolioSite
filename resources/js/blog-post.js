import { marked } from '/resources/vendor/marked@18.4.4/marked.esm.js';
import DOMPurify from '/resources/vendor/dompurify@3.5.2/purify.es.js';
import { formatPostDate } from './utils/date.js';
import { loadPostDetail, setPostTitle } from './utils/postDetailPage.js';

async function renderPost(post) {
    setPostTitle(post.title, ' | AK Portfolio');
    document.getElementById('post-date').textContent = formatPostDate(post);

    const html = await Promise.resolve(marked.parse(post.body_markdown || ''));
    document.getElementById('post-markdown').innerHTML = DOMPurify.sanitize(html);
}

// Modules are deferred by default — DOM is ready when this executes.
loadPostDetail({ param: 'slug', apiPath: '/posts/', render: renderPost });
