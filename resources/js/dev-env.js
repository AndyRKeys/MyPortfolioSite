/**
 * dev-env.js — Visual indicator for non-production environments.
 * Prepends [DEV] to the page title, tints the A|K nav logo orange,
 * sets the orange theme colour and dev touch icon (#549), and tints the favicon when running on localhost, 127.0.0.1, or
 * port 3001 (dev server), so the browser tab and nav are immediately
 * distinguishable from the live site.
 *
 * Dev detection is imported from config.js — the single source of truth
 * (hostname + port) so the heuristic isn't reimplemented here.
 */
import { isDev } from './config.js';

(function () {
    if (!isDev) return;

    // Prefix page title
    document.title = '[DEV] ' + document.title;

    // Tint the A|K nav logo orange
    const navLabel = document.querySelector('.nav-toggle-label');
    if (navLabel) navLabel.style.color = 'darkorange';

    // Orange app colours on dev (#549): the browser bar, and the icon iOS
    // would use. The installed app's icon comes from manifest.dev.webmanifest,
    // which nginx serves at /manifest.webmanifest on the dev site.
    const themeColor = document.querySelector('meta[name="theme-color"]');
    if (themeColor) themeColor.content = '#ff8c00';
    const touchIcon = document.querySelector('link[rel="apple-touch-icon"]');
    if (touchIcon) touchIcon.href = '/resources/img/icons/apple-touch-icon-dev.png';

    // Tint favicon so the tab icon is visually distinct
    const favicon = document.querySelector('link[rel*="icon"]');
    if (favicon) {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = function () {
            const canvas = document.createElement('canvas');
            canvas.width = img.naturalWidth || 32;
            canvas.height = img.naturalHeight || 32;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            ctx.globalCompositeOperation = 'source-atop';
            ctx.fillStyle = 'rgba(255, 140, 0, 0.55)';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            favicon.href = canvas.toDataURL('image/png');
        };
        img.src = favicon.href;
    }
})();
