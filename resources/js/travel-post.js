import { formatVisitDate } from './utils/date.js';
import { openLightbox, initLightbox } from './utils/lightbox.js';
import { recordVisit } from './utils/stats.js';
import { loadPostDetail, setPostTitle } from './utils/postDetailPage.js';

// ── Page renderer

function renderTravelPost(travel) {
    setPostTitle(travel.title || 'Travel Memory', ' | AK Portfolio');

    var locationPrefix = travel.location_estimated ? '~ ' : '';
    var locationText = travel.location ? locationPrefix + travel.location : '';
    document.getElementById('post-location').textContent = locationText;

    document.getElementById('post-date').textContent = formatVisitDate(travel.post_date) || '';

    var allMedia = Array.isArray(travel.media) && travel.media.length
        ? travel.media
        : (travel.media_url ? [{ url: travel.media_url, type: travel.media_type }] : []);

    var gallery = document.getElementById('post-media-gallery');
    gallery.innerHTML = '';
    if (allMedia.length > 0) {
        allMedia.forEach(function (item, idx) {
            var thumb = document.createElement('div');
            thumb.className = 'gallery-thumb';
            if (item.type && item.type.indexOf('video') === 0) {
                var video = document.createElement('video');
                video.muted = true;
                video.src = item.url;
                thumb.appendChild(video);
            } else {
                var img = document.createElement('img');
                img.alt = 'Travel media';
                img.src = item.url;
                thumb.appendChild(img);
            }
            thumb.addEventListener('click', function () {
                openLightbox(allMedia, idx, travel.title);
            });
            gallery.appendChild(thumb);
        });
    }

    document.getElementById('post-notes').textContent = travel.notes || '';
}

// The map needs #post-body visible so Leaflet can measure its container
function showTravelMap(travel) {
    if (travel.lat != null && travel.lng != null) {
        var lat = parseFloat(travel.lat);
        var lng = parseFloat(travel.lng);
        var mapEl = document.getElementById('post-map');
        mapEl.style.display = 'block';
        requestAnimationFrame(function () {
            var map = L.map(mapEl).setView([lat, lng], 13);
            L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
                attribution: '© OpenStreetMap contributors',
                maxZoom: 19,
            }).addTo(map);
            L.marker([lat, lng]).addTo(map);
            map.invalidateSize();
        });
    }
}

// ── Bootstrap ─────────────────────────────────────────────────────────────────

initLightbox();
loadPostDetail({
    param: 'id',
    apiPath: '/travel/',
    render: renderTravelPost,
    afterShow: function (travel) {
        showTravelMap(travel);
        recordVisit('travel');
    },
});
